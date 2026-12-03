import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../server/app.ts';
import { createServerAdminAsync, bootstrapFirstAdminFromEnvAsync } from '../server/create-admin.ts';
import { hashPassword, sha256 } from '../server/crypto.ts';
import {
  createEncryptedSqliteBackup,
  decryptAndVerifyEncryptedBackup,
} from '../server/db-backup.ts';
import { closeDatabase, db, initDatabase } from '../server/db.ts';
import {
  inspectSqliteSource,
  runSqliteToPgMigration,
  verifySqlitePgParity,
} from '../server/migrate-sqlite-to-pg.ts';
import { runReconciliationTickAsync } from '../server/payments.ts';
import { pgRunReconciliationTick } from '../server/pg-store.ts';
import {
  closePgPool,
  ensurePgSchemaMigrated,
  initPgPool,
  PgPersistenceError,
  setPgPoolForTests,
  withPgTransaction,
} from '../server/pg.ts';
import type { PgQueryable } from '../server/pg-schema.ts';

const PG_BOOLEAN_COLUMNS = new Set([
  'is_suspended',
  'reentry_allowed',
  'manual_payment_enabled',
  'listing_fee_waived',
  'listing_fee_paid',
  'synced_from_offline',
  'duplicate_flagged',
]);

function translatePgSqlForSqlite(
  rawSql: string,
  rawParams: readonly unknown[]
): { sql: string; params: Array<string | number | bigint | Uint8Array | null>; noop?: boolean } {
  let sql = rawSql.replace(/\s+/g, ' ').trim();

  if (sql.startsWith('SELECT pg_advisory_xact_lock')) {
    return { sql: '', params: [], noop: true };
  }

  // Strip PostgreSQL row-locking clauses (mock Pool serializes transactions via mutex).
  sql = sql
    .replace(/\bFOR UPDATE OF [a-zA-Z0-9_]+\b/gi, '')
    .replace(/\bFOR UPDATE SKIP LOCKED\b/gi, '')
    .replace(/\bFOR UPDATE\b/gi, '')
    .trim();

  // Translate PG DDL types/functions for SQLite memory store.
  sql = sql
    .replace(/\bTIMESTAMPTZ\b/gi, 'TEXT')
    .replace(/\bBOOLEAN\b/gi, 'INTEGER')
    .replace(/\bNOW\(\)/gi, "(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))");

  const flatParams: Array<string | number | bigint | Uint8Array | null> = [];
  const normalizeParam = (val: unknown): string | number | bigint | Uint8Array | null => {
    if (val === undefined || val === null) return null;
    if (typeof val === 'boolean') return val ? 1 : 0;
    if (val instanceof Date) return val.toISOString();
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'bigint' || val instanceof Uint8Array) {
      return val;
    }
    return String(val);
  };

  sql = sql.replace(
    /([a-zA-Z0-9_.]+)\s*=\s*ANY\(\s*\$(\d+)(?:::text\[\])?\s*\)|\$(\d+)/g,
    (_full, anyCol: string | undefined, anyIdx: string | undefined, singleIdx: string | undefined) => {
      if (anyCol && anyIdx) {
        const arr = rawParams[Number(anyIdx) - 1];
        if (!Array.isArray(arr) || arr.length === 0) {
          return '0 = 1';
        }
        const qs: string[] = [];
        for (const item of arr) {
          flatParams.push(normalizeParam(item));
          qs.push('?');
        }
        return `${anyCol} IN (${qs.join(', ')})`;
      }
      const pIdx = Number(singleIdx) - 1;
      flatParams.push(normalizeParam(rawParams[pIdx]));
      return '?';
    }
  );

  // Strip remaining PG type casts like ::text.
  sql = sql.replace(/::text\b/gi, '');

  // SQLite treats ON CONFLICT ... DO UPDATE SET column = EXCLUDED.col identically with excluded.col
  sql = sql.replace(/\bEXCLUDED\./g, 'excluded.');

  return { sql, params: flatParams };
}

function normalizeReturnedRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (PG_BOOLEAN_COLUMNS.has(k) && (v === 0 || v === 1)) {
      out[k] = Boolean(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function createSimulatedPgPool() {
  const mem = new DatabaseSync(':memory:');
  mem.exec('PRAGMA foreign_keys = ON;');

  let txLockTail: Promise<void> = Promise.resolve();
  const acquireLock = async (): Promise<() => void> => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = txLockTail;
    txLockTail = prev.then(() => gate);
    await prev;
    return release;
  };

  const execSql = (rawSql: string, rawParams: readonly unknown[] = []) => {
    const trimmed = rawSql.replace(/\s+/g, ' ').trim();
    if (/^(BEGIN|COMMIT|ROLLBACK)\b/i.test(trimmed)) {
      const stmt = /^BEGIN\b/i.test(trimmed)
        ? 'BEGIN IMMEDIATE'
        : trimmed.toUpperCase();
      mem.exec(stmt);
      return { rows: [], rowCount: 0 };
    }

    const translated = translatePgSqlForSqlite(rawSql, rawParams);
    if (translated.noop) {
      return { rows: [{ pg_advisory_xact_lock: '' }], rowCount: 1 };
    }

    try {
      const prepared = mem.prepare(translated.sql);
      const isSelectOrReturning =
        /^\s*(SELECT|PRAGMA|WITH)\b/i.test(translated.sql) ||
        /\bRETURNING\b/i.test(translated.sql);

      if (isSelectOrReturning) {
        const rows = (prepared.all(...translated.params) as Array<Record<string, unknown>>).map(
          normalizeReturnedRow
        );
        return { rows, rowCount: rows.length };
      }
      const info = prepared.run(...translated.params);
      return { rows: [], rowCount: Number(info.changes ?? 0) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint failed/i.test(msg)) {
        throw Object.assign(new Error('duplicate key value violates unique constraint'), {
          code: '23505',
        });
      }
      if (/FOREIGN KEY constraint failed/i.test(msg)) {
        throw Object.assign(new Error('insert or update violates foreign key constraint'), {
          code: '23503',
        });
      }
      if (/CHECK constraint failed/i.test(msg)) {
        throw Object.assign(new Error('new row violates check constraint'), {
          code: '23514',
        });
      }
      throw Object.assign(new Error(`Mock PG SQL error: ${msg}`), { code: '42601' });
    }
  };

  const pool = {
    async query(text: string, params: readonly unknown[] = []) {
      const release = await acquireLock();
      try {
        return execSql(text, params);
      } finally {
        release();
      }
    },
    async connect() {
      const release = await acquireLock();
      let released = false;
      return {
        async query(text: string, params: readonly unknown[] = []) {
          return execSql(text, params);
        },
        release() {
          if (!released) {
            released = true;
            release();
          }
        },
      };
    },
    async end() {
      mem.close();
    },
    mem,
  };

  return pool;
}

class CookieJar {
  private cookies = new Map<string, string>();
  csrfToken: string | undefined;

  capture(res: Response): void {
    const setCookies =
      typeof (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie === 'function'
        ? (res.headers as unknown as { getSetCookie: () => string[] }).getSetCookie()
        : [];
    for (const header of setCookies) {
      const firstPart = header.split(';')[0];
      const eqIdx = firstPart.indexOf('=');
      if (eqIdx <= 0) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const val = firstPart.slice(eqIdx + 1).trim();
      if (!val || header.includes('Max-Age=0')) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, val);
      }
    }
  }

  header(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  get(name: string): string | undefined {
    return this.cookies.get(name);
  }
}

describe('Stage C.2.1 PostgreSQL Runtime Integration, Encrypted Backup & Cutover Verification', () => {
  const tempDirs: string[] = [];
  const origEnv: Record<string, string | undefined> = {};
  const savedKeys = [
    'DB_DRIVER',
    'DATABASE_URL',
    'ADMIN_BOOTSTRAP_ENABLED',
    'PAID_PAYMENTS_ENABLED',
    'ENABLE_DEMO_SEED',
    'EMAIL_PROVIDER',
    'EMAIL_FROM',
    'EMAIL_API_KEY',
    'APP_BASE_URL',
  ];

  const makeTempDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eventify-c2-'));
    tempDirs.push(dir);
    return dir;
  };

  before(() => {
    for (const k of savedKeys) {
      origEnv[k] = process.env[k];
    }
  });

  after(async () => {
    setPgPoolForTests(null);
    await closePgPool();
    closeDatabase();
    for (const k of savedKeys) {
      if (origEnv[k] === undefined) delete process.env[k];
      else process.env[k] = origEnv[k];
    }
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('37. fails closed on unreachable PostgreSQL without silently initializing SQLite', async () => {
    setPgPoolForTests(null);
    await closePgPool();

    process.env.DB_DRIVER = 'postgres';
    process.env.DATABASE_URL = 'postgresql://user:pass@127.0.0.1:1/eventify?sslmode=disable';

    await assert.rejects(
      () => initPgPool(),
      (err: unknown) =>
        err instanceof PgPersistenceError &&
        /Refusing silent fallback to SQLite/.test(err.message)
    );
  });

  it('38. executes complete end-to-end Eventify HTTP flows over simulated PostgreSQL runtime', async () => {
    const mockPool = createSimulatedPgPool();
    setPgPoolForTests(mockPool as unknown as import('pg').Pool);

    process.env.DB_DRIVER = 'postgres';
    process.env.DATABASE_URL =
      'postgresql://user:testpass@ep-sim-c2.us-east-2.aws.neon.tech/neondb?sslmode=require';
    process.env.ADMIN_BOOTSTRAP_ENABLED = 'false';
    process.env.PAID_PAYMENTS_ENABLED = 'false';
    process.env.ENABLE_DEMO_SEED = 'false';
    process.env.EMAIL_PROVIDER = 'brevo';
    process.env.EMAIL_FROM = 'Eventify <noreply@eventify.ls>';
    process.env.EMAIL_API_KEY = 'xkeysib-test-c2-key-placeholder';

    const mig = await ensurePgSchemaMigrated();
    assert.deepEqual(mig.applied, [1, 2]);
    assert.equal(mig.currentVersion, 2);

    // Bootstrap remains strictly disabled when ADMIN_BOOTSTRAP_ENABLED=false
    const bootRes = await bootstrapFirstAdminFromEnvAsync();
    assert.deepEqual(bootRes, { created: false, reason: 'disabled' });

    const adminCreated = await createServerAdminAsync({
      email: 'c2.admin@eventify.ls',
      password: 'AdminC2Password123!',
      fullName: 'C2 Admin',
    });
    assert.ok(adminCreated.adminId);

    const app = createApp();
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const baseUrl =
      addr && typeof addr === 'object' ? `http://127.0.0.1:${addr.port}` : 'http://127.0.0.1:0';
    process.env.APP_BASE_URL = baseUrl;

    const brevoPayloads: Array<Record<string, unknown>> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith('https://api.brevo.com/v3/smtp/email')) {
        brevoPayloads.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ messageId: '<sim-c2-brevo@eventify.ls>' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return realFetch(input, init);
    }) as typeof globalThis.fetch;

    const apiCall = async (
      jar: CookieJar,
      method: string,
      urlPath: string,
      body?: unknown,
      extraHeaders: Record<string, string> = {}
    ) => {
      const headers: Record<string, string> = {
        Origin: baseUrl,
        ...extraHeaders,
      };
      const cookieHeader = jar.header();
      if (cookieHeader) headers.Cookie = cookieHeader;
      if (method !== 'GET' && method !== 'HEAD') {
        if (jar.csrfToken && !headers['x-csrf-token']) headers['x-csrf-token'] = jar.csrfToken;
        if (body !== undefined && !headers['Content-Type']) {
          headers['Content-Type'] = 'application/json';
        }
      }
      const res = await realFetch(`${baseUrl}${urlPath}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      jar.capture(res);
      const text = await res.text();
      let json: Record<string, unknown> = {};
      try {
        json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      } catch {
        json = { raw: text };
      }
      if (typeof json.csrfToken === 'string' && json.csrfToken) {
        jar.csrfToken = json.csrfToken;
      }
      return { status: res.status, json, text, headers: res.headers };
    };

    try {
      const hostJar = new CookieJar();
      const buyerJar = new CookieJar();
      const adminJar = new CookieJar();
      const gateJar = new CookieJar();

      // 1. Health & Public Settings & CSRF
      const health = await apiCall(hostJar, 'GET', '/api/health');
      assert.equal(health.status, 200);
      assert.equal(health.json.ok, true);
      assert.equal(health.json.paidPaymentsEnabled, false);

      const pubSettings = await apiCall(hostJar, 'GET', '/api/settings/public');
      assert.equal(pubSettings.status, 200);
      assert.equal(
        (pubSettings.json.capabilities as { paidPaymentsEnabled: boolean }).paidPaymentsEnabled,
        false
      );
      assert.equal(
        (pubSettings.json.capabilities as { demoMode: boolean }).demoMode,
        false
      );

      await apiCall(hostJar, 'GET', '/api/auth/csrf');
      await apiCall(buyerJar, 'GET', '/api/auth/csrf');
      await apiCall(adminJar, 'GET', '/api/auth/csrf');
      await apiCall(gateJar, 'GET', '/api/auth/csrf');

      // CSRF protection remains active on PostgreSQL runtime
      const unauthCsrfRes = await realFetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl },
        body: JSON.stringify({
          fullName: 'No CSRF',
          email: 'nocsrf@eventify.ls',
          password: 'Password123!',
        }),
      });
      assert.equal(unauthCsrfRes.status, 403);

      // 2. Register host & attendee + duplicate 409 + profile update + host verification
      const regHost = await apiCall(hostJar, 'POST', '/api/auth/register', {
        fullName: 'Mpho Organiser',
        email: 'mpho.host@eventify.ls',
        password: 'HostPassword123!',
        mobileNumber: '5811 2233',
        consentAccepted: true,
      });
      assert.equal(regHost.status, 201);

      const dupHost = await apiCall(buyerJar, 'POST', '/api/auth/register', {
        fullName: 'Duplicate User',
        email: 'mpho.host@eventify.ls',
        password: 'HostPassword123!',
        consentAccepted: true,
      });
      assert.equal(dupHost.status, 409);

      const regBuyer = await apiCall(buyerJar, 'POST', '/api/auth/register', {
        fullName: 'Kamo Buyer',
        email: 'kamo.buyer@eventify.ls',
        password: 'BuyerPassword123!',
        mobileNumber: '5900 1122',
        consentAccepted: true,
      });
      assert.equal(regBuyer.status, 201);
      const buyerUser = regBuyer.json.user as { id: string };
      const hostUser = regHost.json.user as { id: string };

      const patchProf = await apiCall(buyerJar, 'PATCH', '/api/profile', {
        fullName: 'Kamohelo Buyer',
        mobileNumber: '5900 1199',
        businessName: '',
      });
      assert.equal(patchProf.status, 200);

      const submitHost = await apiCall(hostJar, 'POST', '/api/profile/host-verification', {
        fullName: 'Mpho Organiser',
        mobileNumber: '5811 2233',
        businessName: 'Maseru Live Events',
        idDocumentData: 'data:image/png;base64,iVBORw0KGgo=',
      });
      assert.equal(submitHost.status, 200);
      assert.equal((submitHost.json.user as { host_status: string }).host_status, 'pending');

      // 3. Password recovery over PostgreSQL + Brevo + session revocation
      const unknownForgot = await apiCall(buyerJar, 'POST', '/api/auth/forgot-password', {
        email: 'nonexistent@eventify.ls',
      });
      assert.equal(unknownForgot.status, 200);
      assert.equal(brevoPayloads.length, 0);

      const buyerForgot = await apiCall(buyerJar, 'POST', '/api/auth/forgot-password', {
        email: 'kamo.buyer@eventify.ls',
      });
      assert.equal(buyerForgot.status, 200);
      assert.equal(brevoPayloads.length, 1);
      const htmlContent = String(brevoPayloads[0].htmlContent || '');
      const tokenMatch = htmlContent.match(/reset-password\?token=([a-zA-Z0-9_-]+)/);
      assert.ok(tokenMatch, 'Expected reset token link in Brevo email');
      const resetToken = tokenMatch![1];

      const resetRes = await apiCall(buyerJar, 'POST', '/api/auth/reset-password', {
        token: resetToken,
        newPassword: 'BuyerNewPassword123!',
        confirmPassword: 'BuyerNewPassword123!',
      });
      assert.equal(resetRes.status, 200);

      // Token is single-use
      const replayReset = await apiCall(buyerJar, 'POST', '/api/auth/reset-password', {
        token: resetToken,
        newPassword: 'AnotherPassword123!',
        confirmPassword: 'AnotherPassword123!',
      });
      assert.equal(replayReset.status, 400);

      // Previous session was revoked on password reset
      const postResetMe = await apiCall(buyerJar, 'GET', '/api/auth/me');
      assert.equal(postResetMe.json.user, null);

      const buyerRelogin = await apiCall(buyerJar, 'POST', '/api/auth/login', {
        email: 'kamo.buyer@eventify.ls',
        password: 'BuyerNewPassword123!',
      });
      assert.equal(buyerRelogin.status, 200);

      // 4. Admin login, verification inspection & host approval + admin forgot-password blocked
      const adminLogin = await apiCall(adminJar, 'POST', '/api/auth/admin-login', {
        email: 'c2.admin@eventify.ls',
        password: 'AdminC2Password123!',
      });
      assert.equal(adminLogin.status, 200);

      const adminForgot = await apiCall(adminJar, 'POST', '/api/auth/forgot-password', {
        email: 'c2.admin@eventify.ls',
      });
      assert.equal(adminForgot.status, 200);
      assert.equal(brevoPayloads.length, 1); // No Brevo email sent for admin

      const verifDoc = await apiCall(
        adminJar,
        'GET',
        `/api/admin/verifications/${hostUser.id}/document`
      );
      assert.equal(verifDoc.status, 200);
      assert.equal(verifDoc.json.id_document_data, 'data:image/png;base64,iVBORw0KGgo=');

      const approveHost = await apiCall(
        adminJar,
        'POST',
        `/api/admin/verifications/${hostUser.id}/decision`,
        { decision: 'approved' }
      );
      assert.equal(approveHost.status, 200);

      // 5. Host creates events: free-only event with 2 tickets + edit + submit w/ fee waived
      const startsAt = new Date(Date.now() + 3600_000).toISOString(); // within 24h for reminder test
      const endsAt = new Date(Date.now() + 6 * 3600_000).toISOString();

      const freeSubmitDraft = await apiCall(hostJar, 'POST', '/api/host/events', {
        title: 'Blocked Free Concert',
        description: 'Should not submit while payments disabled and fee not waived',
        category: 'Music',
        venueName: 'Setsoto Ground',
        town: 'Maseru',
        posterUrl: 'https://example.com/poster.jpg',
        startsAt,
        endsAt,
        submitForReview: true,
        ticketTypes: [{ name: 'Free Pass', priceLsl: 0, quantity: 10 }],
      });
      assert.equal(freeSubmitDraft.status, 201);
      assert.equal(freeSubmitDraft.json.requiresUpfrontListingFee, true);

      const blockedDraftId = (freeSubmitDraft.json.event as { id: string }).id;
      const freeSubmitBlocked = await apiCall(
        hostJar,
        'POST',
        `/api/host/events/${blockedDraftId}/submit`,
        {}
      );
      assert.equal(freeSubmitBlocked.status, 503);

      const createEv = await apiCall(hostJar, 'POST', '/api/host/events', {
        title: 'Maseru Acoustic Night',
        description: 'Live acoustic showcase at Pioneer Stage',
        category: 'Music',
        venueName: 'Pioneer Stage',
        town: 'Maseru',
        posterUrl: 'https://example.com/poster.jpg',
        startsAt,
        endsAt,
        reentryAllowed: true,
        submitForReview: false,
        ticketTypes: [{ name: 'Free RSVP', priceLsl: 0, quantity: 3 }],
      });
      assert.equal(createEv.status, 201);
      const evId = (createEv.json.event as { id: string }).id;
      const evCode = (createEv.json.event as { event_code: string }).event_code;

      const hostEvs = await apiCall(hostJar, 'GET', '/api/host/events');
      assert.equal(hostEvs.status, 200);
      const createdEvEntry = (hostEvs.json.events as Array<{
        id: string;
        ticket_types: Array<{ id: string }>;
      }>).find((e) => e.id === evId)!;
      const ttId = createdEvEntry.ticket_types[0].id;

      // Update ticket quantity to 2 pre-sale
      const editTt = await apiCall(
        hostJar,
        'PATCH',
        `/api/host/events/${evId}/ticket-types/${ttId}`,
        { quantityTotal: 2 }
      );
      assert.equal(editTt.status, 200);

      // Admin waives listing fee -> host submits -> admin approves
      const waiveRes = await apiCall(adminJar, 'PATCH', `/api/admin/events/${evId}/flags`, {
        listingFeeWaived: true,
      });
      assert.equal(waiveRes.status, 200);

      const submitEv = await apiCall(hostJar, 'POST', `/api/host/events/${evId}/submit`, {});
      assert.equal(submitEv.status, 200);

      const approveEv = await apiCall(adminJar, 'POST', `/api/admin/events/${evId}/decision`, {
        decision: 'live',
      });
      assert.equal(approveEv.status, 200);

      // Generate gate access PIN
      const gateSetup = await apiCall(hostJar, 'POST', `/api/host/events/${evId}/gate-access`, {});
      assert.equal(gateSetup.status, 200);
      const gatePin = String(gateSetup.json.pin);
      assert.equal(gatePin.length, 6);

      // 6. Discovery, reactions, comments, reports
      const feed = await apiCall(buyerJar, 'GET', '/api/events?q=Acoustic&town=Maseru');
      assert.equal(feed.status, 200);
      assert.equal((feed.json.events as unknown[]).length, 1);

      const detail = await apiCall(buyerJar, 'GET', `/api/events/${evId}`);
      assert.equal(detail.status, 200);

      const reactRes = await apiCall(buyerJar, 'POST', `/api/events/${evId}/react`, {
        type: 'like',
      });
      assert.equal(reactRes.status, 200);
      assert.equal(reactRes.json.active, true);

      const cmtRes = await apiCall(buyerJar, 'POST', `/api/events/${evId}/comments`, {
        text: 'Looking forward to the acoustic night!',
      });
      assert.equal(cmtRes.status, 201);
      const commentId = (cmtRes.json.comment as { id: string }).id;

      const rptRes = await apiCall(hostJar, 'POST', '/api/reports', {
        targetType: 'comment',
        targetId: commentId,
        reason: 'Test moderation check',
      });
      assert.equal(rptRes.status, 201);

      // 7. Concurrent checkout oversell protection (2 tickets available, 3 concurrent requests of qty=1)
      const checkoutResults = await Promise.all([
        apiCall(buyerJar, 'POST', '/api/orders/checkout', {
          eventId: evId,
          provider: 'mpesa',
          items: [{ ticketTypeId: ttId, holderNames: ['Holder One'] }],
        }),
        apiCall(buyerJar, 'POST', '/api/orders/checkout', {
          eventId: evId,
          provider: 'mpesa',
          items: [{ ticketTypeId: ttId, holderNames: ['Holder Two'] }],
        }),
        apiCall(buyerJar, 'POST', '/api/orders/checkout', {
          eventId: evId,
          provider: 'mpesa',
          items: [{ ticketTypeId: ttId, holderNames: ['Holder Three'] }],
        }),
      ]);
      const okCheckouts = checkoutResults.filter((r) => r.status === 201);
      const failedCheckouts = checkoutResults.filter((r) => r.status === 400);
      assert.equal(okCheckouts.length, 2);
      assert.equal(failedCheckouts.length, 1);

      // Orders, tickets & 24h upcoming notifications
      const myOrders = await apiCall(buyerJar, 'GET', '/api/orders/mine');
      assert.equal(myOrders.status, 200);
      assert.equal((myOrders.json.orders as unknown[]).length, 2);

      const firstOrderId = String((okCheckouts[0].json.order as { id: string }).id);
      const orderDetail = await apiCall(buyerJar, 'GET', `/api/orders/${firstOrderId}/status`);
      assert.equal(orderDetail.status, 200);

      const myTickets = await apiCall(buyerJar, 'GET', '/api/tickets/mine');
      assert.equal(myTickets.status, 200);
      const ticketsList = myTickets.json.tickets as Array<{
        id: string;
        qr_token: string;
        reference_code: string;
      }>;
      assert.equal(ticketsList.length, 2);

      const ntfs = await apiCall(buyerJar, 'GET', '/api/notifications');
      assert.equal(ntfs.status, 200);
      assert.ok((ntfs.json.notifications as unknown[]).length >= 2);

      const readAll = await apiCall(buyerJar, 'POST', '/api/notifications/read-all', {});
      assert.equal(readAll.status, 200);

      // 8. Verified Host QR inspect & check-in + CSV + Dashboard
      const inspect1 = await apiCall(hostJar, 'POST', '/api/host/qr-inspect', {
        qrInput: `/t/${ticketsList[0].qr_token}`,
        eventId: evId,
      });
      assert.equal(inspect1.status, 200);
      assert.equal(inspect1.json.found, true);
      assert.equal(inspect1.json.checkStatus, 'valid');

      const hostCheckin = await apiCall(hostJar, 'POST', '/api/host/qr-confirm-checkin', {
        ticketId: ticketsList[0].id,
        action: 'checkin',
        gateLabel: 'VIP Door',
      });
      assert.equal(hostCheckin.status, 200);
      assert.equal(hostCheckin.json.status, 'checked_in');

      const hostCheckinDup = await apiCall(hostJar, 'POST', '/api/host/qr-confirm-checkin', {
        ticketId: ticketsList[0].id,
        action: 'checkin',
        gateLabel: 'VIP Door',
      });
      assert.equal(hostCheckinDup.status, 409);

      const dash = await apiCall(hostJar, 'GET', `/api/host/events/${evId}/dashboard`);
      assert.equal(dash.status, 200);
      assert.equal((dash.json.attendees as unknown[]).length, 2);

      const csv = await apiCall(hostJar, 'GET', `/api/host/events/${evId}/attendees.csv`);
      assert.equal(csv.status, 200);
      assert.ok(csv.text.includes(ticketsList[0].reference_code));

      // 9. Gate staff PIN auth, live scan, offline bundle & offline sync
      const gateAuth = await apiCall(gateJar, 'POST', `/api/gate/${evCode}/verify-pin`, {
        pin: gatePin,
      });
      assert.equal(gateAuth.status, 200);
      const gateToken = String(gateAuth.json.gateToken);

      const gateStats = await apiCall(gateJar, 'GET', `/api/gate/${evCode}/stats`, undefined, {
        'x-gate-token': gateToken,
      });
      assert.equal(gateStats.status, 200);
      assert.equal(gateStats.json.checkedIn, 1);
      assert.equal(gateStats.json.total, 2);

      const bundle = await apiCall(
        gateJar,
        'GET',
        `/api/gate/${evCode}/offline-bundle`,
        undefined,
        { 'x-gate-token': gateToken }
      );
      assert.equal(bundle.status, 200);
      assert.equal((bundle.json.tickets as unknown[]).length, 2);

      const offlineSync = await apiCall(
        gateJar,
        'POST',
        `/api/gate/${evCode}/sync-offline`,
        {
          scans: [
            {
              referenceCode: ticketsList[1].reference_code,
              action: 'checkin',
              gateLabel: 'Gate North',
              at: new Date().toISOString(),
            },
            {
              referenceCode: ticketsList[0].reference_code,
              action: 'checkin',
              gateLabel: 'Gate North',
              at: new Date().toISOString(),
            },
          ],
        },
        { 'x-gate-token': gateToken }
      );
      assert.equal(offlineSync.status, 200);
      assert.equal(offlineSync.json.synced, 2);
      assert.equal(offlineSync.json.duplicates, 1);

      // 10. Admin comment moderation, settings update, user suspension, audit log, & payment callback guard
      const hideCmt = await apiCall(adminJar, 'POST', `/api/admin/comments/${commentId}/hide`, {});
      assert.equal(hideCmt.status, 200);

      const settingsUpd = await apiCall(adminJar, 'PATCH', '/api/admin/settings', {
        service_fee_percent: 9,
      });
      assert.equal(settingsUpd.status, 200);

      const suspendRes = await apiCall(adminJar, 'POST', `/api/admin/users/${buyerUser.id}/suspend`, {
        suspended: true,
      });
      assert.equal(suspendRes.status, 200);

      const suspendedMe = await apiCall(buyerJar, 'GET', '/api/auth/me');
      assert.equal(suspendedMe.json.user, null);

      const overview = await apiCall(adminJar, 'GET', '/api/admin/overview');
      assert.equal(overview.status, 200);
      assert.ok((overview.json.auditLogs as unknown[]).length >= 4);
      const openReport = (overview.json.reports as Array<{ id: string }>).find(Boolean);
      if (openReport) {
        const resolveRpt = await apiCall(
          adminJar,
          'POST',
          `/api/admin/reports/${openReport.id}/resolve`,
          {}
        );
        assert.equal(resolveRpt.status, 200);
      }

      const callbackBlocked = await realFetch(`${baseUrl}/api/payments/callback/mpesa`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerReference: 'FAKE', status: 'paid' }),
      });
      assert.equal(callbackBlocked.status, 503);

      // Host cancels event
      const cancelEv = await apiCall(hostJar, 'POST', `/api/host/events/${evId}/cancel`, {});
      assert.equal(cancelEv.status, 200);

      // Background reconciliation tick acquires lease cleanly over PostgreSQL
      const tick1 = await pgRunReconciliationTick();
      assert.equal(tick1.acquiredLease, true);
      const tick2 = await pgRunReconciliationTick();
      assert.equal(tick2.acquiredLease, false);
      await runReconciliationTickAsync();
    } finally {
      globalThis.fetch = realFetch;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      setPgPoolForTests(null);
    }
  });

  it('39. creates AES-256-GCM encrypted SQLite backups, rejects tampering/wrong passphrase, and verifies decryption', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'source.db');
    const backupDir = path.join(dir, 'backups');

    closeDatabase();
    initDatabase(dbPath);
    db.prepare(
      `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, created_at)
       VALUES ('usr_enc_1', 'Encrypted User', 'enc@eventify.ls', ?, 'attendee', 'none', ?)`
    ).run(hashPassword('EncPass123!'), new Date().toISOString());

    const passphrase = 'Strong-Eventify-Backup-Passphrase-2026!';
    assert.throws(
      () => createEncryptedSqliteBackup(dbPath, backupDir, 'too-short'),
      /at least 12 characters/
    );

    const encResult = createEncryptedSqliteBackup(dbPath, backupDir, passphrase);
    assert.equal(encResult.integrityCheck, 'ok');
    assert.equal(encResult.plaintextRemoved, true);
    assert.equal(encResult.tableCounts.profiles, 1);
    assert.ok(fs.existsSync(encResult.encryptedPath));
    assert.equal(fs.statSync(encResult.encryptedPath).mode & 0o777, 0o600);

    // Ensure no unencrypted .db file remains in backupDir
    const dirFiles = fs.readdirSync(backupDir);
    assert.equal(dirFiles.filter((f) => f.endsWith('.db')).length, 0);
    assert.equal(dirFiles.filter((f) => f.endsWith('.db.enc')).length, 1);

    // Wrong passphrase fails closed
    const badRestorePath = path.join(dir, 'bad-restore.db');
    assert.throws(
      () =>
        decryptAndVerifyEncryptedBackup(
          encResult.encryptedPath,
          badRestorePath,
          'Wrong-Passphrase-999!'
        ),
      /authentication failed/
    );
    assert.equal(fs.existsSync(badRestorePath), false);

    // Tampering with ciphertext is detected and rejected
    const tamperedPath = path.join(backupDir, 'tampered.db.enc');
    const rawEnc = fs.readFileSync(encResult.encryptedPath);
    rawEnc[rawEnc.length - 5] ^= 0xff;
    fs.writeFileSync(tamperedPath, rawEnc, { mode: 0o600 });
    assert.throws(
      () => decryptAndVerifyEncryptedBackup(tamperedPath, badRestorePath, passphrase),
      /authentication failed/
    );

    // Valid passphrase restores exact verified database
    const goodRestorePath = path.join(dir, 'restored.db');
    const dec = decryptAndVerifyEncryptedBackup(encResult.encryptedPath, goodRestorePath, passphrase);
    assert.equal(dec.integrityCheck, 'ok');
    assert.equal(dec.sha256, encResult.sha256);
    assert.equal(dec.tableCounts.profiles, 1);
    assert.equal(fs.statSync(goodRestorePath).mode & 0o777, 0o600);

    closeDatabase();
  });

  it('40. enforces cutover session & reset-token revocation plus field-level and referential-integrity parity', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'cutover.db');
    closeDatabase();
    initDatabase(dbPath);

    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    db.prepare(
      `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, consent_accepted_at, created_at)
       VALUES ('usr_adm', 'Admin One', 'admin@eventify.ls', ?, 'admin', 'approved', ?, ?),
              ('usr_host', 'Host One', 'host@eventify.ls', ?, 'host', 'approved', ?, ?)`
    ).run(
      hashPassword('AdminPass123!'),
      nowIso,
      nowIso,
      hashPassword('HostPass123!'),
      nowIso,
      nowIso
    );
    db.prepare(
      `INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
       VALUES (?, 'usr_adm', ?, ?), (?, 'usr_host', ?, ?)`
    ).run(sha256('tok1'), futureIso, nowIso, sha256('tok2'), futureIso, nowIso);
    db.prepare(
      `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, used_at, created_at, requested_ip)
       VALUES ('prt_1', 'usr_host', ?, ?, NULL, ?, '127.0.0.1')`
    ).run(sha256('rst1'), futureIso, nowIso);
    db.prepare(
      `INSERT INTO events (id, event_code, host_id, title, description, category, venue_name, town, poster_url, starts_at, ends_at, status, created_at)
       VALUES ('evt_c1', 'EVTC01', 'usr_host', 'Cutover Show', 'Desc', 'Music', 'Main Hall', 'Maseru', 'https://example.com/a.jpg', ?, ?, 'live', ?)`
    ).run(nowIso, futureIso, nowIso);

    const mockPool = createSimulatedPgPool();
    setPgPoolForTests(mockPool as unknown as import('pg').Pool);
    try {
      await ensurePgSchemaMigrated();
      // Pre-seed stale PG session & reset token that MUST be purged during cutover
      await mockPool.query(
        `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, created_at)
         VALUES ('usr_stale', 'Stale', 'stale@eventify.ls', 'h', 'attendee', 'none', $1)`,
        [nowIso]
      );
      await mockPool.query(
        `INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
         VALUES ('stale_tok', 'usr_stale', $1, $2)`,
        [futureIso, nowIso]
      );
      await mockPool.query(
        `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at, requested_ip)
         VALUES ('prt_stale', 'usr_stale', 'stale_prt', $1, $2, '127.0.0.1')`,
        [futureIso, nowIso]
      );
      await mockPool.query("DELETE FROM profiles WHERE id = 'usr_stale'");

      const res = await runSqliteToPgMigration({
        sqlitePath: dbPath,
        dryRun: false,
        runInTx: withPgTransaction as <T>(fn: (tx: PgQueryable) => Promise<T>) => Promise<T>,
      });

      assert.equal(res.revokedOnCutover?.enabled, true);
      assert.equal(res.revokedOnCutover?.sessionsSkippedFromSource, 2);
      assert.equal(res.revokedOnCutover?.passwordResetTokensSkippedFromSource, 1);
      assert.equal(res.insertedCounts.profiles, 2);
      assert.equal(res.insertedCounts.events, 1);
      assert.equal(res.insertedCounts.sessions, 0);
      assert.equal(res.insertedCounts.password_reset_tokens, 0);
      assert.equal(res.parity?.matched, true);
      assert.equal(res.parity?.fieldParityChecked, true);
      assert.equal(res.parity?.fieldMismatches.length, 0);
      assert.equal(res.parity?.referentialIntegrityOk, true);
      assert.equal(res.parity?.tableCounts.sessions.postgres, 0);
      assert.equal(res.parity?.tableCounts.password_reset_tokens.postgres, 0);

      // Field-level mismatch detection catches corrupted column values even when row counts match
      await mockPool.query(
        "UPDATE profiles SET full_name = 'Tampered Name' WHERE id = 'usr_host'"
      );
      const { plan, rowsByTable } = inspectSqliteSource(dbPath);
      const tamperedParity = await withPgTransaction((tx) =>
        verifySqlitePgParity(tx, plan, rowsByTable)
      );
      assert.equal(tamperedParity.matched, false);
      assert.ok(
        tamperedParity.fieldMismatches.some(
          (m) => m.table === 'profiles' && m.column === 'full_name' && m.reason === 'value_mismatch'
        )
      );
    } finally {
      setPgPoolForTests(null);
      closeDatabase();
    }
  });
});
