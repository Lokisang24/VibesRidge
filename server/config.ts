import crypto from 'node:crypto';

const ephemeralDevKey = crypto.randomBytes(32).toString('hex');

const VERIFIED_PAYMENT_PROVIDERS = new Set<string>([]);

export function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

export function isDemoSeedEnabled(): boolean {
  return !isProduction() && process.env.ENABLE_DEMO_SEED === 'true';
}

export function isAdminBootstrapEnabled(): boolean {
  return !isProduction() && process.env.ADMIN_BOOTSTRAP_ENABLED === 'true';
}

export function isMockSimulationEnabled(): boolean {
  return !isProduction() && process.env.ENABLE_MOCK_PAYMENT_SIMULATION === 'true';
}

export function getPaymentProviderMode(): string {
  return (process.env.PAYMENT_PROVIDER_MODE || 'disabled').trim().toLowerCase();
}

export function isPaidPaymentsEnabled(): boolean {
  if (process.env.PAID_PAYMENTS_ENABLED !== 'true') {
    return false;
  }
  const mode = getPaymentProviderMode();
  const webhookSecret = (process.env.PAYMENT_WEBHOOK_SECRET || '').trim();
  return VERIFIED_PAYMENT_PROVIDERS.has(mode) && webhookSecret.length >= 16;
}

export function getSessionSigningKey(): string {
  const configured = (process.env.SESSION_SECRET || '').trim();
  if (configured.length >= 32) {
    return configured;
  }
  if (isProduction()) {
    throw new Error('SESSION_SECRET must be set to at least 32 characters in production.');
  }
  return configured || ephemeralDevKey;
}

function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin.toLowerCase();
    }
  } catch {
    return null;
  }
  return null;
}

export function isTrustedProxyPeer(rawAddr: string): boolean {
  const addr = rawAddr.trim().toLowerCase().replace(/^::ffff:/, '');
  if (!addr) return false;
  if (addr === '127.0.0.1' || addr === '::1' || addr === 'localhost') return true;
  // IPv4 RFC1918 & link-local (Cloud Run / container bridges)
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(addr)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(addr)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(addr)) return true;
  const m172 = addr.match(/^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  // IPv6 ULA / link-local
  if (addr.startsWith('fc') || addr.startsWith('fd') || addr.startsWith('fe80:')) return true;
  return false;
}

export function getTrustProxySetting():
  | boolean
  | string
  | ((addr: string, hopIndex: number) => boolean) {
  const raw = (process.env.TRUST_PROXY || '').trim();
  if (!raw || raw.toLowerCase() === 'false' || raw === '0') return false;
  if (raw.toLowerCase() === 'true') return true;
  if (raw.toLowerCase() === 'loopback') return 'loopback';
  if (/^\d+$/.test(raw)) {
    const hops = Number(raw);
    if (hops <= 0) return false;
    // Require immediate peer (hop 0) to be a trusted loopback/private infrastructure IP
    // so direct external connections bypassing reverse proxies cannot spoof X-Forwarded-For.
    return (addr: string, hopIndex: number) => {
      if (hopIndex === 0) return isTrustedProxyPeer(addr);
      return hopIndex < hops;
    };
  }
  return raw;
}

export function getConfiguredTrustedOrigins(): Set<string> {
  const origins = new Set<string>();
  const appUrlOrigin = normalizeOrigin(process.env.APP_URL || '');
  if (appUrlOrigin) origins.add(appUrlOrigin);

  const sharedUrlOrigin = normalizeOrigin(process.env.SHARED_APP_URL || '');
  if (sharedUrlOrigin) origins.add(sharedUrlOrigin);

  const allowedList = (process.env.ALLOWED_ORIGINS || '').split(',');
  for (const item of allowedList) {
    const normalized = normalizeOrigin(item);
    if (normalized) origins.add(normalized);
  }

  const ngHosts = (process.env.NG_ALLOWED_HOSTS || '').split(',');
  for (const host of ngHosts) {
    const h = host.trim().toLowerCase();
    if (h) {
      const normalized = normalizeOrigin(`https://${h}`);
      if (normalized) origins.add(normalized);
    }
  }
  return origins;
}

export function getTrustedAppBaseOrigin(requestOriginOrReferer?: string | null): string | null {
  const configured = getConfiguredTrustedOrigins();
  if (requestOriginOrReferer) {
    const normalized = normalizeOrigin(requestOriginOrReferer);
    if (normalized && configured.has(normalized)) {
      return normalized;
    }
  }

  const appUrlOrigin = normalizeOrigin(process.env.APP_URL || '');
  if (appUrlOrigin) return appUrlOrigin;

  const sharedUrlOrigin = normalizeOrigin(process.env.SHARED_APP_URL || '');
  if (sharedUrlOrigin) return sharedUrlOrigin;

  const first = configured.values().next().value;
  if (first) return first;

  if (!isProduction() && requestOriginOrReferer) {
    const normalized = normalizeOrigin(requestOriginOrReferer);
    if (normalized && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(normalized)) {
      return normalized;
    }
  }

  return null;
}

export function getEmailProviderName(): string {
  return (process.env.EMAIL_PROVIDER || 'none').trim().toLowerCase() || 'none';
}

export function getDatabaseUrl(): string {
  return (process.env.DATABASE_URL || '').trim();
}

export function isPostgresExplicitlyConfigured(): boolean {
  const driverRaw = (process.env.DB_DRIVER || '').trim().toLowerCase();
  if (driverRaw === 'postgres' || driverRaw === 'postgresql') return true;
  if (driverRaw === 'sqlite') return false;
  return getDatabaseUrl().length > 0;
}

export function getDatabaseDriver(): 'sqlite' | 'postgres' {
  const driverRaw = (process.env.DB_DRIVER || '').trim().toLowerCase();
  if (driverRaw === 'postgres' || driverRaw === 'postgresql') {
    return 'postgres';
  }
  if (driverRaw === 'sqlite') {
    return 'sqlite';
  }
  if (driverRaw === '' && getDatabaseUrl().length > 0) {
    return 'postgres';
  }
  return 'sqlite';
}

export function getPgPoolMax(): number {
  const raw = Number((process.env.PG_POOL_MAX || '10').trim());
  if (!Number.isFinite(raw) || raw < 1) return 10;
  return Math.min(50, Math.floor(raw));
}

export function isEmbeddedCookiesMode(): boolean {
  if (process.env.ALLOW_EMBEDDED_COOKIES === 'true') return true;
  if (process.env.ALLOW_EMBEDDED_COOKIES === 'false') return false;
  if (isProduction()) return false;
  const csp = String(process.env.CSP_HEADER_VALUE || '').toLowerCase();
  if (csp.includes('frame-ancestors')) return true;
  if (String(process.env.NG_ALLOWED_HOSTS || '').trim().length > 0) return true;
  return false;
}

export function validatePostgresUrlOrThrow(rawUrl: string): URL {
  if (!rawUrl) {
    throw new Error(
      'PostgreSQL is explicitly configured, but DATABASE_URL is missing. Refusing silent fallback to SQLite.'
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(
      'Invalid DATABASE_URL format for PostgreSQL. Refusing silent fallback to SQLite.'
    );
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(
      'DATABASE_URL must use postgresql:// or postgres:// scheme. Refusing silent fallback to SQLite.'
    );
  }
  if (!parsed.hostname) {
    throw new Error(
      'DATABASE_URL is missing a database host. Refusing silent fallback to SQLite.'
    );
  }
  const sslMode = (parsed.searchParams.get('sslmode') || '').trim().toLowerCase();
  const isLoopback =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '::1' ||
    parsed.hostname === '[::1]';
  if (isProduction() && (sslMode === 'disable' || process.env.PG_SSL_REJECT_UNAUTHORIZED === 'false')) {
    throw new Error(
      'Unsafe production PostgreSQL configuration: TLS verification cannot be disabled in production.'
    );
  }
  if (!isLoopback && sslMode === 'disable') {
    throw new Error(
      'Unsafe PostgreSQL configuration: sslmode=disable is not permitted for remote hosts.'
    );
  }
  return parsed;
}

export function validateRuntimeConfig(): void {
  const mode = getPaymentProviderMode();
  const trustProxyRaw = (process.env.TRUST_PROXY || '').trim().toLowerCase();
  const dbDriverRaw = (process.env.DB_DRIVER || '').trim().toLowerCase();

  if (dbDriverRaw && !['sqlite', 'postgres', 'postgresql'].includes(dbDriverRaw)) {
    throw new Error(
      `Unsupported DB_DRIVER="${dbDriverRaw}": expected "sqlite" or "postgres".`
    );
  }

  if (isPostgresExplicitlyConfigured()) {
    validatePostgresUrlOrThrow(getDatabaseUrl());
  }

  if (isProduction()) {
    const secret = (process.env.SESSION_SECRET || '').trim();
    if (secret.length < 32) {
      throw new Error(
        'Unsafe production configuration: SESSION_SECRET must be set to at least 32 characters.'
      );
    }
    if (trustProxyRaw === 'true') {
      throw new Error(
        'Unsafe production configuration: TRUST_PROXY=true allows client IP spoofing; set TRUST_PROXY to "false", "loopback", or an explicit hop count.'
      );
    }
    if (process.env.ENABLE_DEMO_SEED === 'true') {
      throw new Error(
        'Unsafe production configuration: ENABLE_DEMO_SEED cannot be enabled in production.'
      );
    }
    if (process.env.ADMIN_BOOTSTRAP_ENABLED === 'true') {
      throw new Error(
        'Unsafe production configuration: ADMIN_BOOTSTRAP_ENABLED cannot be enabled in production.'
      );
    }
    if (process.env.ENABLE_MOCK_PAYMENT_SIMULATION === 'true') {
      throw new Error(
        'Unsafe production configuration: ENABLE_MOCK_PAYMENT_SIMULATION cannot be enabled in production.'
      );
    }
  }

  if (process.env.PAID_PAYMENTS_ENABLED === 'true' && !isPaidPaymentsEnabled()) {
    throw new Error(
      `Unsafe payment configuration: PAID_PAYMENTS_ENABLED=true requires a verified payment provider adapter and PAYMENT_WEBHOOK_SECRET (current PAYMENT_PROVIDER_MODE="${mode}").`
    );
  }

  if (mode !== 'disabled' && mode !== '' && mode !== 'mock' && !VERIFIED_PAYMENT_PROVIDERS.has(mode)) {
    throw new Error(
      `Unsupported PAYMENT_PROVIDER_MODE="${mode}": no verified adapter is configured for this provider.`
    );
  }

  const emailProvider = getEmailProviderName();
  if (!['none', 'disabled', 'resend', 'brevo', 'webhook'].includes(emailProvider)) {
    throw new Error(
      `Unsupported EMAIL_PROVIDER="${emailProvider}": expected "none", "resend", "brevo", or "webhook".`
    );
  }
}
