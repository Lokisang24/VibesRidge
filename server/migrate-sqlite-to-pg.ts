import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { validatePostgresUrlOrThrow } from './config.ts';
import { closePgPool, initPgPool, sanitizePgError, withPgTransaction } from './pg.ts';
import { PG_SCHEMA_TABLES, runPgMigrations, type PgQueryable } from './pg-schema.ts';

export type PgTableName = (typeof PG_SCHEMA_TABLES)[number];

interface TableSpec {
  readonly columns: readonly string[];
  readonly pkColumns: readonly string[];
  readonly boolColumns?: readonly string[];
  readonly timestampColumns?: readonly string[];
  readonly ignoreDefaultSeedRows?: boolean;
}

const TRANSIENT_AUTH_TABLES: ReadonlySet<PgTableName> = new Set([
  'sessions',
  'password_reset_tokens',
]);

export const SQLITE_TO_PG_TABLE_SPECS: Record<PgTableName, TableSpec> = {
  profiles: {
    columns: [
      'id',
      'full_name',
      'email',
      'password_hash',
      'mobile_number',
      'avatar_url',
      'role',
      'host_status',
      'business_name',
      'id_document_path',
      'id_document_data',
      'is_suspended',
      'consent_accepted_at',
      'created_at',
    ],
    pkColumns: ['id'],
    boolColumns: ['is_suspended'],
    timestampColumns: ['consent_accepted_at', 'created_at'],
  },
  sessions: {
    columns: ['token_hash', 'user_id', 'expires_at', 'created_at'],
    pkColumns: ['token_hash'],
    timestampColumns: ['expires_at', 'created_at'],
  },
  events: {
    columns: [
      'id',
      'event_code',
      'host_id',
      'title',
      'description',
      'category',
      'venue_name',
      'town',
      'maps_url',
      'poster_url',
      'starts_at',
      'ends_at',
      'status',
      'reentry_allowed',
      'refund_policy',
      'is_boosted_until',
      'manual_payment_enabled',
      'listing_fee_waived',
      'listing_fee_paid',
      'gate_pin_hash',
      'gate_valid_from',
      'gate_valid_until',
      'rejection_reason',
      'created_at',
    ],
    pkColumns: ['id'],
    boolColumns: [
      'reentry_allowed',
      'manual_payment_enabled',
      'listing_fee_waived',
      'listing_fee_paid',
    ],
    timestampColumns: [
      'starts_at',
      'ends_at',
      'is_boosted_until',
      'gate_valid_from',
      'gate_valid_until',
      'created_at',
    ],
  },
  ticket_types: {
    columns: ['id', 'event_id', 'name', 'price_lsl', 'quantity_total', 'sales_end_at'],
    pkColumns: ['id'],
    timestampColumns: ['sales_end_at'],
  },
  orders: {
    columns: [
      'id',
      'order_ref',
      'buyer_id',
      'event_id',
      'order_kind',
      'subtotal',
      'service_fee',
      'total',
      'provider',
      'provider_reference',
      'status',
      'mobile_number',
      'items_json',
      'manual_tx_ref',
      'created_at',
      'paid_at',
    ],
    pkColumns: ['id'],
    timestampColumns: ['created_at', 'paid_at'],
  },
  reservations: {
    columns: ['id', 'order_id', 'ticket_type_id', 'quantity', 'expires_at'],
    pkColumns: ['id'],
    timestampColumns: ['expires_at'],
  },
  tickets: {
    columns: [
      'id',
      'order_id',
      'event_id',
      'ticket_type_id',
      'holder_name',
      'reference_code',
      'token_hash',
      'qr_token',
      'status',
      'checked_in_at',
      'checked_in_gate',
      'created_at',
    ],
    pkColumns: ['id'],
    timestampColumns: ['checked_in_at', 'created_at'],
  },
  checkin_log: {
    columns: [
      'id',
      'ticket_id',
      'event_id',
      'action',
      'gate_label',
      'reason',
      'at',
      'synced_from_offline',
      'duplicate_flagged',
    ],
    pkColumns: ['id'],
    boolColumns: ['synced_from_offline', 'duplicate_flagged'],
    timestampColumns: ['at'],
  },
  payouts: {
    columns: [
      'id',
      'host_id',
      'event_id',
      'gross',
      'service_fees_excluded',
      'listing_fee',
      'net',
      'status',
      'paid_reference',
      'paid_at',
      'paid_by',
    ],
    pkColumns: ['id'],
    timestampColumns: ['paid_at'],
  },
  reactions: {
    columns: ['user_id', 'event_id', 'type', 'created_at'],
    pkColumns: ['user_id', 'event_id', 'type'],
    timestampColumns: ['created_at'],
  },
  comments: {
    columns: ['id', 'user_id', 'event_id', 'text', 'status', 'created_at'],
    pkColumns: ['id'],
    timestampColumns: ['created_at'],
  },
  reports: {
    columns: ['id', 'reporter_id', 'target_type', 'target_id', 'reason', 'status', 'created_at'],
    pkColumns: ['id'],
    timestampColumns: ['created_at'],
  },
  notifications: {
    columns: ['id', 'user_id', 'type', 'message', 'link', 'read_at', 'created_at'],
    pkColumns: ['id'],
    timestampColumns: ['read_at', 'created_at'],
  },
  app_settings: {
    columns: ['key', 'value'],
    pkColumns: ['key'],
    ignoreDefaultSeedRows: true,
  },
  payment_events: {
    columns: ['id', 'order_id', 'raw_provider_payload', 'received_at'],
    pkColumns: ['id'],
    timestampColumns: ['received_at'],
  },
  email_outbox: {
    columns: ['id', 'recipient_email', 'subject', 'body', 'created_at'],
    pkColumns: ['id'],
    timestampColumns: ['created_at'],
  },
  admin_audit_log: {
    columns: [
      'id',
      'admin_id',
      'action',
      'target_type',
      'target_id',
      'metadata_json',
      'ip_address',
      'created_at',
    ],
    pkColumns: ['id'],
    timestampColumns: ['created_at'],
  },
  admin_bootstrap_state: {
    columns: ['id', 'consumed_at', 'admin_id'],
    pkColumns: ['id'],
    timestampColumns: ['consumed_at'],
  },
  password_reset_tokens: {
    columns: [
      'id',
      'user_id',
      'token_hash',
      'expires_at',
      'used_at',
      'created_at',
      'requested_ip',
    ],
    pkColumns: ['id'],
    timestampColumns: ['expires_at', 'used_at', 'created_at'],
  },
};

export interface TableConflictDetail {
  table: PgTableName;
  conflictingKeys: string[];
  existingTargetCount: number;
}

export interface MigrationPlan {
  sqlitePath: string;
  integrityCheck: string;
  tableCounts: Record<PgTableName, number>;
  totalRows: number;
}

export interface CutoverRevocationSummary {
  enabled: boolean;
  sessionsSkippedFromSource: number;
  passwordResetTokensSkippedFromSource: number;
  pgSessionsRevoked: number;
  pgResetTokensRevoked: number;
}

export interface FieldParityMismatch {
  table: PgTableName;
  pk: string;
  column: string;
  reason: string;
}

export interface ParityReport {
  matched: boolean;
  mismatches: Array<{ table: PgTableName; sqliteCount: number; postgresCount: number }>;
  tableCounts: Record<PgTableName, { sqlite: number; postgres: number }>;
  fieldParityChecked: boolean;
  fieldMismatches: FieldParityMismatch[];
  referentialIntegrityOk: boolean;
  integrityErrors: string[];
}

export interface MigrationRunResult {
  dryRun: boolean;
  migratedSchemaVersion?: number;
  plan: MigrationPlan;
  conflicts: TableConflictDetail[];
  insertedCounts: Record<PgTableName, number>;
  revokedOnCutover?: CutoverRevocationSummary;
  parity?: ParityReport;
}

function normalizeCellForPg(
  row: Record<string, unknown>,
  col: string,
  spec: TableSpec
): unknown {
  const val = row[col];
  if (val === undefined) return null;
  if (spec.boolColumns?.includes(col)) {
    return Boolean(val);
  }
  return val;
}

export function inspectSqliteSource(sqlitePathInput?: string): {
  plan: MigrationPlan;
  rowsByTable: Record<PgTableName, Array<Record<string, unknown>>>;
} {
  const defaultPath = path.resolve(process.cwd(), 'data', 'vibesridge.db');
  const sqlitePath = path.resolve(
    (sqlitePathInput || process.env.VIBESRIDGE_DB_PATH || process.env.EVENTIFY_DB_PATH || defaultPath).trim()
  );

  if (!fs.existsSync(sqlitePath)) {
    throw new Error(`Source SQLite database does not exist at ${sqlitePath}`);
  }

  const srcDb = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const integ = srcDb.prepare('PRAGMA integrity_check').get() as
      | { integrity_check?: string }
      | undefined;
    const integrityCheck = String(integ?.integrity_check || 'failed');
    if (integrityCheck !== 'ok') {
      throw new Error(`Source SQLite integrity check failed: ${integrityCheck}`);
    }

    const rowsByTable = {} as Record<PgTableName, Array<Record<string, unknown>>>;
    const tableCounts = {} as Record<PgTableName, number>;
    let totalRows = 0;

    for (const table of PG_SCHEMA_TABLES) {
      const exists = srcDb
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(table);
      if (!exists) {
        rowsByTable[table] = [];
        tableCounts[table] = 0;
        continue;
      }
      const spec = SQLITE_TO_PG_TABLE_SPECS[table];
      const selectCols = spec.columns.join(', ');
      const rows = srcDb
        .prepare(`SELECT ${selectCols} FROM "${table}"`)
        .all() as Array<Record<string, unknown>>;
      rowsByTable[table] = rows;
      tableCounts[table] = rows.length;
      totalRows += rows.length;
    }

    return {
      plan: {
        sqlitePath,
        integrityCheck,
        tableCounts,
        totalRows,
      },
      rowsByTable,
    };
  } finally {
    srcDb.close();
  }
}

function buildPkKey(row: Record<string, unknown>, pkCols: readonly string[]): string {
  return pkCols.map((c) => String(row[c] ?? '')).join('::');
}

function valuesEqualForParity(
  sqliteValRaw: unknown,
  pgValRaw: unknown,
  col: string,
  spec: TableSpec
): boolean {
  const sqliteVal = sqliteValRaw === undefined ? null : sqliteValRaw;
  const pgVal = pgValRaw === undefined ? null : pgValRaw;
  if (sqliteVal === null && pgVal === null) return true;
  if (sqliteVal === null || pgVal === null) return false;

  if (spec.boolColumns?.includes(col)) {
    return Boolean(sqliteVal) === Boolean(pgVal);
  }
  if (spec.timestampColumns?.includes(col)) {
    const sMs =
      sqliteVal instanceof Date ? sqliteVal.getTime() : Date.parse(String(sqliteVal));
    const pMs = pgVal instanceof Date ? pgVal.getTime() : Date.parse(String(pgVal));
    if (!Number.isNaN(sMs) && !Number.isNaN(pMs)) {
      return sMs === pMs;
    }
  }
  if (typeof sqliteVal === 'number' || typeof pgVal === 'number') {
    const sNum = Number(sqliteVal);
    const pNum = Number(pgVal);
    if (!Number.isNaN(sNum) && !Number.isNaN(pNum)) {
      return sNum === pNum;
    }
  }
  return String(sqliteVal) === String(pgVal);
}

function checkPgReferentialIntegrity(
  pgRowsByTable: Record<PgTableName, Array<Record<string, unknown>>>,
  sourceRows?: Record<PgTableName, Array<Record<string, unknown>>>
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];

  const profileIds = new Set(pgRowsByTable.profiles.map((r) => String(r.id)));
  const eventIds = new Set(pgRowsByTable.events.map((r) => String(r.id)));
  const ticketTypeIds = new Set(pgRowsByTable.ticket_types.map((r) => String(r.id)));
  const orderIds = new Set(pgRowsByTable.orders.map((r) => String(r.id)));
  const ticketIds = new Set(pgRowsByTable.tickets.map((r) => String(r.id)));
  const commentIds = new Set(pgRowsByTable.comments.map((r) => String(r.id)));

  for (const s of pgRowsByTable.sessions) {
    if (!profileIds.has(String(s.user_id))) {
      errors.push(`sessions(${String(s.token_hash).slice(0, 8)}): missing user_id`);
    }
  }
  for (const t of pgRowsByTable.password_reset_tokens) {
    if (!profileIds.has(String(t.user_id))) {
      errors.push(`password_reset_tokens(${String(t.id)}): missing user_id`);
    }
  }
  for (const ev of pgRowsByTable.events) {
    if (!profileIds.has(String(ev.host_id))) {
      errors.push(`events(${String(ev.id)}): missing host_id`);
    }
  }
  for (const tt of pgRowsByTable.ticket_types) {
    if (!eventIds.has(String(tt.event_id))) {
      errors.push(`ticket_types(${String(tt.id)}): missing event_id`);
    }
  }
  for (const o of pgRowsByTable.orders) {
    if (!profileIds.has(String(o.buyer_id))) {
      errors.push(`orders(${String(o.id)}): missing buyer_id`);
    }
    if (!eventIds.has(String(o.event_id))) {
      errors.push(`orders(${String(o.id)}): missing event_id`);
    }
  }
  for (const res of pgRowsByTable.reservations) {
    if (!orderIds.has(String(res.order_id))) {
      errors.push(`reservations(${String(res.id)}): missing order_id`);
    }
    if (!ticketTypeIds.has(String(res.ticket_type_id))) {
      errors.push(`reservations(${String(res.id)}): missing ticket_type_id`);
    }
  }
  for (const t of pgRowsByTable.tickets) {
    if (!orderIds.has(String(t.order_id))) {
      errors.push(`tickets(${String(t.id)}): missing order_id`);
    }
    if (!eventIds.has(String(t.event_id))) {
      errors.push(`tickets(${String(t.id)}): missing event_id`);
    }
    if (!ticketTypeIds.has(String(t.ticket_type_id))) {
      errors.push(`tickets(${String(t.id)}): missing ticket_type_id`);
    }
  }
  for (const c of pgRowsByTable.checkin_log) {
    if (!eventIds.has(String(c.event_id))) {
      errors.push(`checkin_log(${String(c.id)}): missing event_id`);
    }
    if (c.ticket_id !== null && c.ticket_id !== undefined && !ticketIds.has(String(c.ticket_id))) {
      errors.push(`checkin_log(${String(c.id)}): missing ticket_id`);
    }
  }
  for (const p of pgRowsByTable.payouts) {
    if (!profileIds.has(String(p.host_id))) {
      errors.push(`payouts(${String(p.id)}): missing host_id`);
    }
    if (!eventIds.has(String(p.event_id))) {
      errors.push(`payouts(${String(p.id)}): missing event_id`);
    }
  }
  for (const r of pgRowsByTable.reactions) {
    if (!profileIds.has(String(r.user_id))) {
      errors.push(`reactions(${buildPkKey(r, ['user_id', 'event_id', 'type'])}): missing user_id`);
    }
    if (!eventIds.has(String(r.event_id))) {
      errors.push(`reactions(${buildPkKey(r, ['user_id', 'event_id', 'type'])}): missing event_id`);
    }
  }
  for (const c of pgRowsByTable.comments) {
    if (!profileIds.has(String(c.user_id))) {
      errors.push(`comments(${String(c.id)}): missing user_id`);
    }
    if (!eventIds.has(String(c.event_id))) {
      errors.push(`comments(${String(c.id)}): missing event_id`);
    }
  }
  for (const rep of pgRowsByTable.reports) {
    if (!profileIds.has(String(rep.reporter_id))) {
      errors.push(`reports(${String(rep.id)}): missing reporter_id`);
    }
    if (rep.target_type === 'event' && !eventIds.has(String(rep.target_id))) {
      errors.push(`reports(${String(rep.id)}): missing target event`);
    }
    if (rep.target_type === 'comment' && !commentIds.has(String(rep.target_id))) {
      errors.push(`reports(${String(rep.id)}): missing target comment`);
    }
  }
  for (const n of pgRowsByTable.notifications) {
    if (!profileIds.has(String(n.user_id))) {
      errors.push(`notifications(${String(n.id)}): missing user_id`);
    }
  }
  for (const pe of pgRowsByTable.payment_events) {
    if (!orderIds.has(String(pe.order_id))) {
      errors.push(`payment_events(${String(pe.id)}): missing order_id`);
    }
  }

  if (sourceRows) {
    const sourceAdminCount = sourceRows.profiles.filter((p) => p.role === 'admin').length;
    const pgAdminCount = pgRowsByTable.profiles.filter((p) => p.role === 'admin').length;
    if (sourceAdminCount > 0 && pgAdminCount !== sourceAdminCount) {
      errors.push(`admin_count_mismatch: sqlite=${sourceAdminCount}, postgres=${pgAdminCount}`);
    }
  }

  return { ok: errors.length === 0, errors: errors.slice(0, 50) };
}

export async function detectPgConflicts(
  executor: PgQueryable,
  rowsByTable: Record<PgTableName, Array<Record<string, unknown>>>,
  options: { revokeTransientAuthCredentials?: boolean } = {}
): Promise<TableConflictDetail[]> {
  const conflicts: TableConflictDetail[] = [];
  const revokeTransient = options.revokeTransientAuthCredentials !== false;

  for (const table of PG_SCHEMA_TABLES) {
    if (revokeTransient && TRANSIENT_AUTH_TABLES.has(table)) {
      continue;
    }

    const sourceRows = rowsByTable[table];
    if (sourceRows.length === 0) continue;

    const spec = SQLITE_TO_PG_TABLE_SPECS[table];
    const pkSelect = spec.pkColumns.join(', ');
    const targetRes = await executor.query<Record<string, unknown>>(
      `SELECT ${pkSelect} FROM "${table}"`
    );

    if (targetRes.rows.length === 0) continue;

    const targetKeys = new Set(targetRes.rows.map((r) => buildPkKey(r, spec.pkColumns)));
    const overlapping: string[] = [];

    for (const srcRow of sourceRows) {
      const key = buildPkKey(srcRow, spec.pkColumns);
      if (targetKeys.has(key)) {
        if (spec.ignoreDefaultSeedRows && table === 'app_settings') {
          const valRes = await executor.query<{ value: string }>(
            'SELECT value FROM app_settings WHERE key = $1',
            [srcRow.key]
          );
          if (valRes.rows[0]?.value === String(srcRow.value)) {
            continue;
          }
        }
        overlapping.push(key);
      }
    }

    if (overlapping.length > 0) {
      conflicts.push({
        table,
        conflictingKeys: overlapping.slice(0, 20),
        existingTargetCount: targetRes.rows.length,
      });
    }
  }

  return conflicts;
}

export async function verifySqlitePgParity(
  executor: PgQueryable,
  plan: MigrationPlan,
  sourceRows?: Record<PgTableName, Array<Record<string, unknown>>>,
  options: { revokeTransientAuthCredentials?: boolean } = {}
): Promise<ParityReport> {
  const revokeTransient = options.revokeTransientAuthCredentials !== false;
  const mismatches: ParityReport['mismatches'] = [];
  const tableCounts = {} as ParityReport['tableCounts'];
  const pgRowsByTable = {} as Record<PgTableName, Array<Record<string, unknown>>>;
  const fieldMismatches: FieldParityMismatch[] = [];

  for (const table of PG_SCHEMA_TABLES) {
    const pgRes = await executor.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM "${table}"`
    );
    const pgCount = Number(pgRes.rows[0]?.c || 0);
    const sqliteCount = plan.tableCounts[table];
    tableCounts[table] = { sqlite: sqliteCount, postgres: pgCount };

    const expectedCount =
      revokeTransient && TRANSIENT_AUTH_TABLES.has(table) ? 0 : sqliteCount;
    if (pgCount !== expectedCount) {
      mismatches.push({ table, sqliteCount: expectedCount, postgresCount: pgCount });
    }

    const spec = SQLITE_TO_PG_TABLE_SPECS[table];
    // Unquoted column list keeps compatibility with both PostgreSQL and Test 35's simTx SQL matcher.
    const rowsRes = await executor.query<Record<string, unknown>>(
      `SELECT ${spec.columns.join(', ')} FROM "${table}"`
    );
    pgRowsByTable[table] = rowsRes.rows;

    if (sourceRows && !(revokeTransient && TRANSIENT_AUTH_TABLES.has(table))) {
      const pgMap = new Map<string, Record<string, unknown>>();
      for (const row of rowsRes.rows) {
        pgMap.set(buildPkKey(row, spec.pkColumns), row);
      }
      for (const srcRow of sourceRows[table]) {
        const pk = buildPkKey(srcRow, spec.pkColumns);
        const pgRow = pgMap.get(pk);
        if (!pgRow) {
          if (fieldMismatches.length < 50) {
            fieldMismatches.push({
              table,
              pk,
              column: spec.pkColumns.join('+'),
              reason: 'missing_in_postgres',
            });
          }
          continue;
        }
        for (const col of spec.columns) {
          if (!valuesEqualForParity(srcRow[col], pgRow[col], col, spec)) {
            if (fieldMismatches.length < 50) {
              fieldMismatches.push({
                table,
                pk,
                column: col,
                reason: 'value_mismatch',
              });
            }
          }
        }
      }
    }
  }

  const refCheck = checkPgReferentialIntegrity(pgRowsByTable, sourceRows);

  return {
    matched:
      mismatches.length === 0 && fieldMismatches.length === 0 && refCheck.ok,
    mismatches,
    tableCounts,
    fieldParityChecked: Boolean(sourceRows),
    fieldMismatches,
    referentialIntegrityOk: refCheck.ok,
    integrityErrors: refCheck.errors,
  };
}

export async function runSqliteToPgMigration(options: {
  sqlitePath?: string;
  dryRun?: boolean;
  verifyOnly?: boolean;
  revokeTransientAuthCredentials?: boolean;
  runInTx?: <T>(fn: (tx: PgQueryable) => Promise<T>) => Promise<T>;
}): Promise<MigrationRunResult> {
  const dryRun = options.dryRun !== false;
  const revokeTransient = options.revokeTransientAuthCredentials !== false;
  const { plan, rowsByTable } = inspectSqliteSource(options.sqlitePath);
  const runInTx = options.runInTx ?? withPgTransaction;

  const insertedCounts = {} as Record<PgTableName, number>;
  for (const table of PG_SCHEMA_TABLES) {
    insertedCounts[table] = 0;
  }

  if (dryRun) {
    return {
      dryRun: true,
      plan,
      conflicts: [],
      insertedCounts,
    };
  }

  if (options.verifyOnly) {
    const parity = await runInTx((tx) =>
      verifySqlitePgParity(tx, plan, rowsByTable, {
        revokeTransientAuthCredentials: revokeTransient,
      })
    );
    return {
      dryRun: false,
      plan,
      conflicts: [],
      insertedCounts,
      parity,
    };
  }

  const migrationMeta = await runPgMigrations(runInTx);

  return runInTx(async (tx) => {
    const conflicts = await detectPgConflicts(tx, rowsByTable, {
      revokeTransientAuthCredentials: revokeTransient,
    });
    if (conflicts.length > 0) {
      const summary = conflicts
        .map((c) => `${c.table} (${c.conflictingKeys.length} conflicting key(s))`)
        .join(', ');
      throw new Error(
        `Migration aborted due to existing conflicting PostgreSQL records: ${summary}. No records were overwritten or discarded.`
      );
    }

    const revokedOnCutover: CutoverRevocationSummary = {
      enabled: revokeTransient,
      sessionsSkippedFromSource: revokeTransient ? rowsByTable.sessions.length : 0,
      passwordResetTokensSkippedFromSource: revokeTransient
        ? rowsByTable.password_reset_tokens.length
        : 0,
      pgSessionsRevoked: 0,
      pgResetTokensRevoked: 0,
    };

    if (revokeTransient) {
      const existingSessionsCountRes = await tx.query<{ c: string }>(
        'SELECT COUNT(*)::text AS c FROM "sessions"'
      );
      const existingSessionsCount = Number(existingSessionsCountRes.rows[0]?.c || 0);
      if (existingSessionsCount > 0) {
        await tx.query('DELETE FROM "sessions"');
        revokedOnCutover.pgSessionsRevoked = existingSessionsCount;
      }

      const existingResetCountRes = await tx.query<{ c: string }>(
        'SELECT COUNT(*)::text AS c FROM "password_reset_tokens"'
      );
      const existingResetCount = Number(existingResetCountRes.rows[0]?.c || 0);
      if (existingResetCount > 0) {
        await tx.query('DELETE FROM "password_reset_tokens"');
        revokedOnCutover.pgResetTokensRevoked = existingResetCount;
      }
    }

    for (const table of PG_SCHEMA_TABLES) {
      if (revokeTransient && TRANSIENT_AUTH_TABLES.has(table)) {
        continue;
      }

      const rows = rowsByTable[table];
      if (rows.length === 0) continue;

      const spec = SQLITE_TO_PG_TABLE_SPECS[table];
      const colsSql = spec.columns.map((c) => `"${c}"`).join(', ');
      const placeholders = spec.columns.map((_, idx) => `$${idx + 1}`).join(', ');
      const conflictSql =
        spec.ignoreDefaultSeedRows && table === 'app_settings'
          ? `ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value"`
          : '';

      const insertSql = `INSERT INTO "${table}" (${colsSql}) VALUES (${placeholders}) ${conflictSql}`.trim();

      for (const row of rows) {
        const values = spec.columns.map((col) => normalizeCellForPg(row, col, spec));
        await tx.query(insertSql, values);
        insertedCounts[table]++;
      }
    }

    const parity = await verifySqlitePgParity(tx, plan, rowsByTable, {
      revokeTransientAuthCredentials: revokeTransient,
    });
    if (!parity.matched) {
      const countDetail = parity.mismatches
        .map((m) => `${m.table}: expected=${m.sqliteCount}, postgres=${m.postgresCount}`)
        .join('; ');
      const fieldDetail = parity.fieldMismatches
        .slice(0, 5)
        .map((f) => `${f.table}.${f.column}[${f.pk}]: ${f.reason}`)
        .join('; ');
      const refDetail = parity.integrityErrors.slice(0, 5).join('; ');
      const detail = [countDetail, fieldDetail, refDetail].filter(Boolean).join(' | ');
      throw new Error(`Post-migration parity verification failed (${detail}); rolled back.`);
    }

    return {
      dryRun: false,
      migratedSchemaVersion: migrationMeta.currentVersion,
      plan,
      conflicts: [],
      insertedCounts,
      revokedOnCutover,
      parity,
    };
  });
}

function parseMigrationArgs(argv: string[]) {
  let dryRun = true;
  let verifyOnly = false;
  let revokeTransientAuthCredentials = true;
  let sqlitePath: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') {
      dryRun = false;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--verify-only') {
      dryRun = false;
      verifyOnly = true;
    } else if (arg === '--include-auth-tokens') {
      revokeTransientAuthCredentials = false;
    } else if (arg === '--sqlite-path' && argv[i + 1]) {
      sqlitePath = argv[++i];
    } else if (arg.startsWith('--sqlite-path=')) {
      sqlitePath = arg.slice('--sqlite-path='.length);
    }
  }

  return { dryRun, verifyOnly, revokeTransientAuthCredentials, sqlitePath };
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const args = parseMigrationArgs(process.argv.slice(2));
  (async () => {
    try {
      if (args.dryRun) {
        const res = await runSqliteToPgMigration({
          sqlitePath: args.sqlitePath,
          dryRun: true,
        });
        console.log(
          JSON.stringify(
            {
              ok: true,
              mode: 'dry-run',
              sqlitePath: res.plan.sqlitePath,
              integrityCheck: res.plan.integrityCheck,
              totalRows: res.plan.totalRows,
              tableCounts: res.plan.tableCounts,
            },
            null,
            2
          )
        );
        return;
      }

      const rawUrl = (process.env.DATABASE_URL || '').trim();
      validatePostgresUrlOrThrow(rawUrl);
      await initPgPool(rawUrl);
      try {
        const res = await runSqliteToPgMigration({
          sqlitePath: args.sqlitePath,
          dryRun: false,
          verifyOnly: args.verifyOnly,
          revokeTransientAuthCredentials: args.revokeTransientAuthCredentials,
        });
        console.log(
          JSON.stringify(
            {
              ok: true,
              mode: args.verifyOnly ? 'verify-only' : 'apply',
              migratedSchemaVersion: res.migratedSchemaVersion,
              totalRows: res.plan.totalRows,
              insertedCounts: res.insertedCounts,
              revokedOnCutover: res.revokedOnCutover,
              parity: res.parity,
            },
            null,
            2
          )
        );
      } finally {
        await closePgPool();
      }
    } catch (err) {
      const pgInfo = sanitizePgError(err);
      const message =
        err instanceof Error ? err.message : `Migration error (code=${pgInfo.code}).`;
      console.error(message);
      process.exitCode = 1;
    }
  })();
}
