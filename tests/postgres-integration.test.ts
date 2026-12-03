import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { validatePostgresUrlOrThrow } from '../server/config.ts';
import { hashPassword, sha256 } from '../server/crypto.ts';
import { closeDatabase, db, initDatabase } from '../server/db.ts';
import { runSqliteToPgMigration } from '../server/migrate-sqlite-to-pg.ts';
import {
  closePgPool,
  ensurePgSchemaMigrated,
  initPgPool,
  setPgPoolForTests,
  withPgTransaction,
} from '../server/pg.ts';
import {
  pgConsumePasswordResetToken,
  pgGateScanTicket,
  pgIssuePasswordResetToken,
  pgRegisterAttendee,
  pgReserveTicketsForOrder,
  pgResolveSession,
  pgRunReconciliationTick,
  pgSyncOfflineGateScans,
  StoreError,
} from '../server/pg-store.ts';
import { finalizeOrderFromProviderResultAsync } from '../server/payments.ts';

const NEON_TEST_URL = (process.env.NEON_TEST_DATABASE_URL || '').trim();

function normalizePgIdentity(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port || '5432';
  const dbName = parsed.pathname.replace(/^\/+/, '');
  return `${host}:${port}/${dbName}`;
}

describe(
  'Live PostgreSQL Integration Suite (requires NEON_TEST_DATABASE_URL)',
  { skip: !NEON_TEST_URL ? 'NEON_TEST_DATABASE_URL not set' : false },
  () => {
    const tempDirs: string[] = [];
    const origEnv = {
      DB_DRIVER: process.env.DB_DRIVER,
      DATABASE_URL: process.env.DATABASE_URL,
      EVENTIFY_DB_PATH: process.env.EVENTIFY_DB_PATH,
      PAID_PAYMENTS_ENABLED: process.env.PAID_PAYMENTS_ENABLED,
    };

    after(async () => {
      setPgPoolForTests(null);
      closeDatabase();
      await closePgPool();
      for (const [k, v] of Object.entries(origEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      for (const dir of tempDirs) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('runs migrations, concurrency safety, password reset, offline gate sync, reconciliation lease, and SQLite->PG parity on live PostgreSQL', async () => {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('Refusing to run PostgreSQL integration tests in production.');
      }
      validatePostgresUrlOrThrow(NEON_TEST_URL);

      if (
        origEnv.DATABASE_URL &&
        normalizePgIdentity(NEON_TEST_URL) === normalizePgIdentity(origEnv.DATABASE_URL)
      ) {
        throw new Error(
          'Refusing to run PostgreSQL integration tests: NEON_TEST_DATABASE_URL targets the active DATABASE_URL.'
        );
      }

      process.env.DB_DRIVER = 'postgres';
      process.env.DATABASE_URL = NEON_TEST_URL;
      process.env.PAID_PAYMENTS_ENABLED = 'false';

      const basePool = await initPgPool(NEON_TEST_URL);
      const testSchema = `evt_c2_test_${Date.now()}`;
      await basePool.query(`CREATE SCHEMA IF NOT EXISTS "${testSchema}"`);

      // Pin every pooled connection/query to the isolated ephemeral test schema so public is never touched.
      const schemaPinnedPool = {
        async query<R extends import('pg').QueryResultRow = import('pg').QueryResultRow>(
          text: string,
          params: readonly unknown[] = []
        ) {
          const client = await basePool.connect();
          try {
            await client.query(`SET search_path TO "${testSchema}"`);
            return await client.query<R>(text, [...params]);
          } finally {
            client.release();
          }
        },
        async connect() {
          const client = await basePool.connect();
          try {
            await client.query(`SET search_path TO "${testSchema}"`);
            return client;
          } catch (err) {
            client.release();
            throw err;
          }
        },
        async end() {},
      };
      setPgPoolForTests(schemaPinnedPool as unknown as import('pg').Pool);

      try {
        const schemaCheck = await withPgTransaction((tx) =>
          tx.query<{ s: string }>('SELECT current_schema() AS s')
        );
        assert.equal(
          schemaCheck.rows[0]?.s,
          testSchema,
          'Refusing to proceed: isolated PostgreSQL test schema could not be enforced.'
        );

        await ensurePgSchemaMigrated();

        const host = await pgRegisterAttendee({
          fullName: 'Live PG Host',
          email: `host.${Date.now()}@eventify.ls`,
          password: 'HostPgPassword123!',
          mobileNumber: '5800 1111',
        });
        await schemaPinnedPool.query(
          "UPDATE profiles SET role = 'host', host_status = 'approved' WHERE id = $1",
          [host.user.id]
        );

        const buyer = await pgRegisterAttendee({
          fullName: 'Live PG Buyer',
          email: `buyer.${Date.now()}@eventify.ls`,
          password: 'BuyerPgPassword123!',
          mobileNumber: '5900 2222',
        });

        const startsAt = new Date(Date.now() + 3600_000).toISOString();
        const endsAt = new Date(Date.now() + 7200_000).toISOString();
        const eventId = `evt_live_${Date.now()}`;
        const ttId = `tt_live_${Date.now()}`;

        await schemaPinnedPool.query(
          `INSERT INTO events (id, event_code, host_id, title, description, category, venue_name, town, poster_url, starts_at, ends_at, status, reentry_allowed)
           VALUES ($1, $2, $3, 'Live PG Show', 'Desc', 'Music', 'Setsoto', 'Maseru', 'https://example.com/p.jpg', $4, $5, 'live', FALSE)`,
          [eventId, `PG${Date.now().toString().slice(-4)}`, host.user.id, startsAt, endsAt]
        );
        await schemaPinnedPool.query(
          `INSERT INTO ticket_types (id, event_id, name, price_lsl, quantity_total, sales_end_at)
           VALUES ($1, $2, 'Free Entry', 0, 1, $3)`,
          [ttId, eventId, endsAt]
        );

        // Concurrent oversell protection
        const [r1, r2] = await Promise.allSettled([
          pgReserveTicketsForOrder({
            buyerId: buyer.user.id,
            buyerFullName: buyer.user.full_name,
            eventId,
            provider: 'mpesa',
            mobileNumber: '',
            manualTxRef: '',
            items: [{ ticketTypeId: ttId, holderNames: ['Concurrent A'] }],
          }),
          pgReserveTicketsForOrder({
            buyerId: buyer.user.id,
            buyerFullName: buyer.user.full_name,
            eventId,
            provider: 'mpesa',
            mobileNumber: '',
            manualTxRef: '',
            items: [{ ticketTypeId: ttId, holderNames: ['Concurrent B'] }],
          }),
        ]);
        const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
        const rejected = [r1, r2].filter((r) => r.status === 'rejected');
        assert.equal(fulfilled.length, 1);
        assert.equal(rejected.length, 1);

        const wonOrder = (fulfilled[0] as PromiseFulfilledResult<{ providerReference: string }>).value;
        await finalizeOrderFromProviderResultAsync({
          providerReference: wonOrder.providerReference,
          status: 'paid',
          amountCents: 0,
          currency: 'LSL',
          rawPayload: { liveTest: true },
        });

        const tktRes = await schemaPinnedPool.query<{
          id: string;
          reference_code: string;
          qr_token: string;
        }>('SELECT id, reference_code, qr_token FROM tickets WHERE event_id = $1', [eventId]);
        const ticket = tktRes.rows[0];

        // Concurrent duplicate gate check-in blocking
        const [g1, g2] = await Promise.all([
          pgGateScanTicket({
            assignedEventId: eventId,
            qrTokenRaw: ticket.qr_token,
            gateLabel: 'Gate 1',
          }),
          pgGateScanTicket({
            assignedEventId: eventId,
            qrTokenRaw: ticket.qr_token,
            gateLabel: 'Gate 2',
          }),
        ]);
        assert.equal([g1, g2].filter((g) => g.result === 'valid').length, 1);
        assert.equal([g1, g2].filter((g) => g.result === 'invalid').length, 1);

        // Offline sync detects duplicate check-in
        const syncRes = await pgSyncOfflineGateScans({
          assignedEventId: eventId,
          scans: [
            {
              referenceCode: ticket.reference_code,
              action: 'checkin',
              gateLabel: 'Offline',
              at: new Date().toISOString(),
            },
          ],
        });
        assert.equal(syncRes.synced, 1);
        assert.equal(syncRes.duplicates, 1);

        // Password reset revokes active session
        const issued = await pgIssuePasswordResetToken({
          email: buyer.user.email,
          ipAddress: '127.0.0.1',
        });
        assert.equal(issued.outcome, 'issued');
        if (issued.outcome === 'issued') {
          await pgConsumePasswordResetToken({
            rawToken: issued.rawToken,
            newPassword: 'NewLivePgPassword123!',
            confirmPassword: 'NewLivePgPassword123!',
          });
        }
        assert.equal(await pgResolveSession(buyer.token), undefined);

        // Conditional reconciliation lease
        const tick1 = await pgRunReconciliationTick(60_000);
        assert.equal(tick1.acquiredLease, true);
        const tick2 = await pgRunReconciliationTick(60_000);
        assert.equal(tick2.acquiredLease, false);

        // Reset clean test schema for isolated temp SQLite -> PostgreSQL migration parity test
        await basePool.query(`DROP SCHEMA IF EXISTS "${testSchema}" CASCADE`);
        await basePool.query(`CREATE SCHEMA "${testSchema}"`);

        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eventify-live-mig-'));
        tempDirs.push(dir);
        const sqlitePath = path.join(dir, 'mig.db');
        const activeDataDir = path.resolve(process.cwd(), 'data');
        assert.ok(
          !path.resolve(sqlitePath).startsWith(activeDataDir + path.sep),
          'SQLite test DB must remain strictly isolated from active data/ directory.'
        );

        process.env.EVENTIFY_DB_PATH = sqlitePath;
        initDatabase(sqlitePath);
        const now = new Date().toISOString();
        db.prepare(
          `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, created_at)
           VALUES ('usr_live_adm', 'Live Admin', 'liveadm@eventify.ls', ?, 'admin', 'approved', ?)`
        ).run(hashPassword('LiveAdminPass123!'), now);
        db.prepare(
          `INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
           VALUES (?, 'usr_live_adm', ?, ?)`
        ).run(sha256('live-sess'), new Date(Date.now() + 3600_000).toISOString(), now);

        const migRes = await runSqliteToPgMigration({
          sqlitePath,
          dryRun: false,
          runInTx: withPgTransaction,
        });
        assert.equal(migRes.parity?.matched, true);
        assert.equal(migRes.parity?.tableCounts.sessions.postgres, 0);
        assert.equal(migRes.insertedCounts.profiles, 1);
      } finally {
        setPgPoolForTests(null);
        await basePool.query(`DROP SCHEMA IF EXISTS "${testSchema}" CASCADE`).catch(() => {});
      }
    });
  }
);

// Keep StoreError imported for static verification
void StoreError;
