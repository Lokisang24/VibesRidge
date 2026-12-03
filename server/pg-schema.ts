import crypto from 'node:crypto';
import type { QueryResult, QueryResultRow } from 'pg';

export interface PgMigration {
  readonly version: number;
  readonly name: string;
  readonly statements: readonly string[];
}

export interface PgQueryable {
  query<T extends QueryResultRow = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[]
  ): Promise<QueryResult<T>>;
}

/**
 * Dependency-ordered list of all 19 VibesRidge application tables.
 */
export const PG_SCHEMA_TABLES = [
  'profiles',
  'sessions',
  'events',
  'ticket_types',
  'orders',
  'reservations',
  'tickets',
  'checkin_log',
  'payouts',
  'reactions',
  'comments',
  'reports',
  'notifications',
  'app_settings',
  'payment_events',
  'email_outbox',
  'admin_audit_log',
  'admin_bootstrap_state',
  'password_reset_tokens',
] as const;

export const PG_MIGRATIONS: readonly PgMigration[] = [
  {
    version: 1,
    name: '001_initial_schema',
    statements: [
      `CREATE TABLE IF NOT EXISTS profiles (
        id TEXT PRIMARY KEY,
        full_name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        mobile_number TEXT NOT NULL DEFAULT '',
        avatar_url TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL DEFAULT 'attendee' CHECK (role IN ('attendee', 'host', 'admin')),
        host_status TEXT NOT NULL DEFAULT 'none' CHECK (host_status IN ('none', 'pending', 'approved', 'rejected')),
        business_name TEXT NOT NULL DEFAULT '',
        id_document_path TEXT NOT NULL DEFAULT '',
        id_document_data TEXT NOT NULL DEFAULT '',
        is_suspended BOOLEAN NOT NULL DEFAULT FALSE,
        consent_accepted_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        event_code TEXT UNIQUE NOT NULL,
        host_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        category TEXT NOT NULL,
        venue_name TEXT NOT NULL,
        town TEXT NOT NULL,
        maps_url TEXT NOT NULL DEFAULT '',
        poster_url TEXT NOT NULL,
        starts_at TIMESTAMPTZ NOT NULL,
        ends_at TIMESTAMPTZ NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending_review', 'live', 'ended', 'cancelled', 'rejected')),
        reentry_allowed BOOLEAN NOT NULL DEFAULT TRUE,
        refund_policy TEXT NOT NULL DEFAULT 'Tickets are non-refundable unless the host cancels the event.',
        is_boosted_until TIMESTAMPTZ,
        manual_payment_enabled BOOLEAN NOT NULL DEFAULT FALSE,
        listing_fee_waived BOOLEAN NOT NULL DEFAULT FALSE,
        listing_fee_paid BOOLEAN NOT NULL DEFAULT FALSE,
        gate_pin_hash TEXT,
        gate_valid_from TIMESTAMPTZ,
        gate_valid_until TIMESTAMPTZ,
        rejection_reason TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS ticket_types (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        price_lsl INTEGER NOT NULL DEFAULT 0 CHECK (price_lsl >= 0),
        quantity_total INTEGER NOT NULL CHECK (quantity_total >= 0),
        sales_end_at TIMESTAMPTZ NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        order_ref TEXT UNIQUE NOT NULL,
        buyer_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        order_kind TEXT NOT NULL DEFAULT 'ticket' CHECK (order_kind IN ('ticket', 'listing_fee', 'boost_fee')),
        subtotal INTEGER NOT NULL CHECK (subtotal >= 0),
        service_fee INTEGER NOT NULL CHECK (service_fee >= 0),
        total INTEGER NOT NULL CHECK (total >= 0),
        provider TEXT NOT NULL,
        provider_reference TEXT UNIQUE NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'failed', 'needs_review', 'refunded', 'pending_manual')),
        mobile_number TEXT NOT NULL,
        items_json TEXT NOT NULL,
        manual_tx_ref TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        paid_at TIMESTAMPTZ
      )`,
      `CREATE TABLE IF NOT EXISTS reservations (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        ticket_type_id TEXT NOT NULL REFERENCES ticket_types(id) ON DELETE CASCADE,
        quantity INTEGER NOT NULL CHECK (quantity > 0),
        expires_at TIMESTAMPTZ NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS tickets (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        ticket_type_id TEXT NOT NULL REFERENCES ticket_types(id) ON DELETE CASCADE,
        holder_name TEXT NOT NULL,
        reference_code TEXT UNIQUE NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        qr_token TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'checked_in', 'void', 'refunded')),
        checked_in_at TIMESTAMPTZ,
        checked_in_gate TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS checkin_log (
        id TEXT PRIMARY KEY,
        ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL,
        event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        action TEXT NOT NULL CHECK (action IN ('checkin', 'reentry', 'rejected')),
        gate_label TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        synced_from_offline BOOLEAN NOT NULL DEFAULT FALSE,
        duplicate_flagged BOOLEAN NOT NULL DEFAULT FALSE
      )`,
      `CREATE TABLE IF NOT EXISTS payouts (
        id TEXT PRIMARY KEY,
        host_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        event_id TEXT UNIQUE NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        gross INTEGER NOT NULL CHECK (gross >= 0),
        service_fees_excluded INTEGER NOT NULL CHECK (service_fees_excluded >= 0),
        listing_fee INTEGER NOT NULL CHECK (listing_fee >= 0),
        net INTEGER NOT NULL CHECK (net >= 0),
        status TEXT NOT NULL DEFAULT 'due' CHECK (status IN ('due', 'paid')),
        paid_reference TEXT NOT NULL DEFAULT '',
        paid_at TIMESTAMPTZ,
        paid_by TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS reactions (
        user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        type TEXT NOT NULL CHECK (type IN ('like', 'going')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, event_id, type)
      )`,
      `CREATE TABLE IF NOT EXISTS comments (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'visible' CHECK (status IN ('visible', 'hidden')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS reports (
        id TEXT PRIMARY KEY,
        reporter_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        target_type TEXT NOT NULL CHECK (target_type IN ('event', 'comment')),
        target_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        message TEXT NOT NULL,
        link TEXT NOT NULL DEFAULT '',
        read_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS payment_events (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        raw_provider_payload TEXT NOT NULL,
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS email_outbox (
        id TEXT PRIMARY KEY,
        recipient_email TEXT NOT NULL,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS admin_audit_log (
        id TEXT PRIMARY KEY,
        admin_id TEXT,
        action TEXT NOT NULL,
        target_type TEXT NOT NULL DEFAULT '',
        target_id TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        ip_address TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS admin_bootstrap_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        consumed_at TIMESTAMPTZ NOT NULL,
        admin_id TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        token_hash TEXT UNIQUE NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        used_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        requested_ip TEXT NOT NULL DEFAULT ''
      )`,
      `INSERT INTO app_settings (key, value) VALUES
        ('service_fee_percent', '8'),
        ('service_fee_min', '500'),
        ('listing_fee', '10000'),
        ('boost_fee', '15000'),
        ('reservation_minutes', '5'),
        ('payout_hold_hours', '48')
      ON CONFLICT (key) DO NOTHING`,
    ],
  },
  {
    version: 2,
    name: '002_performance_indexes',
    statements: [
      'CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions (user_id)',
      'CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions (expires_at)',
      'CREATE INDEX IF NOT EXISTS idx_events_status_ends_at ON events (status, ends_at)',
      'CREATE INDEX IF NOT EXISTS idx_events_host_id ON events (host_id)',
      'CREATE INDEX IF NOT EXISTS idx_ticket_types_event_id ON ticket_types (event_id)',
      'CREATE INDEX IF NOT EXISTS idx_orders_buyer_created ON orders (buyer_id, created_at DESC)',
      'CREATE INDEX IF NOT EXISTS idx_orders_event_kind_status ON orders (event_id, order_kind, status)',
      'CREATE INDEX IF NOT EXISTS idx_orders_status_created ON orders (status, created_at)',
      'CREATE INDEX IF NOT EXISTS idx_reservations_ticket_type_expires ON reservations (ticket_type_id, expires_at)',
      'CREATE INDEX IF NOT EXISTS idx_reservations_order_id ON reservations (order_id)',
      'CREATE INDEX IF NOT EXISTS idx_tickets_event_status ON tickets (event_id, status)',
      'CREATE INDEX IF NOT EXISTS idx_tickets_ticket_type_status ON tickets (ticket_type_id, status)',
      'CREATE INDEX IF NOT EXISTS idx_tickets_order_id ON tickets (order_id)',
      'CREATE INDEX IF NOT EXISTS idx_checkin_log_event_at ON checkin_log (event_id, at DESC)',
      'CREATE INDEX IF NOT EXISTS idx_checkin_log_ticket_id ON checkin_log (ticket_id)',
      'CREATE INDEX IF NOT EXISTS idx_comments_event_status_created ON comments (event_id, status, created_at DESC)',
      'CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON notifications (user_id, created_at DESC)',
      'CREATE INDEX IF NOT EXISTS idx_email_outbox_recipient_created ON email_outbox (recipient_email, created_at DESC)',
      'CREATE INDEX IF NOT EXISTS idx_payment_events_order_received ON payment_events (order_id, received_at DESC)',
      'CREATE INDEX IF NOT EXISTS idx_admin_audit_log_created_at ON admin_audit_log (created_at DESC)',
      'CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user_id ON password_reset_tokens (user_id)',
      'CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_expires_at ON password_reset_tokens (expires_at)',
    ],
  },
];

export function computeMigrationChecksum(migration: PgMigration): string {
  return crypto
    .createHash('sha256')
    .update(`${migration.version}:${migration.name}:${migration.statements.join(';\n')}`)
    .digest('hex');
}

/**
 * Applies versioned PostgreSQL migrations inside isolated transactions using
 * transaction-scoped locks (safe for transaction-mode PgBouncer pooling).
 */
export async function runPgMigrations(
  runInTx: <T>(fn: (tx: PgQueryable) => Promise<T>) => Promise<T>
): Promise<{ applied: number[]; currentVersion: number }> {
  return runInTx(async (tx) => {
    // Transaction-scoped advisory lock avoids session-state leaks under PgBouncer transaction pooling.
    await tx.query('SELECT pg_advisory_xact_lock(74619001)');

    await tx.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const appliedRes = await tx.query<{ version: number; checksum: string }>(
      'SELECT version, checksum FROM schema_migrations ORDER BY version ASC'
    );
    const appliedMap = new Map<number, string>();
    for (const row of appliedRes.rows) {
      appliedMap.set(Number(row.version), String(row.checksum));
    }

    const newlyApplied: number[] = [];
    for (const migration of PG_MIGRATIONS) {
      const checksum = computeMigrationChecksum(migration);
      const existingChecksum = appliedMap.get(migration.version);
      if (existingChecksum !== undefined) {
        if (existingChecksum !== checksum) {
          throw new Error(
            `Schema migration v${migration.version} (${migration.name}) checksum mismatch; refusing unsafe startup.`
          );
        }
        continue;
      }

      for (const stmt of migration.statements) {
        await tx.query(stmt);
      }
      await tx.query(
        'INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
        [migration.version, migration.name, checksum]
      );
      newlyApplied.push(migration.version);
    }

    const currentVersion =
      PG_MIGRATIONS.length > 0 ? PG_MIGRATIONS[PG_MIGRATIONS.length - 1].version : 0;
    return { applied: newlyApplied, currentVersion };
  });
}
