import {
  Pool,
  types,
  type PoolClient,
  type PoolConfig,
  type QueryResult,
  type QueryResultRow,
} from 'pg';
import {
  getDatabaseDriver,
  getDatabaseUrl,
  getPgPoolMax,
  isPostgresExplicitlyConfigured,
  isProduction,
  validatePostgresUrlOrThrow,
} from './config.ts';
import { runPgMigrations, type PgQueryable } from './pg-schema.ts';

// Ensure TIMESTAMPTZ (OID 1184) always deserializes as canonical ISO-8601 strings matching SQLite.
if (typeof types?.setTypeParser === 'function') {
  types.setTypeParser(1184, (val: string) => {
    const parsed = new Date(val);
    return Number.isNaN(parsed.getTime()) ? val : parsed.toISOString();
  });
}

export type PgTx = PgQueryable;

export interface PgErrorInfo {
  code: string;
  category: 'connection' | 'constraint' | 'serialization' | 'timeout' | 'auth' | 'query';
}

export class PgPersistenceError extends Error {
  readonly sqlState: string;
  readonly category: PgErrorInfo['category'];

  constructor(info: PgErrorInfo, message: string) {
    super(message);
    this.name = 'PgPersistenceError';
    this.sqlState = info.code;
    this.category = info.category;
  }
}

function classifySqlState(rawCode: string): PgErrorInfo['category'] {
  if (rawCode === '40001' || rawCode === '40P01') return 'serialization';
  if (rawCode.startsWith('23')) return 'constraint';
  if (rawCode === '28P01' || rawCode === '28000') return 'auth';
  if (rawCode === '57014' || rawCode === 'ETIMEDOUT') return 'timeout';
  if (rawCode.startsWith('08') || ['ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET'].includes(rawCode)) {
    return 'connection';
  }
  return 'query';
}

export function sanitizePgError(err: unknown): PgErrorInfo {
  let rawCode = 'unknown';
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; cause?: { code?: unknown } };
    const candidate = rec.code ?? rec.cause?.code;
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      rawCode = candidate
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9_]/g, '')
        .slice(0, 32) || 'unknown';
    }
  }
  return {
    code: rawCode,
    category: classifySqlState(rawCode),
  };
}

export function buildPgPoolConfig(customUrl?: string): PoolConfig {
  const rawUrl = (customUrl ?? getDatabaseUrl()).trim();
  const parsed = validatePostgresUrlOrThrow(rawUrl);

  const sslMode = (parsed.searchParams.get('sslmode') || '').trim().toLowerCase();
  const isLoopback =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '::1' ||
    parsed.hostname === '[::1]';

  // Enforce verified TLS for all remote PostgreSQL servers (such as Neon) and always in production.
  const disableTls = !isProduction() && isLoopback && sslMode === 'disable';
  const ssl = disableTls ? false : { rejectUnauthorized: true };

  // Strip sslmode from URL string so pg's connection-string parser does not weaken rejectUnauthorized.
  const sanitizedUrl = new URL(parsed.toString());
  sanitizedUrl.searchParams.delete('sslmode');

  return {
    connectionString: sanitizedUrl.toString(),
    ssl,
    max: getPgPoolMax(),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000,
    query_timeout: 15_000,
    application_name: 'vibesridge',
  };
}

let activePool: Pool | null = null;
let testPoolOverride: Pool | null = null;

export function setPgPoolForTests(pool: Pool | null): void {
  if (isProduction() && pool !== null) {
    throw new Error('Test PostgreSQL pool overrides are not permitted in production.');
  }
  testPoolOverride = pool;
}

export function getPgPool(): Pool {
  if (testPoolOverride) {
    return testPoolOverride;
  }
  if (!activePool) {
    throw new Error(
      'PostgreSQL pool has not been initialized. Refusing silent fallback to SQLite.'
    );
  }
  return activePool;
}

export async function initPgPool(customUrl?: string): Promise<Pool> {
  if (testPoolOverride) {
    return testPoolOverride;
  }
  if (activePool) {
    return activePool;
  }

  const config = buildPgPoolConfig(customUrl);
  const pool = new Pool(config);
  pool.on('error', (err) => {
    const info = sanitizePgError(err);
    console.error(`PostgreSQL pool error (code=${info.code}, category=${info.category}).`);
  });

  try {
    await pool.query('SELECT 1');
    activePool = pool;
    return pool;
  } catch (err) {
    await pool.end().catch(() => {});
    const info = sanitizePgError(err);
    throw new PgPersistenceError(
      info,
      `Failed to connect to PostgreSQL (code=${info.code}, category=${info.category}). Refusing silent fallback to SQLite.`
    );
  }
}

export async function closePgPool(): Promise<void> {
  if (activePool) {
    const closing = activePool;
    activePool = null;
    await closing.end().catch(() => {});
  }
}

export async function pgQuery<T extends QueryResultRow = Record<string, unknown>>(
  text: string,
  params: readonly unknown[] = []
): Promise<QueryResult<T>> {
  try {
    return await getPgPool().query<T>(text, [...params]);
  } catch (err) {
    const info = sanitizePgError(err);
    throw new PgPersistenceError(
      info,
      `PostgreSQL query failed (code=${info.code}, category=${info.category}).`
    );
  }
}

export async function pgQueryOne<T extends QueryResultRow = Record<string, unknown>>(
  text: string,
  params: readonly unknown[] = []
): Promise<T | undefined> {
  const res = await pgQuery<T>(text, params);
  return res.rows[0];
}

export async function withPgTransaction<T>(
  fn: (tx: PgTx) => Promise<T>,
  options: { isolationLevel?: 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE' } = {}
): Promise<T> {
  const pool = getPgPool();
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (err) {
    const info = sanitizePgError(err);
    throw new PgPersistenceError(
      info,
      `Failed to acquire PostgreSQL transaction connection (code=${info.code}, category=${info.category}).`
    );
  }

  const tx: PgTx = {
    query<R extends QueryResultRow = Record<string, unknown>>(
      text: string,
      params: readonly unknown[] = []
    ) {
      return client.query<R>(text, [...params]);
    },
  };

  try {
    const beginSql = options.isolationLevel
      ? `BEGIN ISOLATION LEVEL ${options.isolationLevel}`
      : 'BEGIN';
    await client.query(beginSql);
    const result = await fn(tx);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err instanceof PgPersistenceError) {
      throw err;
    }
    const isDbError = Boolean(
      err &&
        typeof err === 'object' &&
        ('code' in err || 'severity' in err || 'routine' in err)
    );
    if (!isDbError && err instanceof Error) {
      throw err;
    }
    const info = sanitizePgError(err);
    throw new PgPersistenceError(
      info,
      `PostgreSQL transaction failed (code=${info.code}, category=${info.category}).`
    );
  } finally {
    client.release();
  }
}

export async function ensurePgSchemaMigrated(): Promise<{
  applied: number[];
  currentVersion: number;
}> {
  return runPgMigrations(withPgTransaction);
}

export async function checkPgHealth(): Promise<{
  ok: boolean;
  latencyMs: number;
  errorCode?: string;
}> {
  const started = Date.now();
  try {
    await getPgPool().query('SELECT 1');
    return { ok: true, latencyMs: Date.now() - started };
  } catch (err) {
    const info = sanitizePgError(err);
    return { ok: false, latencyMs: Date.now() - started, errorCode: info.code };
  }
}

/**
 * Fails closed when PostgreSQL is configured without valid settings,
 * ensuring VibesRidge never silently falls back to ephemeral SQLite.
 */
export function assertDatabaseDriverSupportedForStartup(): 'sqlite' | 'postgres' {
  const driver = getDatabaseDriver();
  if (driver === 'postgres' || isPostgresExplicitlyConfigured()) {
    validatePostgresUrlOrThrow(getDatabaseUrl());
    return 'postgres';
  }
  return 'sqlite';
}
