import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { createApp } from '../server/app.ts';
import { validateRuntimeConfig } from '../server/config.ts';
import { bootstrapFirstAdminFromEnv, createServerAdmin } from '../server/create-admin.ts';
import { generateId, generatePasswordResetToken, hashPassword, sha256 } from '../server/crypto.ts';
import { closeDatabase, db, initDatabase } from '../server/db.ts';
import { getEmailTransport, setEmailTransportForTests, type EmailMessage } from '../server/email.ts';
import { createConsistentSqliteBackup } from '../server/db-backup.ts';
import {
  inspectSqliteSource,
  runSqliteToPgMigration,
} from '../server/migrate-sqlite-to-pg.ts';
import {
  assertDatabaseDriverSupportedForStartup,
  buildPgPoolConfig,
  sanitizePgError,
  setPgPoolForTests,
} from '../server/pg.ts';
import { PG_MIGRATIONS, PG_SCHEMA_TABLES, runPgMigrations, type PgQueryable } from '../server/pg-schema.ts';
import {
  pgBootstrapFirstAdmin,
  pgConsumePasswordResetToken,
  pgCreateOrRotateServerAdmin,
  pgFinalizeOrderFromProvider,
  pgGateScanTicket,
  pgHostCheckinTicket,
  pgReserveTicketsForOrder,
  pgRunReconciliationTick,
  pgSyncOfflineGateScans,
  StoreError,
} from '../server/pg-store.ts';

interface RunningServer {
  baseUrl: string;
  close: () => Promise<void>;
}

const tempDirs: string[] = [];

function makeTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eventify-stage-a-'));
  tempDirs.push(dir);
  return path.join(dir, 'test.db');
}

async function startTestServer(): Promise<RunningServer> {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral port.');
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function apiJson(
  baseUrl: string,
  route: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
    rawBody?: string;
    contentType?: string;
    headers?: Record<string, string>;
    cookie?: string;
    csrfToken?: string;
    origin?: string | null;
  } = {}
): Promise<{ status: number; headers: Headers; data: Record<string, unknown>; text: string }> {
  const method = (options.method || 'GET').toUpperCase();
  const headers: Record<string, string> = { ...(options.headers || {}) };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  if (options.cookie) {
    headers.Cookie = options.cookie;
  }
  if (options.csrfToken) {
    headers['X-CSRF-Token'] = options.csrfToken;
  }
  if (options.origin !== undefined && options.origin !== null) {
    headers.Origin = options.origin;
  }
  if (options.contentType) {
    headers['Content-Type'] = options.contentType;
  } else if (
    options.body !== undefined ||
    method === 'POST' ||
    method === 'PUT' ||
    method === 'PATCH' ||
    method === 'DELETE'
  ) {
    if (!headers['Content-Type'] && options.rawBody === undefined) {
      headers['Content-Type'] = 'application/json';
    }
  }
  const body =
    options.rawBody !== undefined
      ? options.rawBody
      : options.body !== undefined
        ? JSON.stringify(options.body)
        : undefined;
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers,
    body,
  });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = {};
  }
  return { status: res.status, headers: res.headers, data, text };
}

function getSetCookies(headers: Headers): string[] {
  const h = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof h.getSetCookie === 'function') {
    return h.getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

function extractCookiePair(headers: Headers, cookieName: string): { pair: string; raw: string } {
  const list = getSetCookies(headers);
  const raw = list.find((c) => c.startsWith(`${cookieName}=`)) || '';
  const firstSegment = raw.split(';')[0] || '';
  assert.ok(
    firstSegment.startsWith(`${cookieName}=`),
    `Expected Set-Cookie for ${cookieName}, got ${JSON.stringify(list)}`
  );
  return { pair: firstSegment, raw };
}

function mergeCookies(...cookieHeaders: Array<string | Headers>): string {
  const jar = new Map<string, string>();
  for (const src of cookieHeaders) {
    const items = typeof src === 'string' ? [src] : getSetCookies(src).map((c) => c.split(';')[0] || '');
    for (const item of items) {
      const idx = item.indexOf('=');
      if (idx <= 0) continue;
      const k = item.slice(0, idx).trim();
      const v = item.slice(idx + 1).trim();
      if (!v) {
        jar.delete(k);
      } else {
        jar.set(k, `${k}=${v}`);
      }
    }
  }
  return Array.from(jar.values()).join('; ');
}

function resetEnv() {
  delete process.env.NODE_ENV;
  delete process.env.SESSION_SECRET;
  delete process.env.TRUST_PROXY;
  delete process.env.APP_URL;
  delete process.env.SHARED_APP_URL;
  delete process.env.ALLOWED_ORIGINS;
  delete process.env.NG_ALLOWED_HOSTS;
  delete process.env.CSP_HEADER_VALUE;
  delete process.env.ALLOW_EMBEDDED_COOKIES;
  delete process.env.ENABLE_DEMO_SEED;
  delete process.env.ENABLE_MOCK_PAYMENT_SIMULATION;
  delete process.env.PAID_PAYMENTS_ENABLED;
  delete process.env.PAYMENT_PROVIDER_MODE;
  delete process.env.PAYMENT_WEBHOOK_SECRET;
  delete process.env.EVENTIFY_DB_PATH;
  delete process.env.ADMIN_BOOTSTRAP_ENABLED;
  delete process.env.ADMIN_BOOTSTRAP_EMAIL;
  delete process.env.ADMIN_BOOTSTRAP_PASSWORD;
  delete process.env.ADMIN_BOOTSTRAP_NAME;
  delete process.env.EMAIL_PROVIDER;
  delete process.env.EMAIL_FROM;
  delete process.env.EMAIL_API_KEY;
  delete process.env.EMAIL_WEBHOOK_URL;
  delete process.env.DB_DRIVER;
  delete process.env.DATABASE_URL;
  delete process.env.PG_POOL_MAX;
  delete process.env.PG_SSL_REJECT_UNAUTHORIZED;
  setEmailTransportForTests(null);
  setPgPoolForTests(null);
}

describe('Stage A security and stability remediation', () => {
  beforeEach(() => {
    resetEnv();
    closeDatabase();
  });

  after(() => {
    resetEnv();
    closeDatabase();
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('1. initializes a clean database with zero demo users or demo events by default', () => {
    const dbPath = makeTempDbPath();
    initDatabase(dbPath);

    const profileCount = (db.prepare('SELECT COUNT(*) as c FROM profiles').get() as { c: number }).c;
    const eventCount = (db.prepare('SELECT COUNT(*) as c FROM events').get() as { c: number }).c;
    assert.equal(profileCount, 0);
    assert.equal(eventCount, 0);
  });

  it('2. validateRuntimeConfig rejects unsafe production settings and accepts valid fail-closed settings', () => {
    process.env.NODE_ENV = 'production';
    assert.throws(() => validateRuntimeConfig(), /SESSION_SECRET/);

    process.env.SESSION_SECRET = 'short-secret';
    assert.throws(() => validateRuntimeConfig(), /SESSION_SECRET/);

    process.env.SESSION_SECRET = 'a'.repeat(32);
    process.env.ENABLE_DEMO_SEED = 'true';
    assert.throws(() => validateRuntimeConfig(), /ENABLE_DEMO_SEED/);

    delete process.env.ENABLE_DEMO_SEED;
    process.env.ENABLE_MOCK_PAYMENT_SIMULATION = 'true';
    assert.throws(() => validateRuntimeConfig(), /ENABLE_MOCK_PAYMENT_SIMULATION/);

    delete process.env.ENABLE_MOCK_PAYMENT_SIMULATION;
    process.env.PAID_PAYMENTS_ENABLED = 'true';
    assert.throws(() => validateRuntimeConfig(), /PAID_PAYMENTS_ENABLED/);

    delete process.env.PAID_PAYMENTS_ENABLED;
    process.env.PAYMENT_PROVIDER_MODE = 'chaperone';
    assert.throws(() => validateRuntimeConfig(), /PAYMENT_PROVIDER_MODE/);

    process.env.PAYMENT_PROVIDER_MODE = 'disabled';
    assert.doesNotThrow(() => validateRuntimeConfig());

    process.env.TRUST_PROXY = 'true';
    assert.throws(() => validateRuntimeConfig(), /TRUST_PROXY/);
    process.env.TRUST_PROXY = '1';
    assert.doesNotThrow(() => validateRuntimeConfig());
  });

  it('3. removes public first-run admin status and claim endpoints', async () => {
    initDatabase(makeTempDbPath());
    const srv = await startTestServer();
    try {
      const statusRes = await apiJson(srv.baseUrl, '/api/auth/admin-status');
      assert.equal(statusRes.status, 404);

      const claimRes = await apiJson(srv.baseUrl, '/api/auth/claim-admin', {
        method: 'POST',
        body: { email: 'attacker@example.ls', password: 'Password12345!' },
      });
      assert.equal(claimRes.status, 404);
    } finally {
      await srv.close();
    }
  });

  it('4. createServerAdmin enforces password strength, protects non-admins without promote, and revokes sessions on rotation', async () => {
    initDatabase(makeTempDbPath());

    assert.throws(
      () => createServerAdmin({ email: 'admin@eventify.ls', password: 'short' }),
      /at least 12 characters/
    );
    assert.throws(
      () => createServerAdmin({ email: 'not-an-email', password: 'StrongPassword123!' }),
      /valid admin email/
    );

    const regularId = generateId('usr');
    db.prepare(
      `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, created_at)
       VALUES (?, 'Regular User', 'user@eventify.ls', ?, 'attendee', 'none', ?)`
    ).run(regularId, hashPassword('UserPass123!'), new Date().toISOString());

    assert.throws(
      () => createServerAdmin({ email: 'user@eventify.ls', password: 'StrongPassword123!' }),
      /--promote/
    );

    const created = createServerAdmin({
      email: 'ops@eventify.ls',
      password: 'InitialAdminPass123!',
      fullName: 'Ops Admin',
    });
    assert.equal(created.updated, false);

    // Log in to obtain a session, then rotate password and verify session is revoked
    const srv = await startTestServer();
    try {
      const login1 = await apiJson(srv.baseUrl, '/api/auth/admin-login', {
        method: 'POST',
        body: { email: 'ops@eventify.ls', password: 'InitialAdminPass123!' },
      });
      assert.equal(login1.status, 200);
      const oldToken = String(login1.data.token);

      const meBefore = await apiJson(srv.baseUrl, '/api/auth/me', { token: oldToken });
      assert.ok(meBefore.data.user);

      const rotated = createServerAdmin({
        email: 'ops@eventify.ls',
        password: 'RotatedAdminPass456!',
      });
      assert.equal(rotated.updated, true);

      const meAfter = await apiJson(srv.baseUrl, '/api/auth/me', { token: oldToken });
      assert.equal(meAfter.data.user, null);

      const auditRows = db
        .prepare('SELECT action FROM admin_audit_log ORDER BY created_at ASC')
        .all() as Array<{ action: string }>;
      assert.ok(auditRows.some((r) => r.action === 'admin_created'));
      assert.ok(auditRows.some((r) => r.action === 'admin_password_rotated'));
    } finally {
      await srv.close();
    }
  });

  it('5. admin-login binds strictly to admin email+password, rejects non-admins, audits attempts, and rate limits', async () => {
    initDatabase(makeTempDbPath());
    createServerAdmin({
      email: 'admin@eventify.ls',
      password: 'AdminSecretPassword123!',
    });

    const hostId = generateId('usr');
    db.prepare(
      `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, created_at)
       VALUES (?, 'Host User', 'host@eventify.ls', ?, 'host', 'approved', ?)`
    ).run(hostId, hashPassword('HostPassword123!'), new Date().toISOString());

    const srv = await startTestServer();
    try {
      const hostAttempt = await apiJson(srv.baseUrl, '/api/auth/admin-login', {
        method: 'POST',
        body: { email: 'host@eventify.ls', password: 'HostPassword123!' },
      });
      assert.equal(hostAttempt.status, 401);

      for (let i = 0; i < 5; i++) {
        const bad = await apiJson(srv.baseUrl, '/api/auth/admin-login', {
          method: 'POST',
          body: { email: 'admin@eventify.ls', password: `WrongPass${i}!!` },
        });
        assert.equal(bad.status, 401);
      }

      const blocked = await apiJson(srv.baseUrl, '/api/auth/admin-login', {
        method: 'POST',
        body: { email: 'admin@eventify.ls', password: 'AdminSecretPassword123!' },
      });
      assert.equal(blocked.status, 429);
      assert.ok(Number(blocked.headers.get('retry-after')) > 0);

      const failedLogs = (
        db.prepare("SELECT COUNT(*) as c FROM admin_audit_log WHERE action = 'admin_login_failed'").get() as {
          c: number;
        }
      ).c;
      assert.equal(failedLogs, 6);
    } finally {
      await srv.close();
    }
  });

  it('6. login and register enforce bounded rate limits with 429 and Retry-After', async () => {
    initDatabase(makeTempDbPath());
    const userId = generateId('usr');
    db.prepare(
      `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, created_at)
       VALUES (?, 'Lineo', 'buyer@eventify.ls', ?, 'attendee', 'none', ?)`
    ).run(userId, hashPassword('BuyerPass123!'), new Date().toISOString());

    const srv = await startTestServer();
    try {
      for (let i = 0; i < 8; i++) {
        const fail = await apiJson(srv.baseUrl, '/api/auth/login', {
          method: 'POST',
          body: { email: 'buyer@eventify.ls', password: 'wrong-password' },
        });
        assert.equal(fail.status, 401);
      }
      const loginBlocked = await apiJson(srv.baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { email: 'buyer@eventify.ls', password: 'BuyerPass123!' },
      });
      assert.equal(loginBlocked.status, 429);
      assert.ok(Number(loginBlocked.headers.get('retry-after')) > 0);

      for (let i = 0; i < 10; i++) {
        const reg = await apiJson(srv.baseUrl, '/api/auth/register', {
          method: 'POST',
          body: {
            fullName: `User ${i}`,
            email: `reg${i}@eventify.ls`,
            password: 'Password123!',
            consentAccepted: true,
          },
        });
        assert.equal(reg.status, 201);
      }
      const regBlocked = await apiJson(srv.baseUrl, '/api/auth/register', {
        method: 'POST',
        body: {
          fullName: 'User 11',
          email: 'reg11@eventify.ls',
          password: 'Password123!',
          consentAccepted: true,
        },
      });
      assert.equal(regBlocked.status, 429);
      assert.ok(Number(regBlocked.headers.get('retry-after')) > 0);
    } finally {
      await srv.close();
    }
  });

  it('7. mock payment simulation returns 404 by default and in production', async () => {
    initDatabase(makeTempDbPath());
    const srv = await startTestServer();
    try {
      const reg = await apiJson(srv.baseUrl, '/api/auth/register', {
        method: 'POST',
        body: {
          fullName: 'Tester',
          email: 'tester@eventify.ls',
          password: 'Password123!',
          consentAccepted: true,
        },
      });
      const token = String(reg.data.token);

      const defaultRes = await apiJson(srv.baseUrl, '/api/payments/mock/simulate', {
        method: 'POST',
        token,
        body: { orderId: 'ord_missing', outcome: 'paid' },
      });
      assert.equal(defaultRes.status, 404);

      process.env.NODE_ENV = 'production';
      process.env.ENABLE_MOCK_PAYMENT_SIMULATION = 'true';
      const prodRes = await apiJson(srv.baseUrl, '/api/payments/mock/simulate', {
        method: 'POST',
        token,
        body: { orderId: 'ord_missing', outcome: 'paid' },
      });
      assert.equal(prodRes.status, 404);
    } finally {
      await srv.close();
    }
  });

  it('8. payment webhook callbacks fail closed with 503 and do not modify orders', async () => {
    initDatabase(makeTempDbPath());
    const buyerId = generateId('usr');
    const hostId = generateId('usr');
    const eventId = generateId('evt');
    const orderId = generateId('ord');
    const nowIso = new Date().toISOString();

    db.prepare(
      `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, created_at)
       VALUES (?, 'Buyer', 'b@eventify.ls', ?, 'attendee', 'none', ?)`
    ).run(buyerId, hashPassword('Password123!'), nowIso);
    db.prepare(
      `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, created_at)
       VALUES (?, 'Host', 'h@eventify.ls', ?, 'host', 'approved', ?)`
    ).run(hostId, hashPassword('Password123!'), nowIso);
    db.prepare(
      `INSERT INTO events (id, event_code, host_id, title, description, category, venue_name, town, poster_url, starts_at, ends_at, status, created_at)
       VALUES (?, 'EVT1', ?, 'Paid Event', 'Desc', 'Music', 'Venue', 'Maseru', '/p.jpg', ?, ?, 'live', ?)`
    ).run(
      eventId,
      hostId,
      new Date(Date.now() + 86400_000).toISOString(),
      new Date(Date.now() + 2 * 86400_000).toISOString(),
      nowIso
    );
    db.prepare(
      `INSERT INTO orders (id, order_ref, buyer_id, event_id, order_kind, subtotal, service_fee, total, provider, provider_reference, status, mobile_number, items_json, created_at)
       VALUES (?, 'ELORD-TEST', ?, ?, 'ticket', 10000, 800, 10800, 'mpesa', 'MPESA-REF-1', 'pending', '26658000000', '[]', ?)`
    ).run(orderId, buyerId, eventId, nowIso);

    const srv = await startTestServer();
    try {
      const cbRes = await apiJson(srv.baseUrl, '/api/payments/callback/mpesa', {
        method: 'POST',
        body: { providerReference: 'MPESA-REF-1', status: 'paid', amountCents: 10800 },
      });
      assert.equal(cbRes.status, 503);

      const orderRow = db.prepare('SELECT status FROM orders WHERE id = ?').get(orderId) as { status: string };
      assert.equal(orderRow.status, 'pending');
    } finally {
      await srv.close();
    }
  });

  it('9. blocks paid checkout, listing-fee, and boost with 503 while preserving M0 free ticket passes', async () => {
    initDatabase(makeTempDbPath());
    const srv = await startTestServer();
    try {
      const hostId = generateId('usr');
      const nowIso = new Date().toISOString();
      db.prepare(
        `INSERT INTO profiles (id, full_name, email, password_hash, mobile_number, role, host_status, created_at)
         VALUES (?, 'Verified Host', 'verified@eventify.ls', ?, '26658123456', 'host', 'approved', ?)`
      ).run(hostId, hashPassword('HostPass123!'), nowIso);

      const hostLogin = await apiJson(srv.baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { email: 'verified@eventify.ls', password: 'HostPass123!' },
      });
      const hostToken = String(hostLogin.data.token);

      const buyerReg = await apiJson(srv.baseUrl, '/api/auth/register', {
        method: 'POST',
        body: {
          fullName: 'Attendee One',
          email: 'att1@eventify.ls',
          password: 'Password123!',
          consentAccepted: true,
        },
      });
      const buyerToken = String(buyerReg.data.token);

      // Seed a live paid event and a live free event
      const paidEventId = generateId('evt');
      const paidTtId = generateId('tt');
      const freeEventId = generateId('evt');
      const freeTtId = generateId('tt');
      const draftFreeEventId = generateId('evt');
      const draftFreeTtId = generateId('tt');
      const startsAt = new Date(Date.now() + 86400_000).toISOString();
      const endsAt = new Date(Date.now() + 2 * 86400_000).toISOString();

      const insertEvent = db.prepare(
        `INSERT INTO events (id, event_code, host_id, title, description, category, venue_name, town, poster_url, starts_at, ends_at, status, listing_fee_waived, created_at)
         VALUES (?, ?, ?, ?, 'Desc', 'Music', 'Venue', 'Maseru', '/p.jpg', ?, ?, ?, ?, ?)`
      );
      const insertTt = db.prepare(
        `INSERT INTO ticket_types (id, event_id, name, price_lsl, quantity_total, sales_end_at)
         VALUES (?, ?, ?, ?, 100, ?)`
      );

      insertEvent.run(paidEventId, 'PAID01', hostId, 'Paid Concert', startsAt, endsAt, 'live', 0, nowIso);
      insertTt.run(paidTtId, paidEventId, 'General', 15000, endsAt);

      insertEvent.run(freeEventId, 'FREE01', hostId, 'Free Meetup', startsAt, endsAt, 'live', 1, nowIso);
      insertTt.run(freeTtId, freeEventId, 'Free Pass', 0, endsAt);

      insertEvent.run(draftFreeEventId, 'DFREE1', hostId, 'Draft Free Meetup', startsAt, endsAt, 'draft', 0, nowIso);
      insertTt.run(draftFreeTtId, draftFreeEventId, 'Free Pass', 0, endsAt);

      // Paid checkout -> 503 with zero orders/reservations written
      const paidCheckout = await apiJson(srv.baseUrl, '/api/orders/checkout', {
        method: 'POST',
        token: buyerToken,
        body: {
          eventId: paidEventId,
          provider: 'mpesa',
          mobileNumber: '58123456',
          items: [{ ticketTypeId: paidTtId, holderNames: ['Attendee One'] }],
        },
      });
      assert.equal(paidCheckout.status, 503);
      assert.equal((db.prepare('SELECT COUNT(*) as c FROM orders').get() as { c: number }).c, 0);
      assert.equal((db.prepare('SELECT COUNT(*) as c FROM reservations').get() as { c: number }).c, 0);

      // Listing-fee submit -> 503
      const submitFree = await apiJson(srv.baseUrl, `/api/host/events/${draftFreeEventId}/submit`, {
        method: 'POST',
        token: hostToken,
        body: { provider: 'mpesa', mobileNumber: '58123456' },
      });
      assert.equal(submitFree.status, 503);

      // Boost -> 503
      const boostRes = await apiJson(srv.baseUrl, `/api/host/events/${paidEventId}/boost`, {
        method: 'POST',
        token: hostToken,
        body: { provider: 'mpesa', mobileNumber: '58123456' },
      });
      assert.equal(boostRes.status, 503);

      // Free ticket checkout -> 201 and issues valid ticket
      const freeCheckout = await apiJson(srv.baseUrl, '/api/orders/checkout', {
        method: 'POST',
        token: buyerToken,
        body: {
          eventId: freeEventId,
          provider: 'mpesa',
          mobileNumber: '',
          items: [{ ticketTypeId: freeTtId, holderNames: ['Attendee One'] }],
        },
      });
      assert.equal(freeCheckout.status, 201);
      const orderObj = freeCheckout.data.order as Record<string, unknown>;
      const issuedTickets = freeCheckout.data.tickets as Array<Record<string, unknown>>;
      assert.equal(orderObj.status, 'paid');
      assert.equal(orderObj.total, 0);
      assert.equal(issuedTickets.length, 1);
      assert.equal(issuedTickets[0].status, 'valid');
    } finally {
      await srv.close();
    }
  });

  it('10. enforces admin RBAC, user-data isolation, suspension revocation, and audit logging', async () => {
    initDatabase(makeTempDbPath());
    createServerAdmin({
      email: 'admin@eventify.ls',
      password: 'SuperAdminPassword123!',
    });

    const nowIso = new Date().toISOString();
    const hostAId = generateId('usr');
    const hostBId = generateId('usr');
    db.prepare(
      `INSERT INTO profiles (id, full_name, email, password_hash, mobile_number, role, host_status, created_at)
       VALUES (?, 'Host A', 'hosta@eventify.ls', ?, '26658111111', 'host', 'approved', ?)`
    ).run(hostAId, hashPassword('HostAPass123!'), nowIso);
    db.prepare(
      `INSERT INTO profiles (id, full_name, email, password_hash, mobile_number, role, host_status, created_at)
       VALUES (?, 'Host B', 'hostb@eventify.ls', ?, '26658222222', 'host', 'approved', ?)`
    ).run(hostBId, hashPassword('HostBPass123!'), nowIso);

    const eventAId = generateId('evt');
    const ttAId = generateId('tt');
    const startsAt = new Date(Date.now() + 86400_000).toISOString();
    const endsAt = new Date(Date.now() + 2 * 86400_000).toISOString();
    db.prepare(
      `INSERT INTO events (id, event_code, host_id, title, description, category, venue_name, town, poster_url, starts_at, ends_at, status, listing_fee_waived, created_at)
       VALUES (?, 'HOSTA1', ?, 'Host A Free Event', 'Desc', 'Music', 'Venue', 'Maseru', '/p.jpg', ?, ?, 'live', 1, ?)`
    ).run(eventAId, hostAId, startsAt, endsAt, nowIso);
    db.prepare(
      `INSERT INTO ticket_types (id, event_id, name, price_lsl, quantity_total, sales_end_at)
       VALUES (?, ?, 'Free RSVP', 0, 50, ?)`
    ).run(ttAId, eventAId, endsAt);

    const srv = await startTestServer();
    try {
      const adminLogin = await apiJson(srv.baseUrl, '/api/auth/admin-login', {
        method: 'POST',
        body: { email: 'admin@eventify.ls', password: 'SuperAdminPassword123!' },
      });
      const adminToken = String(adminLogin.data.token);

      const hostALogin = await apiJson(srv.baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { email: 'hosta@eventify.ls', password: 'HostAPass123!' },
      });
      const hostAToken = String(hostALogin.data.token);

      const hostBLogin = await apiJson(srv.baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { email: 'hostb@eventify.ls', password: 'HostBPass123!' },
      });
      const hostBToken = String(hostBLogin.data.token);

      const attAReg = await apiJson(srv.baseUrl, '/api/auth/register', {
        method: 'POST',
        body: {
          fullName: 'Attendee A',
          email: 'atta@eventify.ls',
          password: 'Password123!',
          consentAccepted: true,
        },
      });
      const attAToken = String(attAReg.data.token);
      const attAId = String((attAReg.data.user as { id: string }).id);

      const attBReg = await apiJson(srv.baseUrl, '/api/auth/register', {
        method: 'POST',
        body: {
          fullName: 'Attendee B',
          email: 'attb@eventify.ls',
          password: 'Password123!',
          consentAccepted: true,
        },
      });
      const attBToken = String(attBReg.data.token);

      // Admin endpoint RBAC
      assert.equal((await apiJson(srv.baseUrl, '/api/admin/overview')).status, 401);
      assert.equal((await apiJson(srv.baseUrl, '/api/admin/overview', { token: attAToken })).status, 403);
      assert.equal((await apiJson(srv.baseUrl, '/api/admin/overview', { token: hostAToken })).status, 403);

      // Attendee A claims a free ticket
      const checkoutA = await apiJson(srv.baseUrl, '/api/orders/checkout', {
        method: 'POST',
        token: attAToken,
        body: {
          eventId: eventAId,
          provider: 'mpesa',
          items: [{ ticketTypeId: ttAId, holderNames: ['Attendee A'] }],
        },
      });
      assert.equal(checkoutA.status, 201);
      const orderAId = String((checkoutA.data.order as { id: string }).id);
      const ticketARef = String((checkoutA.data.tickets as Array<{ reference_code: string }>)[0].reference_code);

      // Cross-user isolation: Attendee B cannot read Attendee A's order or tickets
      const crossOrder = await apiJson(srv.baseUrl, `/api/orders/${orderAId}/status`, { token: attBToken });
      assert.equal(crossOrder.status, 404);

      const attBMineTickets = await apiJson(srv.baseUrl, '/api/tickets/mine', { token: attBToken });
      assert.equal((attBMineTickets.data.tickets as unknown[]).length, 0);
      const attBMineOrders = await apiJson(srv.baseUrl, '/api/orders/mine', { token: attBToken });
      assert.equal((attBMineOrders.data.orders as unknown[]).length, 0);

      // Cross-host isolation: Host B cannot inspect Host A's dashboard, CSV, or ticket
      assert.equal((await apiJson(srv.baseUrl, `/api/host/events/${eventAId}/dashboard`, { token: hostBToken })).status, 404);
      assert.equal((await apiJson(srv.baseUrl, `/api/host/events/${eventAId}/attendees.csv`, { token: hostBToken })).status, 404);
      const hostBInspect = await apiJson(srv.baseUrl, '/api/host/qr-inspect', {
        method: 'POST',
        token: hostBToken,
        body: { qrInput: ticketARef },
      });
      assert.equal(hostBInspect.status, 200);
      assert.equal(hostBInspect.data.found, false);

      // Admin action + audit log + suspension revokes token
      const suspendRes = await apiJson(srv.baseUrl, `/api/admin/users/${attAId}/suspend`, {
        method: 'POST',
        token: adminToken,
        body: { suspended: true },
      });
      assert.equal(suspendRes.status, 200);

      const suspendedTickets = await apiJson(srv.baseUrl, '/api/tickets/mine', { token: attAToken });
      assert.equal(suspendedTickets.status, 401);

      const overviewRes = await apiJson(srv.baseUrl, '/api/admin/overview', { token: adminToken });
      assert.equal(overviewRes.status, 200);
      const auditLogs = overviewRes.data.auditLogs as Array<{ action: string }>;
      assert.ok(auditLogs.some((l) => l.action === 'admin_login_success'));
      assert.ok(auditLogs.some((l) => l.action === 'user_suspended'));
    } finally {
      await srv.close();
    }
  });

  it('11. restores cookie-backed attendee sessions across page refreshes and server restarts without Bearer headers', async () => {
    const dbPath = makeTempDbPath();
    initDatabase(dbPath);
    let srv = await startTestServer();
    let cookieHeader = '';
    let csrfToken = '';

    try {
      const regRes = await apiJson(srv.baseUrl, '/api/auth/register', {
        method: 'POST',
        body: {
          fullName: 'Thabo Refresh',
          email: 'thabo.refresh@eventify.ls',
          password: 'Password123!',
          consentAccepted: true,
        },
      });
      assert.equal(regRes.status, 201);
      const regCookie = extractCookiePair(regRes.headers, 'vibesridge_session');
      extractCookiePair(regRes.headers, 'vibesridge_csrf');
      assert.match(regCookie.raw, /HttpOnly/i);
      assert.match(regCookie.raw, /SameSite=Lax/i);
      assert.doesNotMatch(regCookie.raw, /Secure/i);
      cookieHeader = mergeCookies(regRes.headers);
      csrfToken = String(regRes.data.csrfToken || '');
      assert.ok(csrfToken.length > 20);

      // Simulate 5 consecutive browser page refreshes calling /api/auth/me with cookie only
      for (let i = 0; i < 5; i++) {
        const meRes = await apiJson(srv.baseUrl, '/api/auth/me', { cookie: cookieHeader });
        assert.equal(meRes.status, 200);
        assert.equal((meRes.data.user as { email: string }).email, 'thabo.refresh@eventify.ls');
        assert.equal(meRes.headers.get('cache-control'), 'no-store');
        csrfToken = String(meRes.data.csrfToken || csrfToken);
      }

      // Protected endpoints also authenticate solely via HttpOnly cookie
      const ticketsRes = await apiJson(srv.baseUrl, '/api/tickets/mine', { cookie: cookieHeader });
      assert.equal(ticketsRes.status, 200);
    } finally {
      await srv.close();
    }

    // Restart database and HTTP server and verify session persists
    closeDatabase();
    initDatabase(dbPath);
    srv = await startTestServer();
    try {
      const meAfterRestart = await apiJson(srv.baseUrl, '/api/auth/me', { cookie: cookieHeader });
      assert.equal(meAfterRestart.status, 200);
      assert.equal((meAfterRestart.data.user as { email: string }).email, 'thabo.refresh@eventify.ls');
      csrfToken = String(meAfterRestart.data.csrfToken || csrfToken);

      // Logout revokes server session and clears cookie (authenticated via cookie + Origin + CSRF)
      const logoutRes = await apiJson(srv.baseUrl, '/api/auth/logout', {
        method: 'POST',
        cookie: cookieHeader,
        origin: srv.baseUrl,
        csrfToken,
      });
      assert.equal(logoutRes.status, 200);
      const clearedCookie = extractCookiePair(logoutRes.headers, 'vibesridge_session');
      assert.match(clearedCookie.raw, /vibesridge_session=;/);
      assert.match(clearedCookie.raw, /Max-Age=0/);

      const meAfterLogout = await apiJson(srv.baseUrl, '/api/auth/me', { cookie: cookieHeader });
      assert.equal(meAfterLogout.status, 200);
      assert.equal(meAfterLogout.data.user, null);
      assert.match(extractCookiePair(meAfterLogout.headers, 'vibesridge_session').raw, /Max-Age=0/);

      const ticketsAfterLogout = await apiJson(srv.baseUrl, '/api/tickets/mine', { cookie: cookieHeader });
      assert.equal(ticketsAfterLogout.status, 401);
    } finally {
      await srv.close();
    }
  });

  it('12. sets Secure SameSite=None Partitioned cookies behind configured embedded HTTPS proxy and rejects expired or revoked cookie sessions', async () => {
    process.env.TRUST_PROXY = '2';
    process.env.APP_URL = 'https://ais-dev-preview.run.app';
    process.env.ALLOW_EMBEDDED_COOKIES = 'true';
    initDatabase(makeTempDbPath());
    const srv = await startTestServer();
    try {
      const csrfBoot = await apiJson(srv.baseUrl, '/api/auth/csrf', {
        headers: {
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'ais-dev-preview.run.app',
        },
      });
      assert.equal(csrfBoot.status, 200);
      const bootCookies = mergeCookies(csrfBoot.headers);
      const bootCsrfToken = String(csrfBoot.data.csrfToken);

      const regRes = await apiJson(srv.baseUrl, '/api/auth/register', {
        method: 'POST',
        cookie: bootCookies,
        csrfToken: bootCsrfToken,
        headers: {
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'ais-dev-preview.run.app',
          Origin: 'https://ais-dev-preview.run.app',
        },
        body: {
          fullName: 'Https Cookie User',
          email: 'https.cookie@eventify.ls',
          password: 'Password123!',
          consentAccepted: true,
        },
      });
      assert.equal(regRes.status, 201);
      const httpsCookie = extractCookiePair(regRes.headers, 'vibesridge_session');
      assert.match(httpsCookie.raw, /HttpOnly/i);
      assert.match(httpsCookie.raw, /SameSite=None/i);
      assert.match(httpsCookie.raw, /Secure/i);
      assert.match(httpsCookie.raw, /Partitioned/i);

      // Invalid/forged session cookie is rejected and cleared
      const forgedMe = await apiJson(srv.baseUrl, '/api/auth/me', {
        cookie: 'vibesridge_session=forged-token-value',
      });
      assert.equal(forgedMe.status, 200);
      assert.equal(forgedMe.data.user, null);
      assert.match(extractCookiePair(forgedMe.headers, 'vibesridge_session').raw, /Max-Age=0/);

      // Expire the valid session in SQLite and verify rejection
      const rawToken = decodeURIComponent(httpsCookie.pair.slice('vibesridge_session='.length));
      db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(
        new Date(Date.now() - 60_000).toISOString(),
        sha256(rawToken)
      );
      const expiredMe = await apiJson(srv.baseUrl, '/api/auth/me', { cookie: httpsCookie.pair });
      assert.equal(expiredMe.status, 200);
      assert.equal(expiredMe.data.user, null);
      assert.equal((await apiJson(srv.baseUrl, '/api/tickets/mine', { cookie: httpsCookie.pair })).status, 401);
    } finally {
      await srv.close();
    }
  });

  it('13. returns JSON 404 for unknown /api routes even when SPA fallback is mounted after registerRoutes', async () => {
    initDatabase(makeTempDbPath());
    const app = createApp();
    // Simulate dev/prod SPA fallback mounted after createApp()/registerRoutes()
    app.use((_req, res) => {
      res.status(200).type('html').send('<!doctype html><html><body>SPA</body></html>');
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind port');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const missingStatus = await apiJson(baseUrl, '/api/auth/admin-status');
      assert.equal(missingStatus.status, 404);
      assert.match(missingStatus.headers.get('content-type') || '', /application\/json/);
      assert.equal(missingStatus.data.error, 'API endpoint not found.');

      const missingClaim = await apiJson(baseUrl, '/api/auth/claim-admin', { method: 'POST', body: {} });
      assert.equal(missingClaim.status, 404);
      assert.match(missingClaim.headers.get('content-type') || '', /application\/json/);

      const spaRoute = await apiJson(baseUrl, '/non-api-spa-route');
      assert.equal(spaRoute.status, 200);
      assert.match(spaRoute.text, /SPA/);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('14. verifies frontend source contains session hydration, cookie credentials, CSRF headers, and zero Claim Admin or token storage', () => {
    const srcRoot = path.resolve(process.cwd(), 'src');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (/\.(ts|tsx)$/.test(entry.name)) {
          files.push(full);
        }
      }
    };
    walk(srcRoot);

    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(content, /claim.?admin/i, `Unexpected Claim Admin reference in ${file}`);
      assert.doesNotMatch(content, /admin-status/i, `Unexpected admin-status reference in ${file}`);
      assert.doesNotMatch(
        content,
        /(localStorage|sessionStorage)\.setItem\([^)]*(token|password|secret)/i,
        `Sensitive auth credential stored in Web Storage in ${file}`
      );
    }

    const apiTs = fs.readFileSync(path.join(srcRoot, 'lib/api.ts'), 'utf8');
    assert.match(apiTs, /credentials:\s*'include'/);
    assert.match(apiTs, /X-CSRF-Token/);
    assert.match(apiTs, /\/api\/auth\/csrf/);

    const appTsx = fs.readFileSync(path.join(srcRoot, 'App.tsx'), 'utf8');
    assert.match(appTsx, /\/api\/auth\/me/);
    assert.match(appTsx, /authHydrating/);

    const authSheetTsx = fs.readFileSync(path.join(srcRoot, 'components/AuthSheet.tsx'), 'utf8');
    assert.match(authSheetTsx, /Administrator Sign-In/);
    assert.doesNotMatch(authSheetTsx, /npm run create-admin/);
  });

  it('15. enforces centralized CSRF, Origin, Fetch-Metadata, and JSON Content-Type protection on cookie-authenticated mutations', async () => {
    process.env.APP_URL = 'https://eventify.example.ls';
    initDatabase(makeTempDbPath());
    createServerAdmin({
      email: 'admin@eventify.ls',
      password: 'AdminCsrfPassword123!',
    });

    const srv = await startTestServer();
    try {
      // Establish attendee browser cookie + CSRF session
      const regRes = await apiJson(srv.baseUrl, '/api/auth/register', {
        method: 'POST',
        body: {
          fullName: 'Csrf Victim',
          email: 'victim@eventify.ls',
          password: 'Password123!',
          consentAccepted: true,
        },
      });
      assert.equal(regRes.status, 201);
      const userCookies = mergeCookies(regRes.headers);
      const userCsrf = String(regRes.data.csrfToken);
      const userId = String((regRes.data.user as { id: string }).id);

      // Fetch an anon CSRF token to confirm anon tokens cannot be reused after login
      const anonBoot = await apiJson(srv.baseUrl, '/api/auth/csrf');
      const anonToken = String(anonBoot.data.csrfToken);

      // 1. Cross-origin Origin header rejected (403)
      const crossOrigin = await apiJson(srv.baseUrl, '/api/profile', {
        method: 'PATCH',
        cookie: userCookies,
        csrfToken: userCsrf,
        origin: 'https://evil.attacker',
        body: { fullName: 'Hacked Name' },
      });
      assert.equal(crossOrigin.status, 403);

      // 2. Fetch-Metadata Sec-Fetch-Site: cross-site rejected (403)
      const fetchMeta = await apiJson(srv.baseUrl, '/api/profile', {
        method: 'PATCH',
        cookie: userCookies,
        csrfToken: userCsrf,
        origin: 'https://eventify.example.ls',
        headers: { 'Sec-Fetch-Site': 'cross-site' },
        body: { fullName: 'Hacked Name' },
      });
      assert.equal(fetchMeta.status, 403);

      // 3. Missing Origin & Referer on cookie-authenticated mutation rejected (403)
      const missingOrigin = await apiJson(srv.baseUrl, '/api/profile/delete-request', {
        method: 'POST',
        cookie: userCookies,
        csrfToken: userCsrf,
      });
      assert.equal(missingOrigin.status, 403);

      // 4. Missing X-CSRF-Token rejected (403)
      const missingCsrf = await apiJson(srv.baseUrl, '/api/profile/delete-request', {
        method: 'POST',
        cookie: userCookies,
        origin: 'https://eventify.example.ls',
      });
      assert.equal(missingCsrf.status, 403);

      // 5. Tampered / anon-bound X-CSRF-Token rejected (403)
      const tamperedCsrf = await apiJson(srv.baseUrl, '/api/profile/delete-request', {
        method: 'POST',
        cookie: userCookies,
        origin: 'https://eventify.example.ls',
        csrfToken: `${userCsrf}x`,
      });
      assert.equal(tamperedCsrf.status, 403);

      const anonReuse = await apiJson(srv.baseUrl, '/api/profile/delete-request', {
        method: 'POST',
        cookie: userCookies,
        origin: 'https://eventify.example.ls',
        csrfToken: anonToken,
      });
      assert.equal(anonReuse.status, 403);

      // 6. Non-JSON Content-Type rejected (415)
      const textPlain = await apiJson(srv.baseUrl, '/api/profile', {
        method: 'PATCH',
        cookie: userCookies,
        origin: 'https://eventify.example.ls',
        csrfToken: userCsrf,
        contentType: 'text/plain',
        rawBody: JSON.stringify({ fullName: 'Text Plain Hack' }),
      });
      assert.equal(textPlain.status, 415);

      const formEncoded = await apiJson(srv.baseUrl, '/api/profile/delete-request', {
        method: 'POST',
        cookie: userCookies,
        origin: 'https://eventify.example.ls',
        csrfToken: userCsrf,
        contentType: 'application/x-www-form-urlencoded',
        rawBody: 'confirm=true',
      });
      assert.equal(formEncoded.status, 415);

      // Verify none of the blocked mutations altered the profile
      const profileRow = db.prepare('SELECT full_name, is_suspended FROM profiles WHERE id = ?').get(userId) as {
        full_name: string;
        is_suspended: number;
      };
      assert.equal(profileRow.full_name, 'Csrf Victim');
      assert.equal(profileRow.is_suspended, 0);

      // 7. Legitimate cookie-authenticated mutation with trusted Origin + CSRF token succeeds
      const validPatch = await apiJson(srv.baseUrl, '/api/profile', {
        method: 'PATCH',
        cookie: userCookies,
        origin: 'https://eventify.example.ls',
        csrfToken: userCsrf,
        body: { fullName: 'Legit Updated' },
      });
      assert.equal(validPatch.status, 200);
      assert.equal((validPatch.data.user as { full_name: string }).full_name, 'Legit Updated');

      // 8. Admin cookie-authenticated mutations also require valid CSRF token
      const adminBoot = await apiJson(srv.baseUrl, '/api/auth/csrf');
      const adminLogin = await apiJson(srv.baseUrl, '/api/auth/admin-login', {
        method: 'POST',
        cookie: mergeCookies(adminBoot.headers),
        origin: 'https://eventify.example.ls',
        csrfToken: String(adminBoot.data.csrfToken),
        body: { email: 'admin@eventify.ls', password: 'AdminCsrfPassword123!' },
      });
      assert.equal(adminLogin.status, 200);
      const adminCookies = mergeCookies(adminBoot.headers, adminLogin.headers);
      const adminCsrf = String(adminLogin.data.csrfToken);

      const adminBadCsrf = await apiJson(srv.baseUrl, '/api/admin/settings', {
        method: 'PATCH',
        cookie: adminCookies,
        origin: 'https://eventify.example.ls',
        body: { service_fee_percent: 12 },
      });
      assert.equal(adminBadCsrf.status, 403);

      const adminGoodCsrf = await apiJson(srv.baseUrl, '/api/admin/settings', {
        method: 'PATCH',
        cookie: adminCookies,
        origin: 'https://eventify.example.ls',
        csrfToken: adminCsrf,
        body: { service_fee_percent: 12 },
      });
      assert.equal(adminGoodCsrf.status, 200);

      // 9. Pure stateless Authorization: Bearer API call without cookies/Origin succeeds, and webhook callback stays 503
      const adminToken = String(adminLogin.data.token);
      const bearerPatch = await apiJson(srv.baseUrl, '/api/admin/settings', {
        method: 'PATCH',
        token: adminToken,
        body: { service_fee_percent: 10 },
      });
      assert.equal(bearerPatch.status, 200);

      const disabledCb = await apiJson(srv.baseUrl, '/api/payments/callback/mpesa', {
        method: 'POST',
        body: { providerReference: 'X', status: 'paid' },
      });
      assert.equal(disabledCb.status, 503);

      // 10. Account deletion succeeds with valid CSRF and revokes session + clears cookies
      const validDelete = await apiJson(srv.baseUrl, '/api/profile/delete-request', {
        method: 'POST',
        cookie: userCookies,
        origin: 'https://eventify.example.ls',
        csrfToken: userCsrf,
      });
      assert.equal(validDelete.status, 200);
      const meAfterDelete = await apiJson(srv.baseUrl, '/api/auth/me', { cookie: userCookies });
      assert.equal(meAfterDelete.data.user, null);
    } finally {
      await srv.close();
    }
  });

  it('16. validates trusted proxy peer verification and rejects forged X-Forwarded-For chains', async () => {
    process.env.TRUST_PROXY = '2';
    initDatabase(makeTempDbPath());
    const srv = await startTestServer();
    try {
      // Hop 0 (127.0.0.1) is a trusted proxy peer; leftmost forged X-Forwarded-For entry must NOT control req.ip
      // With TRUST_PROXY=2 from loopback (127.0.0.1 -> trust hop 0 and hop 1),
      // X-Forwarded-For: "198.51.100.99, 203.0.113.5, 172.16.0.10" resolves client IP to "203.0.113.5".
      const userEmail = 'proxytest@eventify.ls';
      db.prepare(
        `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, created_at)
         VALUES (?, 'Proxy User', ?, ?, 'attendee', 'none', ?)`
      ).run(generateId('usr'), userEmail, hashPassword('ProxyPass123!'), new Date().toISOString());

      // Exhaust 8 attempts spoofing different leftmost client IPs while real client IP 203.0.113.5 stays fixed
      for (let i = 0; i < 8; i++) {
        const fail = await apiJson(srv.baseUrl, '/api/auth/login', {
          method: 'POST',
          headers: { 'X-Forwarded-For': `198.51.100.${i + 1}, 203.0.113.5, 172.16.0.10` },
          body: { email: userEmail, password: 'wrong-password' },
        });
        assert.equal(fail.status, 401);
      }

      // Attempt 9 with a NEW spoofed leftmost IP still hits 429 because req.ip is pinned to 203.0.113.5 (hop 1)
      const blocked = await apiJson(srv.baseUrl, '/api/auth/login', {
        method: 'POST',
        headers: { 'X-Forwarded-For': '198.51.100.250, 203.0.113.5, 172.16.0.10' },
        body: { email: userEmail, password: 'ProxyPass123!' },
      });
      assert.equal(blocked.status, 429);

      // Also verify direct non-trusted external peer is rejected at hop 0 by getTrustProxySetting()
      const { getTrustProxySetting } = await import('../server/config.ts');
      const trustFn = getTrustProxySetting();
      assert.equal(typeof trustFn, 'function');
      if (typeof trustFn === 'function') {
        assert.equal(trustFn('127.0.0.1', 0), true);
        assert.equal(trustFn('172.16.0.10', 0), true);
        assert.equal(trustFn('203.0.113.5', 0), false);
      }
    } finally {
      await srv.close();
    }
  });

  it('17. isolates shared NAT users while blocking distributed login and gate PIN brute force with temporary Retry-After', async () => {
    process.env.TRUST_PROXY = '1';
    initDatabase(makeTempDbPath());

    const nowIso = new Date().toISOString();
    const hostId = generateId('usr');
    db.prepare(
      `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, created_at)
       VALUES (?, 'Host', 'gatehost@eventify.ls', ?, 'host', 'approved', ?)`
    ).run(hostId, hashPassword('HostPass123!'), nowIso);

    const { hashGatePin } = await import('../server/crypto.ts');
    const gateEventId = generateId('evt');
    db.prepare(
      `INSERT INTO events (id, event_code, host_id, title, description, category, venue_name, town, poster_url, starts_at, ends_at, status, gate_pin_hash, created_at)
       VALUES (?, 'GATE01', ?, 'Gate Event', 'Desc', 'Music', 'Venue', 'Maseru', '/p.jpg', ?, ?, 'live', ?, ?)`
    ).run(
      gateEventId,
      hostId,
      new Date(Date.now() + 86400_000).toISOString(),
      new Date(Date.now() + 2 * 86400_000).toISOString(),
      hashGatePin('123456', gateEventId),
      nowIso
    );

    for (const [id, email, pass] of [
      ['usr_a', 'nata@eventify.ls', 'NatPassA123!'],
      ['usr_b', 'natb@eventify.ls', 'NatPassB123!'],
      ['usr_c', 'distc@eventify.ls', 'DistPassC123!'],
    ]) {
      db.prepare(
        `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, created_at)
         VALUES (?, ?, ?, ?, 'attendee', 'none', ?)`
      ).run(id, id, email, hashPassword(pass), nowIso);
    }

    const srv = await startTestServer();
    try {
      // 1. User A fails 8 times from shared NAT IP 203.0.113.10 -> locked out temporarily
      for (let i = 0; i < 8; i++) {
        const fail = await apiJson(srv.baseUrl, '/api/auth/login', {
          method: 'POST',
          headers: { 'X-Forwarded-For': '203.0.113.10' },
          body: { email: 'nata@eventify.ls', password: 'wrong' },
        });
        assert.equal(fail.status, 401);
      }
      const userABlocked = await apiJson(srv.baseUrl, '/api/auth/login', {
        method: 'POST',
        headers: { 'X-Forwarded-For': '203.0.113.10' },
        body: { email: 'nata@eventify.ls', password: 'NatPassA123!' },
      });
      assert.equal(userABlocked.status, 429);
      assert.ok(Number(userABlocked.headers.get('retry-after')) > 0);

      // User B sharing the exact same NAT IP 203.0.113.10 STILL signs in normally
      const userBSuccess = await apiJson(srv.baseUrl, '/api/auth/login', {
        method: 'POST',
        headers: { 'X-Forwarded-For': '203.0.113.10' },
        body: { email: 'natb@eventify.ls', password: 'NatPassB123!' },
      });
      assert.equal(userBSuccess.status, 200);

      // 2. Distributed login brute-force across 16 distinct IPs against User C -> 429 on 17th IP
      for (let i = 0; i < 16; i++) {
        const fail = await apiJson(srv.baseUrl, '/api/auth/login', {
          method: 'POST',
          headers: { 'X-Forwarded-For': `198.51.101.${i + 1}` },
          body: { email: 'distc@eventify.ls', password: 'wrong' },
        });
        assert.equal(fail.status, 401);
      }
      const distBlocked = await apiJson(srv.baseUrl, '/api/auth/login', {
        method: 'POST',
        headers: { 'X-Forwarded-For': '198.51.101.200' },
        body: { email: 'distc@eventify.ls', password: 'DistPassC123!' },
      });
      assert.equal(distBlocked.status, 429);
      assert.ok(Number(distBlocked.headers.get('retry-after')) > 0);

      // 3. Distributed Gate PIN brute-force across 15 distinct IPs -> 429 on 16th IP
      for (let i = 0; i < 15; i++) {
        const pinFail = await apiJson(srv.baseUrl, '/api/gate/GATE01/verify-pin', {
          method: 'POST',
          headers: { 'X-Forwarded-For': `198.51.102.${i + 1}` },
          body: { pin: '000000' },
        });
        assert.equal(pinFail.status, 401);
      }
      const pinDistBlocked = await apiJson(srv.baseUrl, '/api/gate/GATE01/verify-pin', {
        method: 'POST',
        headers: { 'X-Forwarded-For': '198.51.102.200' },
        body: { pin: '123456' },
      });
      assert.equal(pinDistBlocked.status, 429);
      assert.ok(Number(pinDistBlocked.headers.get('retry-after')) > 0);
    } finally {
      await srv.close();
    }
  });

  it('18. separates embedded preview cookies from standalone production cookies and never trusts Origin/Referer as HTTPS', async () => {
    // 1. Plain HTTP loopback with spoofed HTTPS Origin/Referer must NOT emit Secure or SameSite=None
    initDatabase(makeTempDbPath());
    let srv = await startTestServer();
    try {
      const spoofedCsrf = await apiJson(srv.baseUrl, '/api/auth/csrf', {
        headers: {
          Origin: 'https://evil.example',
          Referer: 'https://evil.example/page',
        },
      });
      assert.equal(spoofedCsrf.status, 200);
      const csrfCookie = extractCookiePair(spoofedCsrf.headers, 'vibesridge_csrf');
      assert.match(csrfCookie.raw, /HttpOnly/i);
      assert.match(csrfCookie.raw, /SameSite=Lax/i);
      assert.doesNotMatch(csrfCookie.raw, /Secure/i);
      assert.doesNotMatch(csrfCookie.raw, /SameSite=None/i);
    } finally {
      await srv.close();
    }

    // 2. Standalone production behind HTTPS proxy sets SameSite=Lax; Secure; HttpOnly (NOT SameSite=None)
    resetEnv();
    process.env.NODE_ENV = 'production';
    process.env.SESSION_SECRET = 'p'.repeat(40);
    process.env.TRUST_PROXY = '1';
    process.env.APP_URL = 'https://eventify.co.ls';
    closeDatabase();
    initDatabase(makeTempDbPath());
    srv = await startTestServer();
    try {
      const prodBoot = await apiJson(srv.baseUrl, '/api/auth/csrf', {
        headers: {
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'eventify.co.ls',
        },
      });
      assert.equal(prodBoot.status, 200);
      const prodBootCsrfCookie = extractCookiePair(prodBoot.headers, 'vibesridge_csrf');
      assert.match(prodBootCsrfCookie.raw, /SameSite=Lax/i);
      assert.match(prodBootCsrfCookie.raw, /Secure/i);
      assert.doesNotMatch(prodBootCsrfCookie.raw, /SameSite=None/i);

      const prodReg = await apiJson(srv.baseUrl, '/api/auth/register', {
        method: 'POST',
        cookie: mergeCookies(prodBoot.headers),
        csrfToken: String(prodBoot.data.csrfToken),
        origin: 'https://eventify.co.ls',
        headers: {
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'eventify.co.ls',
        },
        body: {
          fullName: 'Prod User',
          email: 'prod@eventify.ls',
          password: 'Password123!',
          consentAccepted: true,
        },
      });
      assert.equal(prodReg.status, 201);
      const prodSessionCookie = extractCookiePair(prodReg.headers, 'vibesridge_session');
      assert.match(prodSessionCookie.raw, /HttpOnly/i);
      assert.match(prodSessionCookie.raw, /SameSite=Lax/i);
      assert.match(prodSessionCookie.raw, /Secure/i);
      assert.doesNotMatch(prodSessionCookie.raw, /SameSite=None/i);
    } finally {
      await srv.close();
    }

    // 3. Embedded preview with CSP frame-ancestors + trusted HTTPS X-Forwarded-Host emits SameSite=None; Secure; Partitioned
    resetEnv();
    process.env.NODE_ENV = 'development';
    process.env.CSP_HEADER_VALUE = "frame-ancestors 'self' https://*.google.com;";
    process.env.APP_URL = 'https://ais-dev-preview.run.app';
    process.env.TRUST_PROXY = 'false';
    closeDatabase();
    initDatabase(makeTempDbPath());
    srv = await startTestServer();
    try {
      const devBoot = await apiJson(srv.baseUrl, '/api/auth/csrf', {
        headers: { 'X-Forwarded-Host': 'ais-dev-preview.run.app' },
      });
      assert.equal(devBoot.status, 200);
      const devCookie = extractCookiePair(devBoot.headers, 'vibesridge_csrf');
      assert.match(devCookie.raw, /HttpOnly/i);
      assert.match(devCookie.raw, /SameSite=None/i);
      assert.match(devCookie.raw, /Secure/i);
      assert.match(devCookie.raw, /Partitioned/i);
    } finally {
      await srv.close();
    }
  });

  it('19. server CLI create-admin provisions via --password-stdin and env secrets without exposing passwords in logs', async () => {
    const { spawnSync } = await import('node:child_process');
    const dbPath = makeTempDbPath();

    // Missing password in non-TTY fails closed with usage guidance
    const missingPass = spawnSync(
      process.execPath,
      ['server/create-admin.ts', '--email', 'cliadmin@eventify.ls'],
      {
        env: { ...process.env, EVENTIFY_DB_PATH: dbPath, ADMIN_EMAIL: '', ADMIN_PASSWORD: '' },
        encoding: 'utf8',
      }
    );
    assert.notEqual(missingPass.status, 0);
    assert.match(missingPass.stderr, /--password-stdin/);

    // Provision via --password-stdin (never on argv)
    const secretPass = 'StdinAdminSecret987!';
    const stdinProvision = spawnSync(
      process.execPath,
      ['server/create-admin.ts', '--email', 'cliadmin@eventify.ls', '--name', 'CLI Admin', '--password-stdin'],
      {
        env: { ...process.env, EVENTIFY_DB_PATH: dbPath, ADMIN_EMAIL: '', ADMIN_PASSWORD: '' },
        input: `${secretPass}\n`,
        encoding: 'utf8',
      }
    );
    assert.equal(stdinProvision.status, 0, stdinProvision.stderr);
    assert.match(stdinProvision.stdout, /Created admin account cliadmin@eventify\.ls/);
    assert.ok(!stdinProvision.stdout.includes(secretPass));
    assert.ok(!stdinProvision.stderr.includes(secretPass));

    // Rotate via ADMIN_EMAIL / ADMIN_PASSWORD env injection
    const rotatedPass = 'EnvRotatedAdminSecret654!';
    const envRotate = spawnSync(process.execPath, ['server/create-admin.ts'], {
      env: {
        ...process.env,
        EVENTIFY_DB_PATH: dbPath,
        ADMIN_EMAIL: 'cliadmin@eventify.ls',
        ADMIN_PASSWORD: rotatedPass,
      },
      encoding: 'utf8',
    });
    assert.equal(envRotate.status, 0, envRotate.stderr);
    assert.match(envRotate.stdout, /Updated admin account cliadmin@eventify\.ls/);
    assert.ok(!envRotate.stdout.includes(rotatedPass));
  });

  it('20. verifies admin cookie persistence, logout, anti-privilege-escalation, full admin RBAC matrix, audit log, and distributed rate limit', async () => {
    const dbPath = makeTempDbPath();
    process.env.TRUST_PROXY = '1';
    initDatabase(dbPath);
    createServerAdmin({
      email: 'owner.admin@eventify.ls',
      password: 'OwnerAdminPassword123!',
      fullName: 'Owner Admin',
    });

    const hostId = generateId('usr');
    db.prepare(
      `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, created_at)
       VALUES (?, 'Approved Host', 'approvedhost@eventify.ls', ?, 'host', 'approved', ?)`
    ).run(hostId, hashPassword('HostPass123!'), new Date().toISOString());

    let srv = await startTestServer();
    let adminCookieHeader = '';
    let adminCsrf = '';

    try {
      // 1. Register attendee attempting mass-assignment privilege escalation -> ignored
      const attReg = await apiJson(srv.baseUrl, '/api/auth/register', {
        method: 'POST',
        body: {
          fullName: 'Regular Attendee',
          email: 'regular@eventify.ls',
          password: 'Password123!',
          consentAccepted: true,
          role: 'admin',
          host_status: 'approved',
        },
      });
      assert.equal(attReg.status, 201);
      const attUser = attReg.data.user as { id: string; role: string; host_status: string };
      assert.equal(attUser.role, 'attendee');
      assert.equal(attUser.host_status, 'none');
      const attToken = String(attReg.data.token);

      // Attendee attempting PATCH /api/profile role/host_status elevation -> ignored
      const patchEscalate = await apiJson(srv.baseUrl, '/api/profile', {
        method: 'PATCH',
        token: attToken,
        body: { fullName: 'Regular Attendee', role: 'admin', host_status: 'approved' },
      });
      assert.equal(patchEscalate.status, 200);
      assert.equal((patchEscalate.data.user as { role: string }).role, 'attendee');
      assert.equal((patchEscalate.data.user as { host_status: string }).host_status, 'none');

      const hostLogin = await apiJson(srv.baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { email: 'approvedhost@eventify.ls', password: 'HostPass123!' },
      });
      const hostToken = String(hostLogin.data.token);

      // 2. Full /api/admin/* RBAC matrix: unauthenticated -> 401, attendee & host -> 403
      const adminRoutes: Array<{ method: string; path: string; body?: unknown }> = [
        { method: 'GET', path: '/api/admin/overview' },
        { method: 'GET', path: `/api/admin/verifications/${attUser.id}/document` },
        { method: 'POST', path: `/api/admin/verifications/${attUser.id}/decision`, body: { decision: 'approved' } },
        { method: 'POST', path: '/api/admin/events/evt_none/decision', body: { decision: 'live' } },
        { method: 'PATCH', path: '/api/admin/events/evt_none/flags', body: { listingFeeWaived: true } },
        { method: 'POST', path: '/api/admin/payments/ord_none/confirm', body: {} },
        { method: 'POST', path: '/api/admin/payments/ord_none/refund', body: {} },
        { method: 'POST', path: '/api/admin/payouts/pay_none/pay', body: {} },
        { method: 'POST', path: '/api/admin/comments/cmt_none/hide', body: {} },
        { method: 'POST', path: '/api/admin/reports/rep_none/resolve', body: {} },
        { method: 'POST', path: `/api/admin/users/${attUser.id}/suspend`, body: { suspended: true } },
        { method: 'PATCH', path: '/api/admin/settings', body: { service_fee_percent: 15 } },
      ];

      for (const route of adminRoutes) {
        const unauth = await apiJson(srv.baseUrl, route.path, { method: route.method, body: route.body });
        assert.equal(unauth.status, 401, `Expected 401 unauth for ${route.method} ${route.path}`);

        const attAttempt = await apiJson(srv.baseUrl, route.path, {
          method: route.method,
          token: attToken,
          body: route.body,
        });
        assert.equal(attAttempt.status, 403, `Expected 403 attendee for ${route.method} ${route.path}`);

        const hostAttempt = await apiJson(srv.baseUrl, route.path, {
          method: route.method,
          token: hostToken,
          body: route.body,
        });
        assert.equal(hostAttempt.status, 403, `Expected 403 host for ${route.method} ${route.path}`);
      }

      // 3. Admin cookie-backed login + 5 page refreshes + admin action + audit log
      const boot = await apiJson(srv.baseUrl, '/api/auth/csrf');
      const loginRes = await apiJson(srv.baseUrl, '/api/auth/admin-login', {
        method: 'POST',
        cookie: mergeCookies(boot.headers),
        origin: srv.baseUrl,
        csrfToken: String(boot.data.csrfToken),
        body: { email: 'owner.admin@eventify.ls', password: 'OwnerAdminPassword123!' },
      });
      assert.equal(loginRes.status, 200);
      adminCookieHeader = mergeCookies(boot.headers, loginRes.headers);
      adminCsrf = String(loginRes.data.csrfToken);

      for (let i = 0; i < 5; i++) {
        const me = await apiJson(srv.baseUrl, '/api/auth/me', { cookie: adminCookieHeader });
        assert.equal(me.status, 200);
        assert.equal((me.data.user as { role: string }).role, 'admin');
        adminCsrf = String(me.data.csrfToken || adminCsrf);
      }

      const setUpdate = await apiJson(srv.baseUrl, '/api/admin/settings', {
        method: 'PATCH',
        cookie: adminCookieHeader,
        origin: srv.baseUrl,
        csrfToken: adminCsrf,
        body: { service_fee_percent: 9 },
      });
      assert.equal(setUpdate.status, 200);

      const overview = await apiJson(srv.baseUrl, '/api/admin/overview', { cookie: adminCookieHeader });
      assert.equal(overview.status, 200);
      const actions = (overview.data.auditLogs as Array<{ action: string }>).map((l) => l.action);
      assert.ok(actions.includes('admin_created'));
      assert.ok(actions.includes('admin_login_success'));
      assert.ok(actions.includes('settings_updated'));
    } finally {
      await srv.close();
    }

    // 4. Restart server & DB -> verify admin cookie session persists, then logout revokes it
    closeDatabase();
    initDatabase(dbPath);
    srv = await startTestServer();
    try {
      const overviewAfterRestart = await apiJson(srv.baseUrl, '/api/admin/overview', {
        cookie: adminCookieHeader,
      });
      assert.equal(overviewAfterRestart.status, 200);

      const meAfterRestart = await apiJson(srv.baseUrl, '/api/auth/me', { cookie: adminCookieHeader });
      const restartCsrf = String(meAfterRestart.data.csrfToken);

      const logoutRes = await apiJson(srv.baseUrl, '/api/auth/logout', {
        method: 'POST',
        cookie: adminCookieHeader,
        origin: srv.baseUrl,
        csrfToken: restartCsrf,
      });
      assert.equal(logoutRes.status, 200);
      assert.match(extractCookiePair(logoutRes.headers, 'vibesridge_session').raw, /Max-Age=0/);

      const overviewAfterLogout = await apiJson(srv.baseUrl, '/api/admin/overview', {
        cookie: adminCookieHeader,
      });
      assert.equal(overviewAfterLogout.status, 401);

      // 5. Distributed admin login rate-limit (10 failures across distinct IPs -> 11th returns 429)
      for (let i = 0; i < 10; i++) {
        const bad = await apiJson(srv.baseUrl, '/api/auth/admin-login', {
          method: 'POST',
          headers: { 'X-Forwarded-For': `198.51.105.${i + 1}` },
          body: { email: 'owner.admin@eventify.ls', password: `WrongAdminPass${i}!` },
        });
        assert.equal(bad.status, 401);
      }
      const distAdminBlocked = await apiJson(srv.baseUrl, '/api/auth/admin-login', {
        method: 'POST',
        headers: { 'X-Forwarded-For': '198.51.105.200' },
        body: { email: 'owner.admin@eventify.ls', password: 'OwnerAdminPassword123!' },
      });
      assert.equal(distAdminBlocked.status, 429);
      assert.ok(Number(distAdminBlocked.headers.get('retry-after')) > 0);
    } finally {
      await srv.close();
    }
  });

  it('21. bootstrapFirstAdminFromEnv is disabled by default, dev-only, atomic, single-use, and protects existing accounts', () => {
    const dbPath = makeTempDbPath();
    initDatabase(dbPath);

    // 1. Disabled by default
    const disabledRes = bootstrapFirstAdminFromEnv();
    assert.equal(disabledRes.created, false);
    assert.equal(disabledRes.reason, 'disabled');
    assert.equal((db.prepare("SELECT COUNT(*) as c FROM profiles WHERE role = 'admin'").get() as { c: number }).c, 0);

    // 2. Blocked in production (both validateRuntimeConfig and bootstrapFirstAdminFromEnv fail closed)
    process.env.NODE_ENV = 'production';
    process.env.SESSION_SECRET = 'x'.repeat(40);
    process.env.ADMIN_BOOTSTRAP_ENABLED = 'true';
    process.env.ADMIN_BOOTSTRAP_EMAIL = 'prod.admin@eventify.ls';
    process.env.ADMIN_BOOTSTRAP_PASSWORD = 'ProdBootstrapPass123!';
    assert.throws(() => validateRuntimeConfig(), /ADMIN_BOOTSTRAP_ENABLED/);
    assert.throws(() => bootstrapFirstAdminFromEnv(), /ADMIN_BOOTSTRAP_ENABLED cannot be enabled in production/);
    assert.equal((db.prepare("SELECT COUNT(*) as c FROM profiles WHERE role = 'admin'").get() as { c: number }).c, 0);

    // 3. Development validation rejects invalid email or short password without partial writes
    process.env.NODE_ENV = 'development';
    process.env.ADMIN_BOOTSTRAP_EMAIL = 'invalid-email';
    process.env.ADMIN_BOOTSTRAP_PASSWORD = 'BootstrapValidPass123!';
    assert.throws(() => bootstrapFirstAdminFromEnv(), /valid ADMIN_BOOTSTRAP_EMAIL/);

    process.env.ADMIN_BOOTSTRAP_EMAIL = 'bootstrap.admin@eventify.ls';
    process.env.ADMIN_BOOTSTRAP_PASSWORD = 'short';
    assert.throws(() => bootstrapFirstAdminFromEnv(), /at least 12 characters/);
    assert.equal((db.prepare('SELECT COUNT(*) as c FROM profiles').get() as { c: number }).c, 0);
    assert.equal((db.prepare('SELECT COUNT(*) as c FROM admin_bootstrap_state').get() as { c: number }).c, 0);

    // 4. Rejects existing non-admin account email without promoting, overwriting, or modifying it
    const attendeeId = generateId('usr');
    const originalHash = hashPassword('AttendeeOriginal123!');
    db.prepare(
      `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, created_at)
       VALUES (?, 'Existing Attendee', 'existing.user@eventify.ls', ?, 'attendee', 'none', ?)`
    ).run(attendeeId, originalHash, new Date().toISOString());

    process.env.ADMIN_BOOTSTRAP_EMAIL = 'existing.user@eventify.ls';
    process.env.ADMIN_BOOTSTRAP_PASSWORD = 'AttemptOverwritePass123!';
    assert.throws(() => bootstrapFirstAdminFromEnv(), /belongs to an existing account/);

    const unchangedAttendee = db
      .prepare('SELECT role, host_status, password_hash FROM profiles WHERE id = ?')
      .get(attendeeId) as { role: string; host_status: string; password_hash: string };
    assert.equal(unchangedAttendee.role, 'attendee');
    assert.equal(unchangedAttendee.host_status, 'none');
    assert.equal(unchangedAttendee.password_hash, originalHash);

    // 5. Valid bootstrap creates exactly 1 admin + consumption marker + audit entry
    process.env.ADMIN_BOOTSTRAP_EMAIL = 'first.admin@eventify.ls';
    process.env.ADMIN_BOOTSTRAP_PASSWORD = 'BootstrapAdminSecret123!';
    process.env.ADMIN_BOOTSTRAP_NAME = 'First Dev Admin';
    const created = bootstrapFirstAdminFromEnv();
    assert.equal(created.created, true);
    assert.equal(created.reason, 'created');
    assert.ok(created.adminId);

    const admins = db.prepare("SELECT id, email, role, host_status FROM profiles WHERE role = 'admin'").all() as Array<{
      id: string;
      email: string;
      role: string;
      host_status: string;
    }>;
    assert.equal(admins.length, 1);
    assert.equal(admins[0].email, 'first.admin@eventify.ls');
    assert.equal(admins[0].host_status, 'approved');

    const stateRows = db.prepare('SELECT id, admin_id FROM admin_bootstrap_state').all() as Array<{
      id: number;
      admin_id: string;
    }>;
    assert.equal(stateRows.length, 1);
    assert.equal(stateRows[0].admin_id, created.adminId);

    const auditCount = (
      db
        .prepare("SELECT COUNT(*) as c FROM admin_audit_log WHERE action = 'admin_bootstrap_created'")
        .get() as { c: number }
    ).c;
    assert.equal(auditCount, 1);

    // 6. Repeated startups do not duplicate even with different bootstrap credentials configured
    process.env.ADMIN_BOOTSTRAP_EMAIL = 'second.admin@eventify.ls';
    process.env.ADMIN_BOOTSTRAP_PASSWORD = 'AnotherBootstrapPass456!';
    const secondRun = bootstrapFirstAdminFromEnv();
    assert.equal(secondRun.created, false);
    assert.equal(secondRun.reason, 'already_consumed');
    assert.equal((db.prepare("SELECT COUNT(*) as c FROM profiles WHERE role = 'admin'").get() as { c: number }).c, 1);

    // 7. If an admin was already created via CLI (no bootstrap state row), bootstrap still skips cleanly
    const dbPath2 = makeTempDbPath();
    initDatabase(dbPath2);
    createServerAdmin({ email: 'cli.first@eventify.ls', password: 'CliAdminPassword123!' });
    const afterCli = bootstrapFirstAdminFromEnv();
    assert.equal(afterCli.created, false);
    assert.equal(afterCli.reason, 'admin_already_exists');
    assert.equal((db.prepare("SELECT COUNT(*) as c FROM profiles WHERE role = 'admin'").get() as { c: number }).c, 1);
  });

  it('22. serializes concurrent startup bootstrap invocations without duplicating admins or leaking credentials', async () => {
    const { spawn } = await import('node:child_process');
    const dbPath = makeTempDbPath();
    const secretPass = 'ConcurrentAdminSecret123!';
    const script = [
      "import { initDatabase, closeDatabase } from './server/db.ts';",
      "import { bootstrapFirstAdminFromEnv } from './server/create-admin.ts';",
      'initDatabase();',
      'const res = bootstrapFirstAdminFromEnv();',
      'console.log(JSON.stringify(res));',
      'closeDatabase();',
    ].join('\n');

    const runWorker = () =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
          cwd: process.cwd(),
          env: {
            ...process.env,
            NODE_ENV: 'development',
            EVENTIFY_DB_PATH: dbPath,
            ADMIN_BOOTSTRAP_ENABLED: 'true',
            ADMIN_BOOTSTRAP_EMAIL: 'concurrent.admin@eventify.ls',
            ADMIN_BOOTSTRAP_PASSWORD: secretPass,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => {
          stdout += String(d);
        });
        child.stderr.on('data', (d) => {
          stderr += String(d);
        });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout, stderr }));
      });

    const [r1, r2] = await Promise.all([runWorker(), runWorker()]);
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(r2.code, 0, r2.stderr);
    assert.ok(!r1.stdout.includes(secretPass) && !r1.stderr.includes(secretPass));
    assert.ok(!r2.stdout.includes(secretPass) && !r2.stderr.includes(secretPass));

    const parsed = [JSON.parse(r1.stdout.trim()), JSON.parse(r2.stdout.trim())] as Array<{
      created: boolean;
      reason: string;
    }>;
    assert.equal(parsed.filter((p) => p.created).length, 1);
    assert.equal(parsed.filter((p) => !p.created).length, 1);

    initDatabase(dbPath);
    assert.equal((db.prepare("SELECT COUNT(*) as c FROM profiles WHERE role = 'admin'").get() as { c: number }).c, 1);
    assert.equal((db.prepare('SELECT COUNT(*) as c FROM admin_bootstrap_state').get() as { c: number }).c, 1);
  });

  it('23. verifies admin payment 503 guards and AdminPanel desktop/mobile logout, error handling, confirmation, and dynamic listing fee', async () => {
    const dbPath = makeTempDbPath();
    initDatabase(dbPath);
    createServerAdmin({
      email: 'ops.admin@eventify.ls',
      password: 'OpsAdminPassword123!',
    });

    const nowIso = new Date().toISOString();
    const hostId = generateId('usr');
    const buyerId = generateId('usr');
    const evtId = generateId('evt');
    const ordId = generateId('ord');
    const payId = generateId('pay');

    db.prepare(
      `INSERT INTO profiles (id, full_name, email, password_hash, mobile_number, role, host_status, created_at)
       VALUES (?, 'Host', 'host503@eventify.ls', ?, '26658000001', 'host', 'approved', ?)`
    ).run(hostId, hashPassword('HostPass123!'), nowIso);
    db.prepare(
      `INSERT INTO profiles (id, full_name, email, password_hash, mobile_number, role, host_status, created_at)
       VALUES (?, 'Buyer', 'buyer503@eventify.ls', ?, '26658000002', 'attendee', 'none', ?)`
    ).run(buyerId, hashPassword('BuyerPass123!'), nowIso);
    db.prepare(
      `INSERT INTO events (id, event_code, host_id, title, description, category, venue_name, town, poster_url, starts_at, ends_at, status, created_at)
       VALUES (?, 'PAY503', ?, 'Event 503', 'Desc', 'Music', 'Venue', 'Maseru', '/p.jpg', ?, ?, 'live', ?)`
    ).run(evtId, hostId, nowIso, nowIso, nowIso);
    db.prepare(
      `INSERT INTO orders (id, order_ref, buyer_id, event_id, order_kind, subtotal, service_fee, total, provider, provider_reference, status, mobile_number, items_json, created_at)
       VALUES (?, 'ELORD-503', ?, ?, 'ticket', 10000, 800, 10800, 'mpesa', 'MPESA-503-REF', 'needs_review', '26658000002', '[]', ?)`
    ).run(ordId, buyerId, evtId, nowIso);
    db.prepare(
      `INSERT INTO payouts (id, host_id, event_id, gross, service_fees_excluded, listing_fee, net, status)
       VALUES (?, ?, ?, 10000, 800, 1000, 9000, 'due')`
    ).run(payId, hostId, evtId);

    const srv = await startTestServer();
    try {
      const login = await apiJson(srv.baseUrl, '/api/auth/admin-login', {
        method: 'POST',
        body: { email: 'ops.admin@eventify.ls', password: 'OpsAdminPassword123!' },
      });
      const token = String(login.data.token);

      const confirm503 = await apiJson(srv.baseUrl, `/api/admin/payments/${ordId}/confirm`, {
        method: 'POST',
        token,
      });
      assert.equal(confirm503.status, 503);

      const refund503 = await apiJson(srv.baseUrl, `/api/admin/payments/${ordId}/refund`, {
        method: 'POST',
        token,
      });
      assert.equal(refund503.status, 503);

      const payout503 = await apiJson(srv.baseUrl, `/api/admin/payouts/${payId}/pay`, {
        method: 'POST',
        token,
        body: { paidReference: 'TEST' },
      });
      assert.equal(payout503.status, 503);
    } finally {
      await srv.close();
    }

    const adminPanelTsx = fs.readFileSync(path.resolve(process.cwd(), 'src/components/AdminPanel.tsx'), 'utf8');
    const appTsx = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');

    assert.match(appTsx, /desktop-admin-signout/);
    assert.match(appTsx, /paidPaymentsEnabled=\{capabilities\.paidPaymentsEnabled\}/);
    assert.match(appTsx, /onLogout=\{handleLogout\}/);
    assert.match(adminPanelTsx, /admin-panel-signout/);
    assert.match(adminPanelTsx, /admin-error-banner/);
    assert.match(adminPanelTsx, /admin-confirm-dialog/);
    assert.match(adminPanelTsx, /formatMoneyExact\(listingFeeCents\)/);
    assert.doesNotMatch(adminPanelTsx, /Waive M100 Fee/);
    assert.doesNotMatch(adminPanelTsx, /window\.(confirm|alert)/);
  });

  it('24. verifies accessible Show/Hide Password visibility toggle across all password inputs without persisting secrets', () => {
    const srcRoot = path.resolve(process.cwd(), 'src');
    const passwordInputTsx = fs.readFileSync(path.join(srcRoot, 'components/PasswordInput.tsx'), 'utf8');
    const authSheetTsx = fs.readFileSync(path.join(srcRoot, 'components/AuthSheet.tsx'), 'utf8');
    const gateScannerTsx = fs.readFileSync(path.join(srcRoot, 'components/GateScanner.tsx'), 'utf8');

    // Hidden by default and toggles cleanly with accessible button controls
    assert.match(passwordInputTsx, /useState\(false\)/);
    assert.match(passwordInputTsx, /type=\{visible \? 'text' : 'password'\}/);
    assert.match(passwordInputTsx, /type="button"/);
    assert.match(passwordInputTsx, /aria-label=\{label\}/);
    assert.match(passwordInputTsx, /aria-pressed=\{visible\}/);
    assert.match(passwordInputTsx, /aria-controls=\{inputId\}/);
    assert.match(passwordInputTsx, /EyeOff/);
    assert.match(passwordInputTsx, /Eye\b/);
    assert.match(passwordInputTsx, /pr-12/);

    // AuthSheet (attendee sign-in, registration, admin sign-in) and GateScanner use PasswordInput, no raw password inputs remain
    assert.match(authSheetTsx, /<PasswordInput/);
    assert.match(authSheetTsx, /auth-password-toggle/);
    assert.match(authSheetTsx, /setShowPassword\(false\)/);
    assert.match(gateScannerTsx, /<PasswordInput/);
    assert.match(gateScannerTsx, /gate-pin-toggle/);

    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walk(full));
        else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
      }
      return out;
    };
    for (const file of walk(srcRoot)) {
      const content = fs.readFileSync(file, 'utf8');
      if (!file.endsWith('PasswordInput.tsx')) {
        assert.doesNotMatch(content, /type=["']password["']/, `Raw password input without toggle found in ${file}`);
      }
      assert.doesNotMatch(content, /console\.(log|info|debug|warn|error)\([^)]*password\b/i, `Password logged in ${file}`);
    }
  });

  it('25. handles unconfigured email delivery honestly and invalidates tokens on delivery failure without leaking account existence', async () => {
    process.env.APP_URL = 'https://eventify.example.ls';
    initDatabase(makeTempDbPath());

    const userId = generateId('usr');
    db.prepare(
      `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, created_at)
       VALUES (?, 'Lineo User', 'lineo.reset@eventify.ls', ?, 'attendee', 'none', ?)`
    ).run(userId, hashPassword('OriginalPass123!'), new Date().toISOString());

    const srv = await startTestServer();
    try {
      // 1. Default unconfigured email provider -> 503 BEFORE querying profiles (never pretends email was sent or leaks account existence)
      const unconfiguredExisting = await apiJson(srv.baseUrl, '/api/auth/forgot-password', {
        method: 'POST',
        body: { email: 'lineo.reset@eventify.ls' },
      });
      const unconfiguredMissing = await apiJson(srv.baseUrl, '/api/auth/forgot-password', {
        method: 'POST',
        body: { email: 'missing.user@eventify.ls' },
      });
      assert.equal(unconfiguredExisting.status, 503);
      assert.equal(unconfiguredMissing.status, 503);
      assert.equal(unconfiguredExisting.data.error, unconfiguredMissing.data.error);
      assert.equal((db.prepare('SELECT COUNT(*) as c FROM password_reset_tokens').get() as { c: number }).c, 0);

      // 2. Configured transport throwing delivery failure -> returns same neutral 200 as unknown email AND invalidates newly created token
      setEmailTransportForTests({
        providerName: 'test-failing',
        isConfigured: () => true,
        async send() {
          throw new Error('Simulated provider outage');
        },
      });

      const unknownDuringFailure = await apiJson(srv.baseUrl, '/api/auth/forgot-password', {
        method: 'POST',
        body: { email: 'missing.user@eventify.ls' },
      });
      const failedDelivery = await apiJson(srv.baseUrl, '/api/auth/forgot-password', {
        method: 'POST',
        body: { email: 'lineo.reset@eventify.ls' },
      });
      assert.equal(unknownDuringFailure.status, 200);
      assert.equal(failedDelivery.status, 200);
      assert.deepEqual(failedDelivery.data, unknownDuringFailure.data);

      const activeTokens = (
        db.prepare('SELECT COUNT(*) as c FROM password_reset_tokens WHERE used_at IS NULL').get() as { c: number }
      ).c;
      assert.equal(activeTokens, 0);
      assert.equal((db.prepare('SELECT COUNT(*) as c FROM email_outbox').get() as { c: number }).c, 0);
    } finally {
      await srv.close();
    }
  });

  it('26. enforces CSPRNG hashed tokens, trusted origin reset URLs, enumeration resistance, token replacement, expiry, reuse, and concurrent redemption safety', async () => {
    process.env.APP_URL = 'https://eventify.example.ls';
    initDatabase(makeTempDbPath());

    const userId = generateId('usr');
    db.prepare(
      `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, created_at)
       VALUES (?, 'Khotso Host', 'khotso.host@eventify.ls', ?, 'host', 'approved', ?)`
    ).run(userId, hashPassword('OldHostPass123!'), new Date().toISOString());

    const sentEmails: EmailMessage[] = [];
    setEmailTransportForTests({
      providerName: 'test-memory',
      isConfigured: () => true,
      async send(msg) {
        sentEmails.push(msg);
        return { delivered: true, provider: 'test-memory', messageId: `msg_${sentEmails.length}` };
      },
    });

    const srv = await startTestServer();
    try {
      // 1. Unknown email receives indistinguishable 200 neutral response and sends zero emails
      const unknownRes = await apiJson(srv.baseUrl, '/api/auth/forgot-password', {
        method: 'POST',
        body: { email: 'nobody.here@eventify.ls' },
      });
      assert.equal(unknownRes.status, 200);
      assert.equal(sentEmails.length, 0);

      // 2. Valid request issues 256-bit token, stores SHA-256 hash only, ignores Host header spoofing, and does not write email_outbox
      const firstReq = await apiJson(srv.baseUrl, '/api/auth/forgot-password', {
        method: 'POST',
        headers: { Host: 'evil-spoofed.attacker', 'X-Forwarded-Host': 'evil-spoofed.attacker' },
        body: { email: 'khotso.host@eventify.ls' },
      });
      assert.equal(firstReq.status, 200);
      assert.equal(firstReq.data.message, unknownRes.data.message);
      assert.equal(firstReq.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(sentEmails.length, 1);
      assert.equal((db.prepare('SELECT COUNT(*) as c FROM email_outbox').get() as { c: number }).c, 0);

      const urlMatch = sentEmails[0].text.match(/https:\/\/[^\s]+/);
      assert.ok(urlMatch, 'Expected reset URL in email text');
      const parsedUrl1 = new URL(urlMatch[0]);
      assert.equal(parsedUrl1.origin, 'https://eventify.example.ls');
      assert.ok(parsedUrl1.hash.startsWith('#reset-password?token='));
      const token1 = decodeURIComponent(parsedUrl1.hash.slice('#reset-password?token='.length));
      assert.ok(Buffer.from(token1, 'base64url').length >= 32, 'Token must have at least 256 bits of randomness');

      const dbToken1 = db
        .prepare('SELECT id, token_hash, used_at, expires_at, created_at FROM password_reset_tokens WHERE user_id = ?')
        .get(userId) as { id: string; token_hash: string; used_at: string | null; expires_at: string; created_at: string };
      assert.equal(dbToken1.token_hash, sha256(token1));
      assert.notEqual(dbToken1.token_hash, token1);
      assert.equal(dbToken1.used_at, null);
      const ttlMs = new Date(dbToken1.expires_at).getTime() - new Date(dbToken1.created_at).getTime();
      assert.ok(ttlMs > 0 && ttlMs <= 30 * 60 * 1000);

      // 3. Requesting a replacement token invalidates token1
      const secondReq = await apiJson(srv.baseUrl, '/api/auth/forgot-password', {
        method: 'POST',
        body: { email: 'khotso.host@eventify.ls' },
      });
      assert.equal(secondReq.status, 200);
      assert.equal(sentEmails.length, 2);
      const token2Match = sentEmails[1].text.match(/#reset-password\?token=([^\s]+)/);
      assert.ok(token2Match);
      const token2 = decodeURIComponent(token2Match[1]);
      assert.notEqual(token2, token1);

      // Token1 is now rejected
      const replacedAttempt = await apiJson(srv.baseUrl, '/api/auth/reset-password', {
        method: 'POST',
        body: { token: token1, newPassword: 'NewHostPass123!', confirmPassword: 'NewHostPass123!' },
      });
      assert.equal(replacedAttempt.status, 400);

      // 4. Invalid / forged token rejected
      const invalidAttempt = await apiJson(srv.baseUrl, '/api/auth/reset-password', {
        method: 'POST',
        body: {
          token: generatePasswordResetToken(),
          newPassword: 'NewHostPass123!',
          confirmPassword: 'NewHostPass123!',
        },
      });
      assert.equal(invalidAttempt.status, 400);

      // 5. Confirmation mismatch and short password rejected
      const mismatchAttempt = await apiJson(srv.baseUrl, '/api/auth/reset-password', {
        method: 'POST',
        body: { token: token2, newPassword: 'NewHostPass123!', confirmPassword: 'DifferentPass123!' },
      });
      assert.equal(mismatchAttempt.status, 400);

      const shortAttempt = await apiJson(srv.baseUrl, '/api/auth/reset-password', {
        method: 'POST',
        body: { token: token2, newPassword: 'short', confirmPassword: 'short' },
      });
      assert.equal(shortAttempt.status, 400);

      // 6. Existing sessions exist before reset
      const existingLogin = await apiJson(srv.baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { email: 'khotso.host@eventify.ls', password: 'OldHostPass123!' },
      });
      assert.equal(existingLogin.status, 200);
      const oldSessionToken = String(existingLogin.data.token);
      const oldSessionCookies = mergeCookies(existingLogin.headers);

      // 7. Concurrent redemption race: exactly one succeeds, second is rejected
      const [c1, c2] = await Promise.all([
        apiJson(srv.baseUrl, '/api/auth/reset-password', {
          method: 'POST',
          body: { token: token2, newPassword: 'NewHostPass456!', confirmPassword: 'NewHostPass456!' },
        }),
        apiJson(srv.baseUrl, '/api/auth/reset-password', {
          method: 'POST',
          body: { token: token2, newPassword: 'NewHostPass789!', confirmPassword: 'NewHostPass789!' },
        }),
      ]);
      const statuses = [c1.status, c2.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 400]);

      // 8. Reusing token2 again is rejected
      const reuseAttempt = await apiJson(srv.baseUrl, '/api/auth/reset-password', {
        method: 'POST',
        body: { token: token2, newPassword: 'AnotherPass999!', confirmPassword: 'AnotherPass999!' },
      });
      assert.equal(reuseAttempt.status, 400);

      // 9. Previous sessions (Bearer & Cookie) are revoked and user is NOT auto-logged in
      const bearerAfter = await apiJson(srv.baseUrl, '/api/tickets/mine', { token: oldSessionToken });
      assert.equal(bearerAfter.status, 401);
      const cookieAfter = await apiJson(srv.baseUrl, '/api/tickets/mine', { cookie: oldSessionCookies });
      assert.equal(cookieAfter.status, 401);

      // 10. Old password stops working; new password from winning concurrent reset works
      const oldLoginFail = await apiJson(srv.baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { email: 'khotso.host@eventify.ls', password: 'OldHostPass123!' },
      });
      assert.equal(oldLoginFail.status, 401);

      const winningPassword = c1.status === 200 ? 'NewHostPass456!' : 'NewHostPass789!';
      const newLoginOk = await apiJson(srv.baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { email: 'khotso.host@eventify.ls', password: winningPassword },
      });
      assert.equal(newLoginOk.status, 200);

      // 11. Expired token rejected
      const reqForExpiry = await apiJson(srv.baseUrl, '/api/auth/forgot-password', {
        method: 'POST',
        body: { email: 'khotso.host@eventify.ls' },
      });
      assert.equal(reqForExpiry.status, 200);
      const token3Match = sentEmails[2].text.match(/#reset-password\?token=([^\s]+)/);
      assert.ok(token3Match);
      const token3 = decodeURIComponent(token3Match[1]);
      db.prepare('UPDATE password_reset_tokens SET expires_at = ? WHERE token_hash = ?').run(
        new Date(Date.now() - 60_000).toISOString(),
        sha256(token3)
      );
      const expiredAttempt = await apiJson(srv.baseUrl, '/api/auth/reset-password', {
        method: 'POST',
        body: { token: token3, newPassword: 'ExpiredTestPass123!', confirmPassword: 'ExpiredTestPass123!' },
      });
      assert.equal(expiredAttempt.status, 400);
    } finally {
      await srv.close();
    }
  });

  it('27. protects administrator accounts from self-service password reset and enforces CSRF & rate limiting on recovery endpoints', async () => {
    process.env.APP_URL = 'https://eventify.example.ls';
    process.env.TRUST_PROXY = '1';
    initDatabase(makeTempDbPath());

    const admin = createServerAdmin({
      email: 'admin.protected@eventify.ls',
      password: 'AdminProtectedPass123!',
    });

    const sentEmails: EmailMessage[] = [];
    setEmailTransportForTests({
      providerName: 'test-memory',
      isConfigured: () => true,
      async send(msg) {
        sentEmails.push(msg);
        return { delivered: true, provider: 'test-memory' };
      },
    });

    const srv = await startTestServer();
    try {
      // 1. Admin email via forgot-password returns neutral 200, sends 0 emails, creates 0 tokens, audits block
      const adminForgot = await apiJson(srv.baseUrl, '/api/auth/forgot-password', {
        method: 'POST',
        body: { email: 'admin.protected@eventify.ls' },
      });
      assert.equal(adminForgot.status, 200);
      assert.equal(sentEmails.length, 0);
      assert.equal((db.prepare('SELECT COUNT(*) as c FROM password_reset_tokens').get() as { c: number }).c, 0);
      const blockedAudit = db
        .prepare("SELECT COUNT(*) as c FROM admin_audit_log WHERE action = 'admin_self_reset_blocked' AND target_id = ?")
        .get(admin.adminId) as { c: number };
      assert.equal(blockedAudit.c, 1);

      // 2. Defense-in-depth: even if a token row existed for an admin, reset-password rejects with 403
      const forgedRowToken = generatePasswordResetToken();
      db.prepare(
        `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, used_at, created_at)
         VALUES (?, ?, ?, ?, NULL, ?)`
      ).run(
        generateId('prt'),
        admin.adminId,
        sha256(forgedRowToken),
        new Date(Date.now() + 10 * 60_000).toISOString(),
        new Date().toISOString()
      );
      const adminResetReject = await apiJson(srv.baseUrl, '/api/auth/reset-password', {
        method: 'POST',
        body: {
          token: forgedRowToken,
          newPassword: 'AttackerAdminPass123!',
          confirmPassword: 'AttackerAdminPass123!',
        },
      });
      assert.equal(adminResetReject.status, 403);

      // Original admin password still works
      const adminLoginOk = await apiJson(srv.baseUrl, '/api/auth/admin-login', {
        method: 'POST',
        body: { email: 'admin.protected@eventify.ls', password: 'AdminProtectedPass123!' },
      });
      assert.equal(adminLoginOk.status, 200);

      // 3. CSRF enforcement on browser-originated forgot-password / reset-password
      const boot = await apiJson(srv.baseUrl, '/api/auth/csrf');
      const cookies = mergeCookies(boot.headers);
      const csrfFail = await apiJson(srv.baseUrl, '/api/auth/forgot-password', {
        method: 'POST',
        cookie: cookies,
        origin: 'https://eventify.example.ls',
        body: { email: 'someone@eventify.ls' },
      });
      assert.equal(csrfFail.status, 403);

      // 4. Account-based distributed rate limit on forgot-password (5 requests across distinct IPs -> 6th returns 429)
      for (let i = 0; i < 5; i++) {
        const res = await apiJson(srv.baseUrl, '/api/auth/forgot-password', {
          method: 'POST',
          headers: { 'X-Forwarded-For': `198.51.110.${i + 1}` },
          body: { email: 'ratelimited.user@eventify.ls' },
        });
        assert.equal(res.status, 200);
      }
      const forgotBlocked = await apiJson(srv.baseUrl, '/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'X-Forwarded-For': '198.51.110.200' },
        body: { email: 'ratelimited.user@eventify.ls' },
      });
      assert.equal(forgotBlocked.status, 429);
      assert.ok(Number(forgotBlocked.headers.get('retry-after')) > 0);

      // 5. IP-based rate limit on reset-password (10 attempts -> 11th returns 429)
      for (let i = 0; i < 10; i++) {
        const res = await apiJson(srv.baseUrl, '/api/auth/reset-password', {
          method: 'POST',
          headers: { 'X-Forwarded-For': '203.0.113.77' },
          body: { token: 'invalid', newPassword: 'ValidPassword123!', confirmPassword: 'ValidPassword123!' },
        });
        assert.equal(res.status, 400);
      }
      const resetBlocked = await apiJson(srv.baseUrl, '/api/auth/reset-password', {
        method: 'POST',
        headers: { 'X-Forwarded-For': '203.0.113.77' },
        body: { token: 'invalid', newPassword: 'ValidPassword123!', confirmPassword: 'ValidPassword123!' },
      });
      assert.equal(resetBlocked.status, 429);
      assert.ok(Number(resetBlocked.headers.get('retry-after')) > 0);
    } finally {
      await srv.close();
    }
  });

  it('28. preserves existing accounts and records when migrating a pre-B.2 SQLite database', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const dbPath = makeTempDbPath();
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE profiles (
        id TEXT PRIMARY KEY,
        full_name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        mobile_number TEXT DEFAULT '',
        avatar_url TEXT DEFAULT '',
        role TEXT NOT NULL DEFAULT 'attendee',
        host_status TEXT NOT NULL DEFAULT 'none',
        business_name TEXT DEFAULT '',
        id_document_path TEXT DEFAULT '',
        id_document_data TEXT DEFAULT '',
        is_suspended INTEGER NOT NULL DEFAULT 0,
        consent_accepted_at TEXT,
        created_at TEXT NOT NULL
      );
    `);
    legacyDb
      .prepare(
        `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, created_at)
         VALUES ('usr_legacy_1', 'Legacy User', 'legacy@eventify.ls', ?, 'attendee', 'none', ?)`
      )
      .run(hashPassword('LegacyPass123!'), new Date().toISOString());
    legacyDb.close();

    // Run initDatabase migration on existing DB
    initDatabase(dbPath);
    const preserved = db
      .prepare('SELECT id, full_name, email, role FROM profiles WHERE id = ?')
      .get('usr_legacy_1') as { id: string; full_name: string; email: string; role: string } | undefined;
    assert.ok(preserved);
    assert.equal(preserved.email, 'legacy@eventify.ls');

    const tableExists = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'password_reset_tokens'")
      .get() as { name: string } | undefined;
    assert.equal(tableExists?.name, 'password_reset_tokens');
  });

  it('29. verifies Stage B.2 frontend UI components, PasswordInput reuse, referrer protection, and token URL scrubbing', () => {
    const authSheetTsx = fs.readFileSync(path.resolve(process.cwd(), 'src/components/AuthSheet.tsx'), 'utf8');
    const resetModalTsx = fs.readFileSync(path.resolve(process.cwd(), 'src/components/ResetPasswordModal.tsx'), 'utf8');
    const appTsx = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    const indexHtml = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');

    assert.match(authSheetTsx, /forgot-password-link/);
    assert.match(authSheetTsx, /Forgot password\?/);
    assert.match(authSheetTsx, /\/api\/auth\/forgot-password/);
    assert.match(authSheetTsx, /forgot-password-confirmation/);
    assert.match(authSheetTsx, /mode === 'login'/);

    assert.match(resetModalTsx, /\/api\/auth\/reset-password/);
    assert.match(resetModalTsx, /<PasswordInput[\s\S]*reset-new-password-toggle/);
    assert.match(resetModalTsx, /<PasswordInput[\s\S]*reset-confirm-password-toggle/);
    assert.match(resetModalTsx, /Password confirmation does not match/);

    assert.match(appTsx, /ResetPasswordModal/);
    assert.match(appTsx, /window\.history\.replaceState/);
    assert.match(indexHtml, /<meta name="referrer" content="no-referrer"/);
  });

  it('30. starts cleanly and sends via Brevo when EMAIL_WEBHOOK_URL is absent, and omits EMAIL_WEBHOOK_URL from .env.example declarations', async () => {
    // 1. .env.example must not declare EMAIL_WEBHOOK_URL= as a required Secrets entry
    const envExample = fs.readFileSync(path.resolve(process.cwd(), '.env.example'), 'utf8');
    assert.doesNotMatch(envExample, /^EMAIL_WEBHOOK_URL=/m);

    // 2. Startup validation and Brevo transport work cleanly without EMAIL_WEBHOOK_URL
    process.env.APP_URL = 'https://eventify.example.ls';
    process.env.EMAIL_PROVIDER = 'brevo';
    process.env.EMAIL_FROM = 'no-reply@eventify.ls';
    process.env.EMAIL_API_KEY = 'xkeysib-test-brevo-key';
    delete process.env.EMAIL_WEBHOOK_URL;

    assert.doesNotThrow(() => validateRuntimeConfig());
    const transport = getEmailTransport();
    assert.equal(transport.providerName, 'brevo');
    assert.equal(transport.isConfigured(), true);

    // Even if EMAIL_WEBHOOK_URL is explicitly empty string, Brevo stays configured
    process.env.EMAIL_WEBHOOK_URL = '';
    assert.equal(getEmailTransport().isConfigured(), true);
    delete process.env.EMAIL_WEBHOOK_URL;

    initDatabase(makeTempDbPath());
    const userId = generateId('usr');
    db.prepare(
      `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, created_at)
       VALUES (?, 'Brevo User', 'brevo.user@eventify.ls', ?, 'attendee', 'none', ?)`
    ).run(userId, hashPassword('OriginalBrevoPass123!'), new Date().toISOString());

    const capturedFetchCalls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://api.brevo.com/v3/smtp/email') {
        const headers = (init?.headers || {}) as Record<string, string>;
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        capturedFetchCalls.push({ url, headers, body });
        return new Response(JSON.stringify({ messageId: '<brevo-test-msg-id>' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    const srv = await startTestServer();
    try {
      const forgotRes = await apiJson(srv.baseUrl, '/api/auth/forgot-password', {
        method: 'POST',
        body: { email: 'brevo.user@eventify.ls' },
      });
      assert.equal(forgotRes.status, 200);
      assert.equal(capturedFetchCalls.length, 1);
      assert.equal(capturedFetchCalls[0].url, 'https://api.brevo.com/v3/smtp/email');
      assert.equal(capturedFetchCalls[0].headers['api-key'], 'xkeysib-test-brevo-key');
      assert.deepEqual(capturedFetchCalls[0].body.sender, { email: 'no-reply@eventify.ls', name: 'VibesRidge' });
      assert.deepEqual(capturedFetchCalls[0].body.to, [{ email: 'brevo.user@eventify.ls' }]);
      assert.match(String(capturedFetchCalls[0].body.textContent), /https:\/\/eventify\.example\.ls\/#reset-password\?token=/);
    } finally {
      globalThis.fetch = originalFetch;
      await srv.close();
    }
  });

  it('31. logs sanitized Brevo HTTP status and provider error code without leaking secrets or revealing account existence', async () => {
    process.env.APP_URL = 'https://eventify.example.ls';
    process.env.EMAIL_PROVIDER = 'brevo';
    process.env.EMAIL_FROM = 'no-reply@eventify.ls';
    process.env.EMAIL_API_KEY = 'xkeysib-secret-never-log-this';
    delete process.env.EMAIL_WEBHOOK_URL;

    initDatabase(makeTempDbPath());
    createServerAdmin({
      email: 'admin.enum@eventify.ls',
      password: 'AdminEnumPass123!',
    });
    const attendeeId = generateId('usr');
    db.prepare(
      `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, created_at)
       VALUES (?, 'Mpho Attendee', 'mpho.enum@eventify.ls', ?, 'attendee', 'none', ?)`
    ).run(attendeeId, hashPassword('AttendeeEnum123!'), new Date().toISOString());

    const originalFetch = globalThis.fetch;
    const originalConsoleError = console.error;
    const errorLogs: string[] = [];
    let mockStatus = 401;
    let mockBody = JSON.stringify({ code: 'unauthorized', message: 'Key not found for xkeysib-secret-never-log-this' });
    let mockContentType = 'application/json';

    console.error = (...args: unknown[]) => {
      errorLogs.push(args.map((a) => String(a)).join(' '));
    };
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://api.brevo.com/v3/smtp/email') {
        return new Response(mockBody, {
          status: mockStatus,
          headers: { 'Content-Type': mockContentType },
        });
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    const srv = await startTestServer();
    try {
      const unknownRes = await apiJson(srv.baseUrl, '/api/auth/forgot-password', {
        method: 'POST',
        body: { email: 'not.registered@eventify.ls' },
      });
      const adminRes = await apiJson(srv.baseUrl, '/api/auth/forgot-password', {
        method: 'POST',
        body: { email: 'admin.enum@eventify.ls' },
      });
      const attendeeFail401 = await apiJson(srv.baseUrl, '/api/auth/forgot-password', {
        method: 'POST',
        body: { email: 'mpho.enum@eventify.ls' },
      });

      // Unknown, admin, and delivery-failed eligible attendee all produce identical 200 responses
      assert.equal(unknownRes.status, 200);
      assert.equal(adminRes.status, 200);
      assert.equal(attendeeFail401.status, 200);
      assert.deepEqual(attendeeFail401.data, unknownRes.data);
      assert.deepEqual(adminRes.data, unknownRes.data);

      // Malformed non-JSON 502 error falls back cleanly to code=http_502
      mockStatus = 502;
      mockContentType = 'text/html';
      mockBody = '<html><body>Bad Gateway for mpho.enum@eventify.ls</body></html>';
      const attendeeFail502 = await apiJson(srv.baseUrl, '/api/auth/forgot-password', {
        method: 'POST',
        body: { email: 'mpho.enum@eventify.ls' },
      });
      assert.equal(attendeeFail502.status, 200);
      assert.deepEqual(attendeeFail502.data, unknownRes.data);

      // All issued tokens were invalidated and no sensitive values leaked to logs
      const activeTokens = (
        db.prepare('SELECT COUNT(*) as c FROM password_reset_tokens WHERE used_at IS NULL').get() as { c: number }
      ).c;
      assert.equal(activeTokens, 0);

      assert.ok(errorLogs.some((line) => line.includes('provider=brevo, status=401, code=unauthorized')));
      assert.ok(errorLogs.some((line) => line.includes('provider=brevo, status=502, code=http_502')));
      const joinedLogs = errorLogs.join('\n');
      assert.doesNotMatch(joinedLogs, /xkeysib-secret-never-log-this/);
      assert.doesNotMatch(joinedLogs, /mpho\.enum@eventify\.ls/);
      assert.doesNotMatch(joinedLogs, /reset-password\?token=/);
    } finally {
      console.error = originalConsoleError;
      globalThis.fetch = originalFetch;
      await srv.close();
    }
  });

  it('32. omits bootstrap credential declarations from .env.example and starts cleanly when ADMIN_BOOTSTRAP_ENABLED=false without credentials', async () => {
    const envExample = fs.readFileSync(path.resolve(process.cwd(), '.env.example'), 'utf8');
    assert.doesNotMatch(envExample, /^ADMIN_BOOTSTRAP_EMAIL=/m);
    assert.doesNotMatch(envExample, /^ADMIN_BOOTSTRAP_PASSWORD=/m);
    assert.match(envExample, /^ADMIN_BOOTSTRAP_ENABLED="false"/m);

    process.env.ADMIN_BOOTSTRAP_ENABLED = 'false';
    delete process.env.ADMIN_BOOTSTRAP_EMAIL;
    delete process.env.ADMIN_BOOTSTRAP_PASSWORD;

    assert.doesNotThrow(() => validateRuntimeConfig());
    initDatabase(makeTempDbPath());
    const bootstrapRes = bootstrapFirstAdminFromEnv();
    assert.equal(bootstrapRes.created, false);
    assert.equal(bootstrapRes.reason, 'disabled');
  });

  it('33. validates PostgreSQL configuration, enforces verified TLS, prevents silent SQLite fallback, and avoids forcing Neon secrets in .env.example', () => {
    const envExample = fs.readFileSync(path.resolve(process.cwd(), '.env.example'), 'utf8');
    assert.doesNotMatch(envExample, /^DATABASE_URL=/m);
    assert.doesNotMatch(envExample, /^DB_DRIVER=/m);
    assert.match(envExample, /^# DB_DRIVER="sqlite"/m);
    assert.match(envExample, /^# DATABASE_URL=/m);

    // Explicitly configuring postgres without DATABASE_URL fails closed rather than falling back to SQLite
    process.env.DB_DRIVER = 'postgres';
    delete process.env.DATABASE_URL;
    assert.throws(() => validateRuntimeConfig(), /Refusing silent fallback to SQLite/);
    assert.throws(() => assertDatabaseDriverSupportedForStartup(), /Refusing silent fallback to SQLite/);

    // Invalid scheme fails closed
    process.env.DATABASE_URL = 'mysql://user:pass@db.example.com/eventify';
    assert.throws(() => validateRuntimeConfig(), /postgresql:\/\/ or postgres:\/\//);

    // Remote Neon host with sslmode=disable is rejected
    process.env.DATABASE_URL = 'postgresql://user:pass@ep-cool-rain.us-east-2.aws.neon.tech/neondb?sslmode=disable';
    assert.throws(() => validateRuntimeConfig(), /sslmode=disable is not permitted for remote hosts/);

    // Production rejects disabling TLS verification even on loopback
    process.env.NODE_ENV = 'production';
    process.env.SESSION_SECRET = 'p'.repeat(40);
    process.env.DATABASE_URL = 'postgresql://user:pass@127.0.0.1:5432/eventify?sslmode=disable';
    assert.throws(() => validateRuntimeConfig(), /TLS verification cannot be disabled in production/);

    // Valid Neon TLS config builds strict PoolConfig and returns 'postgres' for startup
    process.env.NODE_ENV = 'development';
    delete process.env.SESSION_SECRET;
    process.env.PG_POOL_MAX = '14';
    process.env.DATABASE_URL = 'postgresql://user:secretpass@ep-cool-rain.us-east-2.aws.neon.tech/neondb?sslmode=require';
    assert.doesNotThrow(() => validateRuntimeConfig());
    const poolCfg = buildPgPoolConfig();
    assert.deepEqual(poolCfg.ssl, { rejectUnauthorized: true });
    assert.equal(poolCfg.max, 14);
    assert.equal(poolCfg.connectionTimeoutMillis, 10_000);
    assert.equal(poolCfg.statement_timeout, 15_000);
    assert.equal(poolCfg.query_timeout, 15_000);
    assert.ok(!String(poolCfg.connectionString).includes('sslmode='));
    assert.equal(assertDatabaseDriverSupportedForStartup(), 'postgres');
  });

  it('34. creates consistent WAL-inclusive SQLite backups with strict permissions and runs read-only migration dry-run', async () => {
    const { spawnSync } = await import('node:child_process');
    const gitignore = fs.readFileSync(path.resolve(process.cwd(), '.gitignore'), 'utf8');
    assert.match(gitignore, /^backups\/$/m);

    const dbPath = makeTempDbPath();
    initDatabase(dbPath);
    const admin = createServerAdmin({
      email: 'backup.admin@eventify.ls',
      password: 'BackupAdminPassword123!',
      fullName: 'Backup Admin',
    });

    // Insert an extra record in active WAL mode without explicit TRUNCATE checkpoint
    const attendeeId = generateId('usr');
    db.prepare(
      `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, created_at)
       VALUES (?, 'WAL Attendee', 'wal.attendee@eventify.ls', ?, 'attendee', 'none', ?)`
    ).run(attendeeId, hashPassword('WalAttendee123!'), new Date().toISOString());

    const backupDir = path.join(path.dirname(dbPath), 'backups');
    const backup = createConsistentSqliteBackup(dbPath, backupDir);
    assert.equal(backup.integrityCheck, 'ok');
    assert.equal(backup.tableCounts.profiles, 2);
    assert.equal(backup.tableCounts.admin_audit_log, 1);

    const stat = fs.statSync(backup.backupPath);
    assert.equal(stat.mode & 0o777, 0o600);

    const dryRun = spawnSync(
      process.execPath,
      ['server/migrate-sqlite-to-pg.ts', '--dry-run', '--sqlite-path', dbPath],
      { encoding: 'utf8' }
    );
    assert.equal(dryRun.status, 0, dryRun.stderr);
    const parsed = JSON.parse(dryRun.stdout) as {
      ok: boolean;
      mode: string;
      integrityCheck: string;
      totalRows: number;
      tableCounts: Record<string, number>;
    };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.mode, 'dry-run');
    assert.equal(parsed.integrityCheck, 'ok');
    assert.equal(parsed.tableCounts.profiles, 2);

    // Original source database remains untouched
    const origCount = (db.prepare('SELECT COUNT(*) as c FROM profiles').get() as { c: number }).c;
    assert.equal(origCount, 2);
    assert.ok(admin.adminId);

    // Backups and SQLite database paths must never be exposed over HTTP
    const srv = await startTestServer();
    try {
      for (const blockedPath of [
        '/backups/eventify-dev-pre-c1.db',
        '/data/eventify-dev.db',
        '/.env',
        '/server/config.ts',
      ]) {
        const res = await fetch(`${srv.baseUrl}${blockedPath}`);
        assert.equal(res.status, 404, `Expected 404 for ${blockedPath}`);
      }
    } finally {
      await srv.close();
    }
  });

  it('35. verifies simulated PostgreSQL versioned migrations, 19-table schema coverage, error sanitization, conflict abort, and parity', async () => {
    assert.equal(PG_SCHEMA_TABLES.length, 19);
    const v1Sql = PG_MIGRATIONS[0].statements.join('\n');
    for (const tbl of PG_SCHEMA_TABLES) {
      assert.ok(v1Sql.includes(`CREATE TABLE IF NOT EXISTS ${tbl} `), `Missing table ${tbl} in migration v1`);
    }
    assert.equal(PG_MIGRATIONS[1].statements.length, 22);

    // Ensure zero session-scoped advisory locks across Stage C.1 PG modules (PgBouncer safe)
    for (const rel of [
      'server/pg.ts',
      'server/pg-schema.ts',
      'server/pg-store.ts',
      'server/migrate-sqlite-to-pg.ts',
    ]) {
      const code = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
      assert.doesNotMatch(code, /\bpg_(try_)?advisory_lock\s*\(/);
    }

    // Sanitized PG errors never leak secret values or raw messages
    const errInfo = sanitizePgError(
      Object.assign(new Error('duplicate key value violates unique constraint for postgres://secret'), {
        code: '23505',
      })
    );
    assert.equal(errInfo.code, '23505');
    assert.equal(errInfo.category, 'constraint');
    assert.equal(sanitizePgError({ code: '40001' }).category, 'serialization');
    assert.equal(sanitizePgError({ code: '57014' }).category, 'timeout');
    assert.equal(sanitizePgError({ code: 'ECONNREFUSED' }).category, 'connection');

    // Simulated PG database tracking schema_migrations + 19 table counts + primary keys
    const schemaMigrations = new Map<number, { name: string; checksum: string }>();
    const pgRows = new Map<string, Array<Record<string, unknown>>>(
      PG_SCHEMA_TABLES.map((t) => [t, []])
    );
    const txQueries: string[] = [];

    const simTx: PgQueryable = {
      async query(text: string, params: readonly unknown[] = []) {
        txQueries.push(text.trim());
        const sql = text.replace(/\s+/g, ' ').trim();

        if (sql.startsWith('SELECT pg_advisory_xact_lock')) {
          return { rows: [{ pg_advisory_xact_lock: '' }], rowCount: 1 } as never;
        }
        if (sql.startsWith('CREATE TABLE IF NOT EXISTS') || sql.startsWith('CREATE INDEX IF NOT EXISTS')) {
          return { rows: [], rowCount: 0 } as never;
        }
        if (sql.startsWith('INSERT INTO app_settings') && sql.includes('ON CONFLICT (key) DO NOTHING')) {
          const tbl = pgRows.get('app_settings')!;
          if (tbl.length === 0) {
            tbl.push(
              { key: 'service_fee_percent', value: '8' },
              { key: 'service_fee_min', value: '500' },
              { key: 'listing_fee', value: '10000' },
              { key: 'boost_fee', value: '15000' },
              { key: 'reservation_minutes', value: '5' },
              { key: 'payout_hold_hours', value: '48' }
            );
          }
          return { rows: [], rowCount: 6 } as never;
        }
        if (sql.startsWith('SELECT version, checksum FROM schema_migrations')) {
          const rows = Array.from(schemaMigrations.entries()).map(([version, v]) => ({
            version,
            checksum: v.checksum,
          }));
          return { rows, rowCount: rows.length } as never;
        }
        if (sql.startsWith('INSERT INTO schema_migrations')) {
          schemaMigrations.set(Number(params[0]), {
            name: String(params[1]),
            checksum: String(params[2]),
          });
          return { rows: [], rowCount: 1 } as never;
        }

        const countMatch = sql.match(/^SELECT COUNT\(\*\)::text AS c FROM "([^"]+)"$/);
        if (countMatch) {
          const count = (pgRows.get(countMatch[1]) || []).length;
          return { rows: [{ c: String(count) }], rowCount: 1 } as never;
        }
        // detectPgConflicts SELECT <pk> FROM "<table>"
        const selectPkMatch = sql.match(/^SELECT (.+) FROM "([^"]+)"$/);
        if (selectPkMatch) {
          const cols = selectPkMatch[1].split(',').map((c) => c.trim());
          const tblName = selectPkMatch[2];
          const rows = (pgRows.get(tblName) || []).map((r) => {
            const out: Record<string, unknown> = {};
            for (const c of cols) out[c] = r[c];
            return out;
          });
          return { rows, rowCount: rows.length } as never;
        }
        if (sql === 'SELECT value FROM app_settings WHERE key = $1') {
          const found = (pgRows.get('app_settings') || []).find((r) => r.key === params[0]);
          return { rows: found ? [{ value: found.value }] : [], rowCount: found ? 1 : 0 } as never;
        }
        const insertMatch = sql.match(/^INSERT INTO "([^"]+)" \(([^)]+)\) VALUES \(([^)]+)\)(.*)$/);
        if (insertMatch) {
          const tblName = insertMatch[1];
          const cols = insertMatch[2].split(',').map((c) => c.replace(/"/g, '').trim());
          const rec: Record<string, unknown> = {};
          cols.forEach((c, idx) => {
            rec[c] = params[idx];
          });
          const arr = pgRows.get(tblName)!;
          if (tblName === 'app_settings' && sql.includes('ON CONFLICT ("key") DO UPDATE')) {
            const idx = arr.findIndex((r) => r.key === rec.key);
            if (idx >= 0) arr[idx] = rec;
            else arr.push(rec);
          } else {
            arr.push(rec);
          }
          return { rows: [], rowCount: 1 } as never;
        }
        throw new Error(`Unexpected simulated SQL: ${sql}`);
      },
    };

    const runInSimTx = async <T>(fn: (tx: PgQueryable) => Promise<T>) => fn(simTx);

    const mig1 = await runPgMigrations(runInSimTx);
    assert.deepEqual(mig1.applied, [1, 2]);
    assert.equal(mig1.currentVersion, 2);
    assert.ok(txQueries.some((q) => q.includes('pg_advisory_xact_lock')));

    // Idempotent second run
    const mig2 = await runPgMigrations(runInSimTx);
    assert.deepEqual(mig2.applied, []);

    // Tampered migration checksum rejects startup
    const savedV1 = schemaMigrations.get(1)!;
    schemaMigrations.set(1, { name: savedV1.name, checksum: 'tampered-checksum' });
    await assert.rejects(() => runPgMigrations(runInSimTx), /checksum mismatch/);
    schemaMigrations.set(1, savedV1);

    // Transactional import from SQLite + parity check
    const dbPath = makeTempDbPath();
    initDatabase(dbPath);
    createServerAdmin({
      email: 'mig.admin@eventify.ls',
      password: 'MigrationAdminPass123!',
    });
    const sourceInspect = inspectSqliteSource(dbPath);
    assert.equal(sourceInspect.plan.tableCounts.profiles, 1);

    const applied = await runSqliteToPgMigration({
      sqlitePath: dbPath,
      dryRun: false,
      runInTx: runInSimTx,
    });
    assert.equal(applied.parity?.matched, true);
    assert.equal(applied.insertedCounts.profiles, 1);
    assert.equal(pgRows.get('profiles')![0].is_suspended, false);

    // Conflict detection aborts cleanly without overwriting target row
    const originalEmail = pgRows.get('profiles')![0].email;
    await assert.rejects(
      () =>
        runSqliteToPgMigration({
          sqlitePath: dbPath,
          dryRun: false,
          runInTx: runInSimTx,
        }),
      /Migration aborted due to existing conflicting PostgreSQL records: profiles/
    );
    assert.equal(pgRows.get('profiles')!.length, 1);
    assert.equal(pgRows.get('profiles')![0].email, originalEmail);
  });

  it('36. verifies simulated PostgreSQL store concurrency, QR host/gate authorization, password reset, payments, bootstrap, and lease reconciliation', async () => {
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    const pastIso = new Date(Date.now() - 10_000).toISOString();

    const state = {
      settings: new Map<string, string>([
        ['service_fee_percent', '8'],
        ['service_fee_min', '500'],
        ['listing_fee', '10000'],
        ['boost_fee', '15000'],
        ['reservation_minutes', '5'],
        ['payout_hold_hours', '48'],
      ]),
      profiles: new Map<string, Record<string, unknown>>([
        [
          'usr_host_1',
          {
            id: 'usr_host_1',
            full_name: 'Thabo Host',
            email: 'thabo@eventify.ls',
            password_hash: hashPassword('HostPass123!'),
            role: 'host',
            host_status: 'approved',
            is_suspended: false,
          },
        ],
        [
          'usr_att_1',
          {
            id: 'usr_att_1',
            full_name: 'Lineo Attendee',
            email: 'lineo@eventify.ls',
            password_hash: hashPassword('AttendeePass123!'),
            role: 'attendee',
            host_status: 'none',
            is_suspended: false,
          },
        ],
      ]),
      sessions: new Map<string, { token_hash: string; user_id: string }>([
        ['sess_att_hash', { token_hash: 'sess_att_hash', user_id: 'usr_att_1' }],
      ]),
      events: new Map<string, Record<string, unknown>>([
        [
          'evt_1',
          {
            id: 'evt_1',
            host_id: 'usr_host_1',
            status: 'live',
            manual_payment_enabled: false,
            reentry_allowed: false,
            listing_fee_waived: true,
            listing_fee_paid: false,
            ends_at: futureIso,
          },
        ],
        [
          'evt_ended',
          {
            id: 'evt_ended',
            host_id: 'usr_host_1',
            status: 'live',
            manual_payment_enabled: false,
            reentry_allowed: false,
            listing_fee_waived: true,
            listing_fee_paid: false,
            ends_at: new Date(Date.now() - 72 * 3600_000).toISOString(),
          },
        ],
      ]),
      ticketTypes: new Map<string, Record<string, unknown>>([
        [
          'tt_free',
          {
            id: 'tt_free',
            event_id: 'evt_1',
            name: 'Free Pass',
            price_lsl: 0,
            quantity_total: 2,
            sales_end_at: futureIso,
          },
        ],
      ]),
      orders: new Map<string, Record<string, unknown>>([
        [
          'ord_paid_ended',
          {
            id: 'ord_paid_ended',
            order_ref: 'ELORD-ENDED1',
            buyer_id: 'usr_att_1',
            event_id: 'evt_ended',
            order_kind: 'ticket',
            subtotal: 12000,
            service_fee: 1000,
            total: 13000,
            provider: 'mpesa',
            provider_reference: 'REF-ENDED-1',
            status: 'paid',
            items_json: '[]',
          },
        ],
      ]),
      reservations: new Map<string, Record<string, unknown>>([
        [
          'res_stale',
          {
            id: 'res_stale',
            order_id: 'ord_stale',
            ticket_type_id: 'tt_free',
            quantity: 1,
            expires_at: pastIso,
          },
        ],
      ]),
      tickets: new Map<string, Record<string, unknown>>(),
      checkinLog: [] as Array<Record<string, unknown>>,
      paymentEvents: [] as Array<Record<string, unknown>>,
      payouts: new Map<string, Record<string, unknown>>(),
      adminBootstrapState: new Map<number, Record<string, unknown>>(),
      adminAuditLog: [] as Array<Record<string, unknown>>,
      resetTokens: new Map<string, Record<string, unknown>>(),
    };
    state.orders.set('ord_stale', {
      id: 'ord_stale',
      order_ref: 'ELORD-STALE',
      buyer_id: 'usr_att_1',
      event_id: 'evt_1',
      order_kind: 'ticket',
      subtotal: 0,
      service_fee: 0,
      total: 0,
      provider: 'mpesa',
      provider_reference: 'REF-STALE',
      status: 'pending',
      items_json: '[]',
    });

    const simPool = {
      async query(text: string, params: readonly unknown[] = []) {
        const sql = text.replace(/\s+/g, ' ').trim();
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
          return { rows: [], rowCount: 0 };
        }
        if (sql === 'SELECT key, value FROM app_settings') {
          return {
            rows: Array.from(state.settings.entries()).map(([key, value]) => ({ key, value })),
            rowCount: state.settings.size,
          };
        }
        if (
          sql.startsWith('SELECT id, title, status, manual_payment_enabled FROM events') ||
          sql.startsWith('SELECT id, status, manual_payment_enabled FROM events')
        ) {
          const ev = state.events.get(String(params[0]));
          return { rows: ev && ev.status === 'live' ? [ev] : [], rowCount: ev && ev.status === 'live' ? 1 : 0 };
        }
        if (sql.startsWith('SELECT id, name, price_lsl, quantity_total, sales_end_at FROM ticket_types')) {
          const ids = params[1] as string[];
          const rows = Array.from(state.ticketTypes.values())
            .filter((tt) => tt.event_id === params[0] && ids.includes(String(tt.id)))
            .sort((a, b) => String(a.id).localeCompare(String(b.id)));
          return { rows, rowCount: rows.length };
        }
        if (sql.startsWith('SELECT COUNT(*)::text AS c FROM tickets WHERE ticket_type_id')) {
          const c = Array.from(state.tickets.values()).filter(
            (t) => t.ticket_type_id === params[0] && ['valid', 'checked_in'].includes(String(t.status))
          ).length;
          return { rows: [{ c: String(c) }], rowCount: 1 };
        }
        if (sql.startsWith('SELECT COALESCE(SUM(quantity), 0)::text AS c FROM reservations')) {
          const c = Array.from(state.reservations.values())
            .filter((r) => r.ticket_type_id === params[0] && String(r.expires_at) > String(params[1]))
            .reduce((acc, r) => acc + Number(r.quantity), 0);
          return { rows: [{ c: String(c) }], rowCount: 1 };
        }
        if (sql.startsWith('INSERT INTO orders')) {
          state.orders.set(String(params[0]), {
            id: params[0],
            order_ref: params[1],
            buyer_id: params[2],
            event_id: params[3],
            order_kind: 'ticket',
            subtotal: params[4],
            service_fee: params[5],
            total: params[6],
            provider: params[7],
            provider_reference: params[8],
            status: 'pending',
            mobile_number: params[9],
            items_json: params[10],
            manual_tx_ref: params[11],
            created_at: params[12],
          });
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('INSERT INTO reservations')) {
          state.reservations.set(String(params[0]), {
            id: params[0],
            order_id: params[1],
            ticket_type_id: params[2],
            quantity: params[3],
            expires_at: params[4],
          });
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('SELECT id, order_ref, buyer_id, event_id, order_kind, total, status, items_json FROM orders WHERE provider_reference')) {
          const ord = Array.from(state.orders.values()).find((o) => o.provider_reference === params[0]);
          return { rows: ord ? [ord] : [], rowCount: ord ? 1 : 0 };
        }
        if (sql.startsWith('INSERT INTO payment_events')) {
          state.paymentEvents.push({ id: params[0], order_id: params[1], raw: params[2], received_at: params[3] });
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith("UPDATE orders SET status = 'paid'")) {
          const ord = state.orders.get(String(params[1]));
          if (ord && ord.status !== 'paid' && ord.status !== 'refunded') {
            ord.status = 'paid';
            ord.paid_at = params[0];
            return { rows: [{ id: ord.id }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        if (sql.startsWith('SELECT 1 FROM tickets WHERE reference_code')) {
          const dup = Array.from(state.tickets.values()).some((t) => t.reference_code === params[0]);
          return { rows: dup ? [{ '?column?': 1 }] : [], rowCount: dup ? 1 : 0 };
        }
        if (sql.startsWith('INSERT INTO tickets')) {
          state.tickets.set(String(params[0]), {
            id: params[0],
            order_id: params[1],
            event_id: params[2],
            ticket_type_id: params[3],
            holder_name: params[4],
            reference_code: params[5],
            token_hash: params[6],
            qr_token: params[7],
            status: 'valid',
            checked_in_at: null,
            checked_in_gate: null,
            created_at: params[8],
          });
          return { rows: [], rowCount: 1 };
        }
        if (sql === 'DELETE FROM reservations WHERE order_id = $1') {
          for (const [k, v] of state.reservations.entries()) {
            if (v.order_id === params[0]) state.reservations.delete(k);
          }
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('SELECT t.id, t.event_id, t.status AS ticket_status')) {
          const t = state.tickets.get(String(params[0]));
          if (!t) return { rows: [], rowCount: 0 };
          const ev = state.events.get(String(t.event_id))!;
          const ord = state.orders.get(String(t.order_id))!;
          return {
            rows: [
              {
                id: t.id,
                event_id: t.event_id,
                ticket_status: t.status,
                host_id: ev.host_id,
                reentry_allowed: ev.reentry_allowed,
                order_status: ord.status,
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.startsWith("UPDATE tickets SET status = 'checked_in'") && sql.includes('WHERE id = $3 AND status =')) {
          const t = state.tickets.get(String(params[2]));
          if (t && t.status === 'valid') {
            t.status = 'checked_in';
            t.checked_in_at = params[0];
            t.checked_in_gate = params[1];
            return { rows: [{ id: t.id }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        if (sql.startsWith("UPDATE tickets SET status = 'checked_in'") && sql.includes('WHERE id = $3 AND event_id = $4')) {
          const t = state.tickets.get(String(params[2]));
          if (t && t.event_id === params[3] && t.status === 'valid') {
            t.status = 'checked_in';
            t.checked_in_at = params[0];
            t.checked_in_gate = params[1];
            return { rows: [{ id: t.id }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        if (sql === 'SELECT id, reentry_allowed FROM events WHERE id = $1') {
          const ev = state.events.get(String(params[0]));
          return { rows: ev ? [{ id: ev.id, reentry_allowed: ev.reentry_allowed }] : [], rowCount: ev ? 1 : 0 };
        }
        if (sql.startsWith('SELECT t.id, t.event_id, t.holder_name, t.reference_code, t.status, t.checked_in_at')) {
          const matchQr = sql.includes('WHERE t.token_hash = $1');
          const t = Array.from(state.tickets.values()).find((row) =>
            matchQr
              ? row.token_hash === params[0]
              : String(row.reference_code).toUpperCase() === String(params[0])
          );
          if (!t) return { rows: [], rowCount: 0 };
          const tt = state.ticketTypes.get(String(t.ticket_type_id))!;
          return { rows: [{ ...t, ticket_type_name: tt.name }], rowCount: 1 };
        }
        if (sql.startsWith('SELECT id, status FROM tickets WHERE event_id = $1 AND UPPER(reference_code) = $2')) {
          const t = Array.from(state.tickets.values()).find(
            (row) => row.event_id === params[0] && String(row.reference_code).toUpperCase() === String(params[1])
          );
          return { rows: t ? [{ id: t.id, status: t.status }] : [], rowCount: t ? 1 : 0 };
        }
        if (sql.startsWith('INSERT INTO checkin_log')) {
          state.checkinLog.push({ id: params[0], ticket_id: params[1], event_id: params[2], action: params[3] });
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('SELECT prt.id, prt.user_id, prt.expires_at, prt.used_at')) {
          const rt = Array.from(state.resetTokens.values()).find((r) => r.token_hash === params[0]);
          if (!rt) return { rows: [], rowCount: 0 };
          const p = state.profiles.get(String(rt.user_id))!;
          return {
            rows: [{ ...rt, role: p.role, is_suspended: p.is_suspended }],
            rowCount: 1,
          };
        }
        if (sql.startsWith('UPDATE password_reset_tokens SET used_at = $1 WHERE id = $2 AND used_at IS NULL AND expires_at > $1')) {
          const rt = state.resetTokens.get(String(params[1]));
          if (rt && rt.used_at === null && String(rt.expires_at) > String(params[0])) {
            rt.used_at = params[0];
            return { rows: [{ id: rt.id }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        if (sql.startsWith('UPDATE password_reset_tokens SET used_at = $1 WHERE id = $2')) {
          const rt = state.resetTokens.get(String(params[1]));
          if (rt && rt.used_at === null) rt.used_at = params[0];
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('UPDATE password_reset_tokens SET used_at = $1 WHERE user_id = $2')) {
          for (const rt of state.resetTokens.values()) {
            if (rt.user_id === params[1] && rt.used_at === null) rt.used_at = params[0];
          }
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('UPDATE profiles SET password_hash = $1 WHERE id = $2')) {
          const p = state.profiles.get(String(params[1]))!;
          p.password_hash = params[0];
          return { rows: [], rowCount: 1 };
        }
        if (sql === 'DELETE FROM sessions WHERE user_id = $1') {
          for (const [k, s] of state.sessions.entries()) {
            if (s.user_id === params[0]) state.sessions.delete(k);
          }
          return { rows: [], rowCount: 1 };
        }
        if (sql === 'SELECT id FROM admin_bootstrap_state WHERE id = 1 FOR UPDATE') {
          return { rows: Array.from(state.adminBootstrapState.values()), rowCount: state.adminBootstrapState.size };
        }
        if (sql === "SELECT id FROM profiles WHERE role = 'admin' LIMIT 1 FOR UPDATE") {
          const adm = Array.from(state.profiles.values()).find((p) => p.role === 'admin');
          return { rows: adm ? [{ id: adm.id }] : [], rowCount: adm ? 1 : 0 };
        }
        if (sql === 'SELECT id FROM profiles WHERE email = $1 FOR UPDATE' || sql === 'SELECT id, role FROM profiles WHERE email = $1 FOR UPDATE') {
          const p = Array.from(state.profiles.values()).find((x) => x.email === params[0]);
          return { rows: p ? [{ id: p.id, role: p.role }] : [], rowCount: p ? 1 : 0 };
        }
        if (sql.startsWith('INSERT INTO profiles')) {
          state.profiles.set(String(params[0]), {
            id: params[0],
            full_name: params[1],
            email: params[2],
            password_hash: params[3],
            role: 'admin',
            host_status: 'approved',
            is_suspended: false,
          });
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('INSERT INTO admin_bootstrap_state')) {
          if (state.adminBootstrapState.has(1)) return { rows: [], rowCount: 0 };
          state.adminBootstrapState.set(1, { id: 1, consumed_at: params[0], admin_id: params[1] });
          return { rows: [{ id: 1 }], rowCount: 1 };
        }
        if (sql.startsWith('INSERT INTO admin_audit_log')) {
          state.adminAuditLog.push({ id: params[0], admin_id: params[1], action: params[2] });
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE')) {
          const key = String(params[0]);
          const leaseUntil = String(params[1]);
          const nowCheck = String(params[2]);
          const existing = state.settings.get(key);
          if (!existing || existing <= nowCheck) {
            state.settings.set(key, leaseUntil);
            return { rows: [{ key }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        if (sql.startsWith('SELECT id, order_id FROM reservations WHERE expires_at < $1')) {
          const expired = Array.from(state.reservations.values()).filter(
            (r) => String(r.expires_at) < String(params[0])
          );
          return { rows: expired.map((r) => ({ id: r.id, order_id: r.order_id })), rowCount: expired.length };
        }
        if (sql.startsWith("UPDATE orders SET status = 'failed' WHERE id = ANY")) {
          const ids = params[0] as string[];
          for (const id of ids) {
            const o = state.orders.get(id);
            if (o && o.status === 'pending') o.status = 'failed';
          }
          return { rows: [], rowCount: 1 };
        }
        if (sql === 'DELETE FROM reservations WHERE id = ANY($1::text[])') {
          for (const id of params[0] as string[]) state.reservations.delete(id);
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('SELECT id, host_id, status, listing_fee_waived, listing_fee_paid FROM events')) {
          const ended = Array.from(state.events.values()).filter(
            (e) => ['live', 'ended'].includes(String(e.status)) && String(e.ends_at) < String(params[0])
          );
          return { rows: ended, rowCount: ended.length };
        }
        if (sql === "UPDATE events SET status = 'ended' WHERE id = $1") {
          const ev = state.events.get(String(params[0]));
          if (ev) ev.status = 'ended';
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('SELECT COALESCE(SUM(subtotal), 0)::text AS gross')) {
          const paid = Array.from(state.orders.values()).filter(
            (o) => o.event_id === params[0] && o.order_kind === 'ticket' && o.status === 'paid'
          );
          const gross = paid.reduce((s, o) => s + Number(o.subtotal), 0);
          const fees = paid.reduce((s, o) => s + Number(o.service_fee), 0);
          return { rows: [{ gross: String(gross), fees: String(fees) }], rowCount: 1 };
        }
        if (sql.startsWith('INSERT INTO payouts')) {
          if (!state.payouts.has(String(params[2]))) {
            state.payouts.set(String(params[2]), { id: params[0], event_id: params[2], net: params[6] });
            return { rows: [{ id: params[0] }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        throw new Error(`Unhandled simulated pg query: ${sql}`);
      },
      async connect() {
        return {
          query: simPool.query,
          release() {},
        };
      },
    };
    setPgPoolForTests(simPool as never);

    // 1. Concurrent-safe ticket reservation & oversell prevention
    const ord1 = await pgReserveTicketsForOrder({
      buyerId: 'usr_att_1',
      buyerFullName: 'Lineo Attendee',
      eventId: 'evt_1',
      provider: 'mpesa',
      mobileNumber: '',
      manualTxRef: '',
      items: [{ ticketTypeId: 'tt_free', holderNames: ['Lineo One', 'Lineo Two'] }],
    });
    assert.equal(ord1.total, 0);

    await assert.rejects(
      () =>
        pgReserveTicketsForOrder({
          buyerId: 'usr_att_1',
          buyerFullName: 'Lineo Attendee',
          eventId: 'evt_1',
          provider: 'mpesa',
          mobileNumber: '',
          manualTxRef: '',
          items: [{ ticketTypeId: 'tt_free', holderNames: ['Overflow'] }],
        }),
      (err: unknown) => err instanceof StoreError && err.status === 400 && /Only 0 tickets remaining/.test(err.message)
    );

    // 2. Payment idempotency finalization (first issues 2 tickets, replay is no-op)
    const ordRow = state.orders.get(ord1.orderId)!;
    const fin1 = await pgFinalizeOrderFromProvider({
      providerReference: String(ordRow.provider_reference),
      status: 'paid',
      amountCents: 0,
      currency: 'LSL',
      rawPayload: { tx: 'ok' },
    });
    assert.equal(fin1.alreadyProcessed, false);
    assert.equal(state.tickets.size, 2);

    const finReplay = await pgFinalizeOrderFromProvider({
      providerReference: String(ordRow.provider_reference),
      status: 'paid',
      amountCents: 0,
      currency: 'LSL',
      rawPayload: { tx: 'replay' },
    });
    assert.equal(finReplay.alreadyProcessed, true);
    assert.equal(state.tickets.size, 2);

    // 3. Verified host check-in + duplicate prevention + cross-host block; gate scan wrong-event block + offline sync duplicate flag
    const [tkt1, tkt2] = Array.from(state.tickets.values());
    await assert.rejects(
      () =>
        pgHostCheckinTicket({
          actorId: 'usr_att_1',
          actorRole: 'attendee',
          actorHostStatus: 'none',
          ticketId: String(tkt1.id),
          action: 'checkin',
          gateLabel: 'Host Door',
        }),
      (err: unknown) => err instanceof StoreError && err.status === 403
    );

    const hostOk = await pgHostCheckinTicket({
      actorId: 'usr_host_1',
      actorRole: 'host',
      actorHostStatus: 'approved',
      ticketId: String(tkt1.id),
      action: 'checkin',
      gateLabel: 'Host Door',
    });
    assert.equal(hostOk.status, 'checked_in');

    await assert.rejects(
      () =>
        pgHostCheckinTicket({
          actorId: 'usr_host_1',
          actorRole: 'host',
          actorHostStatus: 'approved',
          ticketId: String(tkt1.id),
          action: 'checkin',
          gateLabel: 'Host Door',
        }),
      (err: unknown) => err instanceof StoreError && err.status === 409
    );

    const gateWrongEvent = await pgGateScanTicket({
      assignedEventId: 'evt_ended',
      qrTokenRaw: String(tkt2.qr_token),
      gateLabel: 'South Gate',
    });
    assert.equal(gateWrongEvent.result, 'invalid');
    assert.equal(gateWrongEvent.reason, 'Wrong event');

    const gateOk = await pgGateScanTicket({
      assignedEventId: 'evt_1',
      qrTokenRaw: String(tkt2.qr_token),
      gateLabel: 'Main Gate',
    });
    assert.equal(gateOk.result, 'valid');

    const syncRes = await pgSyncOfflineGateScans({
      assignedEventId: 'evt_1',
      scans: [
        {
          referenceCode: String(tkt2.reference_code),
          action: 'checkin',
          gateLabel: 'Offline Back Gate',
          at: nowIso,
        },
      ],
    });
    assert.equal(syncRes.synced, 1);
    assert.equal(syncRes.duplicates, 1);

    // 4. Admin bootstrap + CLI admin creation + reset token admin protection & session revocation
    process.env.ADMIN_BOOTSTRAP_ENABLED = 'true';
    process.env.ADMIN_BOOTSTRAP_EMAIL = 'pg.admin@eventify.ls';
    process.env.ADMIN_BOOTSTRAP_PASSWORD = 'PgAdminBootstrap123!';
    const bootRes = await pgBootstrapFirstAdmin();
    assert.equal(bootRes.created, true);
    const bootAgain = await pgBootstrapFirstAdmin();
    assert.equal(bootAgain.reason, 'already_consumed');

    const cliAdmin = await pgCreateOrRotateServerAdmin({
      email: 'cli.pg@eventify.ls',
      password: 'CliPgPassword123!',
    });
    assert.equal(cliAdmin.updated, false);

    state.resetTokens.set('rt_admin', {
      id: 'rt_admin',
      user_id: bootRes.adminId,
      token_hash: sha256('admin-token'),
      expires_at: futureIso,
      used_at: null,
    });
    await assert.rejects(
      () =>
        pgConsumePasswordResetToken({
          rawToken: 'admin-token',
          newPassword: 'NewPassword123!',
          confirmPassword: 'NewPassword123!',
        }),
      (err: unknown) => err instanceof StoreError && err.status === 403
    );

    state.resetTokens.set('rt_att', {
      id: 'rt_att',
      user_id: 'usr_att_1',
      token_hash: sha256('att-token'),
      expires_at: futureIso,
      used_at: null,
    });
    await pgConsumePasswordResetToken({
      rawToken: 'att-token',
      newPassword: 'UpdatedAttendee123!',
      confirmPassword: 'UpdatedAttendee123!',
    });
    assert.equal(state.sessions.size, 0);
    await assert.rejects(
      () =>
        pgConsumePasswordResetToken({
          rawToken: 'att-token',
          newPassword: 'SecondTryPass123!',
          confirmPassword: 'SecondTryPass123!',
        }),
      (err: unknown) => err instanceof StoreError && err.status === 400
    );

    // 5. Table-lease background reconciliation without session advisory locks
    const tick1 = await pgRunReconciliationTick(60_000);
    assert.equal(tick1.acquiredLease, true);
    assert.equal(tick1.expiredReservations, 1);
    assert.equal(tick1.createdPayouts, 1);
    assert.equal(state.orders.get('ord_stale')?.status, 'failed');

    const tick2 = await pgRunReconciliationTick(60_000);
    assert.equal(tick2.acquiredLease, false);
  });
});
