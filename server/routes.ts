import crypto from 'node:crypto';
import type { Express, NextFunction, Request, Response } from 'express';
import {
  getConfiguredTrustedOrigins,
  getDatabaseDriver,
  getSessionSigningKey,
  getTrustedAppBaseOrigin,
  isDemoSeedEnabled,
  isEmbeddedCookiesMode,
  isMockSimulationEnabled,
  isPaidPaymentsEnabled,
  isProduction,
  isTrustedProxyPeer,
} from './config.ts';
import { generateId, hashGatePin, sha256, verifyPassword } from './crypto.ts';
import { getActiveSqliteDbPath } from './db.ts';
import {
  BackupExportValidationError,
  createPublicKeyEncryptedSqliteBackupBuffer,
} from './db-backup.ts';
import { getEmailTransport, getSanitizedEmailErrorInfo, sendPasswordResetEmail } from './email.ts';
import {
  finalizeOrderFromProviderResultAsync,
  paymentAdapter,
  setMockChargeOutcome,
} from './payments.ts';
import { PgPersistenceError } from './pg.ts';
import { BoundedRateLimiter } from './rateLimit.ts';
import {
  adminHideCommentAsync,
  adminResolveReportAsync,
  adminSuspendUserAsync,
  adminUpdateSettingsAsync,
  cancelHostEventAsync,
  consumePasswordResetTokenAsync,
  createCommentAsync,
  createFeeOrderAsync,
  createHostEventAsync,
  createReportAsync,
  createSessionAsync,
  decideAdminEventAsync,
  decideHostVerificationAsync,
  deleteProfileAccountAsync,
  findAdminForLoginAsync,
  findEventByCodeAsync,
  findProfileForLoginAsync,
  gateScanTicketAsync,
  getAdminOverviewAsync,
  getAdminVerificationDocAsync,
  getEventByIdAsync,
  getGateOfflineBundleAsync,
  getGateStatsAsync,
  getHostAttendeesCsvAsync,
  getHostEventDashboardAsync,
  getNotificationsAndEmailsAsync,
  getOrderByIdAsync,
  getPayoutWithHostMobileAsync,
  getPublicEventDetailAsync,
  getSettingsMapAsync,
  getTicketsByOrderIdAsync,
  getTicketTypesForEventAsync,
  hideCommentByActorAsync,
  hostCheckinTicketAsync,
  inspectHostQrAsync,
  invalidatePasswordResetTokenAsync,
  issuePasswordResetTokenAsync,
  listHostEventsAndPayoutsAsync,
  listMyOrdersAsync,
  listMyTicketsAsync,
  listPublicEventsAsync,
  logGateReentryAsync,
  markAllNotificationsReadAsync,
  markPayoutPaidAsync,
  recordAdminAuditAsync,
  refundOrderByAdminAsync,
  registerAttendeeAsync,
  reserveTicketsForOrderAsync,
  resolveSessionAsync,
  revokeSessionAsync,
  setEventGateAccessAsync,
  setEventPendingReviewAsync,
  setOrderPendingManualAsync,
  setOrderProviderRefAndLogAsync,
  StoreError,
  submitHostVerificationAsync,
  syncOfflineGateScansAsync,
  toggleReactionAsync,
  updateAdminEventFlagsAsync,
  updateHostTicketTypeAsync,
  updateProfileAsync,
  type AuthUser,
} from './store.ts';

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface AuthedRequest extends Request {
  user?: AuthUser;
}

function asyncHandler(
  fn: (req: AuthedRequest, res: Response, next: NextFunction) => unknown | Promise<unknown>
) {
  return (req: AuthedRequest, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

const SESSION_COOKIE_NAME = 'vibesridge_session';
const CSRF_COOKIE_NAME = 'vibesridge_csrf';
const CSRF_HEADER_NAME = 'x-csrf-token';
const SESSION_TTL_SECONDS = 14 * 86400;
const CSRF_TTL_MS = 24 * 60 * 60 * 1000;

function getBearerToken(req: Request): string | null {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return null;
  return auth.slice(7).trim() || null;
}

function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.cookie;
  if (!header) return {};
  const out: Record<string, string> = {};
  for (const pair of header.split(';')) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function getSessionCookieToken(req: Request): string | null {
  const cookies = parseCookies(req);
  return cookies[SESSION_COOKIE_NAME]?.trim() || null;
}

function getCsrfSecretFromReq(req: Request): string | null {
  const val = parseCookies(req)[CSRF_COOKIE_NAME]?.trim() || '';
  return /^[0-9a-f]{32,}$/i.test(val) ? val : null;
}

function isLoopbackHost(hostHeader: string): boolean {
  const h = hostHeader.trim().toLowerCase().split(':')[0];
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
}

function isSecureCookieContext(req: Request): boolean {
  if (req.secure) return true;

  const peerAddr = req.socket?.remoteAddress || '';
  const fromTrustedPeer = isTrustedProxyPeer(peerAddr);
  const trustedOrigins = getConfiguredTrustedOrigins();

  if (fromTrustedPeer) {
    const xfHost = String(req.headers['x-forwarded-host'] || '')
      .split(',')[0]
      ?.trim()
      .toLowerCase();
    if (xfHost && trustedOrigins.has(`https://${xfHost}`)) {
      return true;
    }
  }

  const hostHeader = String(req.headers.host || '')
    .split(',')[0]
    ?.trim()
    .toLowerCase();
  if (hostHeader && trustedOrigins.has(`https://${hostHeader}`)) {
    return true;
  }

  if (isProduction() && hostHeader && !isLoopbackHost(hostHeader)) {
    return true;
  }

  return false;
}

function buildCookieAttributes(
  req: Request,
  maxAgeSeconds: number,
  clear: boolean,
  httpOnly = true
): string[] {
  const attrs = [`Max-Age=${maxAgeSeconds}`, 'Path=/'];
  if (httpOnly) {
    attrs.push('HttpOnly');
  }
  if (clear) {
    attrs.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  }
  const secure = isSecureCookieContext(req);
  const embedded = isEmbeddedCookiesMode();
  if (secure && embedded) {
    attrs.push('SameSite=None', 'Secure', 'Partitioned');
  } else if (secure) {
    attrs.push('SameSite=Lax', 'Secure');
  } else {
    attrs.push('SameSite=Lax');
  }
  return attrs;
}

function setSessionCookie(req: Request, res: Response, token: string) {
  const attrs = buildCookieAttributes(req, SESSION_TTL_SECONDS, false, true);
  res.append('Set-Cookie', `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; ${attrs.join('; ')}`);
  res.setHeader('Cache-Control', 'no-store');
}

function clearSessionCookie(req: Request, res: Response) {
  const attrs = buildCookieAttributes(req, 0, true, true);
  res.append('Set-Cookie', `${SESSION_COOKIE_NAME}=; ${attrs.join('; ')}`);
  res.setHeader('Cache-Control', 'no-store');
}

function setCsrfCookie(req: Request, res: Response, secret: string) {
  const attrs = buildCookieAttributes(req, SESSION_TTL_SECONDS, false, true);
  res.append('Set-Cookie', `${CSRF_COOKIE_NAME}=${encodeURIComponent(secret)}; ${attrs.join('; ')}`);
  res.setHeader('Cache-Control', 'no-store');
}

function ensureCsrfSecret(req: Request, res: Response): string {
  const existing = getCsrfSecretFromReq(req);
  if (existing) return existing;
  const fresh = crypto.randomBytes(24).toString('hex');
  setCsrfCookie(req, res, fresh);
  return fresh;
}

function rotateCsrfSecret(req: Request, res: Response): string {
  const fresh = crypto.randomBytes(24).toString('hex');
  setCsrfCookie(req, res, fresh);
  return fresh;
}

function createCsrfToken(csrfSecret: string, sessionToken: string | null): string {
  const nonce = crypto.randomBytes(16).toString('hex');
  const exp = Date.now() + CSRF_TTL_MS;
  const binding = sessionToken ? sha256(sessionToken) : 'anon';
  const sig = crypto
    .createHmac('sha256', getSessionSigningKey())
    .update(`${csrfSecret}:${binding}:${nonce}:${exp}`)
    .digest('base64url');
  return `${nonce}.${exp}.${sig}`;
}

function verifyCsrfToken(
  tokenHeader: string,
  csrfSecret: string | null,
  sessionToken: string | null
): boolean {
  if (!tokenHeader || !csrfSecret) return false;
  const parts = tokenHeader.trim().split('.');
  if (parts.length !== 3) return false;
  const [nonce, expStr, sig] = parts;
  if (!/^[0-9a-f]{32}$/i.test(nonce) || !/^\d+$/.test(expStr) || !sig) {
    return false;
  }
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= Date.now()) {
    return false;
  }
  const binding = sessionToken ? sha256(sessionToken) : 'anon';
  const expectedSig = crypto
    .createHmac('sha256', getSessionSigningKey())
    .update(`${csrfSecret}:${binding}:${nonce}:${expStr}`)
    .digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isTrustedRequestOrigin(rawOriginOrUrl: string, req: Request): boolean {
  const trimmed = rawOriginOrUrl.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  const normalizedOrigin = parsed.origin.toLowerCase();
  const configuredOrigins = getConfiguredTrustedOrigins();

  if (configuredOrigins.has(normalizedOrigin)) {
    return true;
  }

  if (!isProduction()) {
    if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(normalizedOrigin)) {
      return true;
    }
  }

  if (configuredOrigins.size === 0) {
    const hostHeader = String(req.headers.host || '')
      .split(',')[0]
      ?.trim()
      .toLowerCase();
    if (hostHeader && parsed.host.toLowerCase() === hostHeader) {
      if (isProduction() && req.secure && parsed.protocol !== 'https:') {
        return false;
      }
      return true;
    }
  }

  return false;
}

async function resolveUserFromReqAsync(req: Request): Promise<AuthUser | undefined> {
  const bearer = getBearerToken(req);
  if (bearer) {
    return resolveSessionAsync(bearer);
  }
  const cookieToken = getSessionCookieToken(req);
  return resolveSessionAsync(cookieToken);
}

const requireAuth = asyncHandler(async (req: AuthedRequest, res: Response, next: NextFunction) => {
  res.setHeader('Cache-Control', 'no-store');
  const user = await resolveUserFromReqAsync(req);
  if (!user) {
    res.status(401).json({ error: 'Please sign in to continue.' });
    return;
  }
  req.user = user;
  next();
});

const requireAdmin = asyncHandler(async (req: AuthedRequest, res: Response, next: NextFunction) => {
  res.setHeader('Cache-Control', 'no-store');
  const user = await resolveUserFromReqAsync(req);
  if (!user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  if (user.role !== 'admin') {
    res.status(403).json({ error: 'Admin access required.' });
    return;
  }
  req.user = user;
  next();
});

function normalizeLesothoMobile(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (digits.startsWith('266') && digits.length >= 11) return digits;
  if (digits.length === 8 && (digits.startsWith('5') || digits.startsWith('6'))) {
    return `266${digits}`;
  }
  if (digits.startsWith('0') && digits.length === 9) {
    return `266${digits.slice(1)}`;
  }
  return digits;
}

function signGateToken(eventId: string, eventCode: string, expiresAtMs: number): string {
  const payload = Buffer.from(JSON.stringify({ eventId, eventCode, exp: expiresAtMs })).toString('base64url');
  const sig = crypto.createHmac('sha256', getSessionSigningKey()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyGateToken(token: string, expectedEventCode: string): { eventId: string; eventCode: string } | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', getSessionSigningKey()).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      eventId: string;
      eventCode: string;
      exp: number;
    };
    if (parsed.eventCode !== expectedEventCode) return null;
    if (Date.now() > parsed.exp) return null;
    return { eventId: parsed.eventId, eventCode: parsed.eventCode };
  } catch {
    return null;
  }
}

function sanitizeMapsUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    return '';
  }
  return '';
}

export function registerRoutes(app: Express) {
  const loginIpLimiter = new BoundedRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 60 });
  const loginIpAccountLimiter = new BoundedRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 8 });
  const loginAccountDistributedLimiter = new BoundedRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 16 });
  const registerIpLimiter = new BoundedRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 10 });
  const adminLoginIpLimiter = new BoundedRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 30 });
  const adminLoginIpAccountLimiter = new BoundedRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 5 });
  const adminLoginAccountDistributedLimiter = new BoundedRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 10 });
  const gateIpLimiter = new BoundedRateLimiter({ windowMs: 5 * 60 * 1000, maxAttempts: 30 });
  const gateIpEventLimiter = new BoundedRateLimiter({ windowMs: 5 * 60 * 1000, maxAttempts: 5 });
  const gateEventDistributedLimiter = new BoundedRateLimiter({ windowMs: 5 * 60 * 1000, maxAttempts: 15 });
  const forgotPasswordIpLimiter = new BoundedRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 10 });
  const forgotPasswordIpAccountLimiter = new BoundedRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 5 });
  const forgotPasswordAccountDistributedLimiter = new BoundedRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 5 });
  const resetPasswordIpLimiter = new BoundedRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 10 });
  const backupExportIpLimiter = new BoundedRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 10 });
  const backupExportAdminLimiter = new BoundedRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 5 });
  const backupExportRunLimiter = new BoundedRateLimiter({ windowMs: 15 * 60 * 1000, maxAttempts: 10 });

  // Centralized CSRF, Origin, Fetch-Metadata, and JSON Content-Type protection
  app.use('/api', (req, res, next) => {
    const method = req.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      next();
      return;
    }

    if (req.path.startsWith('/payments/callback/')) {
      next();
      return;
    }

    const rawContentType = String(req.headers['content-type'] || '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (rawContentType !== 'application/json' && !rawContentType.endsWith('+json')) {
      res.status(415).json({ error: 'Content-Type must be application/json.' });
      return;
    }

    const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    if (secFetchSite === 'cross-site') {
      res.status(403).json({ error: 'Cross-site requests are not permitted.' });
      return;
    }

    const sessionCookie = getSessionCookieToken(req);
    const csrfCookie = getCsrfSecretFromReq(req);
    const bearer = getBearerToken(req);
    const originHeader = req.headers.origin;
    const refererHeader = req.headers.referer;

    if (originHeader !== undefined) {
      if (!isTrustedRequestOrigin(String(originHeader), req)) {
        res.status(403).json({ error: 'Untrusted request origin.' });
        return;
      }
    } else if (refererHeader !== undefined) {
      if (!isTrustedRequestOrigin(String(refererHeader), req)) {
        res.status(403).json({ error: 'Untrusted request referer.' });
        return;
      }
    } else if (sessionCookie || csrfCookie) {
      res.status(403).json({ error: 'Missing request origin for cookie-authenticated request.' });
      return;
    }

    const requiresCsrfToken =
      Boolean(sessionCookie && !bearer) ||
      Boolean(sessionCookie && bearer === null) ||
      Boolean(csrfCookie) ||
      originHeader !== undefined ||
      refererHeader !== undefined;

    if (requiresCsrfToken) {
      const csrfHeader = String(req.headers[CSRF_HEADER_NAME] || '');
      if (!verifyCsrfToken(csrfHeader, csrfCookie, sessionCookie)) {
        res.status(403).json({ error: 'Invalid or missing CSRF token.' });
        return;
      }
    }

    next();
  });

  // ---------------- HEALTH & PUBLIC SETTINGS ----------------
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, paidPaymentsEnabled: isPaidPaymentsEnabled() });
  });

  app.get(
    '/api/settings/public',
    asyncHandler(async (_req, res) => {
      res.json({
        settings: await getSettingsMapAsync(),
        capabilities: {
          paidPaymentsEnabled: isPaidPaymentsEnabled(),
          demoMode: isDemoSeedEnabled(),
          mockSimulationEnabled: isMockSimulationEnabled(),
        },
      });
    })
  );

  // ---------------- AUTH & CSRF ----------------
  app.get(
    '/api/auth/csrf',
    asyncHandler(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const csrfSecret = ensureCsrfSecret(req, res);
      const cookieToken = getSessionCookieToken(req);
      const activeUser = cookieToken ? await resolveSessionAsync(cookieToken) : undefined;
      if (cookieToken && !activeUser) {
        clearSessionCookie(req, res);
      }
      const csrfToken = createCsrfToken(csrfSecret, activeUser ? cookieToken : null);
      res.json({ csrfToken });
    })
  );

  app.post(
    '/api/auth/admin-login',
    asyncHandler(async (req, res) => {
      const ip = req.ip || 'unknown';
      const email = String(req.body?.email ?? '').trim().toLowerCase();
      const password = String(req.body?.password ?? '');
      const accountKey = `${ip}:${email || 'unknown'}`;
      const distKey = email || 'unknown';

      const ipCheck = adminLoginIpLimiter.check(ip);
      const acctCheck = adminLoginIpAccountLimiter.check(accountKey);
      const distCheck = adminLoginAccountDistributedLimiter.check(distKey);
      if (ipCheck.blocked || acctCheck.blocked || distCheck.blocked) {
        const retryAfter = Math.max(
          ipCheck.retryAfterSeconds,
          acctCheck.retryAfterSeconds,
          distCheck.retryAfterSeconds
        );
        res.setHeader('Retry-After', String(retryAfter));
        res.status(429).json({ error: 'Too many admin sign-in attempts. Wait before trying again.' });
        return;
      }

      if (!email || !password) {
        res.status(400).json({ error: 'Enter your admin email and password.' });
        return;
      }

      const admin = await findAdminForLoginAsync(email);
      if (!admin || !verifyPassword(password, String(admin.password_hash))) {
        adminLoginIpLimiter.recordFailure(ip);
        adminLoginIpAccountLimiter.recordFailure(accountKey);
        adminLoginAccountDistributedLimiter.recordFailure(distKey);
        await recordAdminAuditAsync({
          adminId: admin ? String(admin.id) : null,
          action: 'admin_login_failed',
          targetType: 'profile',
          targetId: admin ? String(admin.id) : '',
          metadata: { email },
          ipAddress: ip,
        });
        res.status(401).json({ error: 'Invalid admin email or password.' });
        return;
      }
      if (admin.is_suspended) {
        res.status(403).json({ error: 'This admin account has been suspended.' });
        return;
      }

      adminLoginIpLimiter.reset(ip);
      adminLoginIpAccountLimiter.reset(accountKey);
      adminLoginAccountDistributedLimiter.reset(distKey);
      const token = await createSessionAsync(String(admin.id));
      await recordAdminAuditAsync({
        adminId: String(admin.id),
        action: 'admin_login_success',
        targetType: 'profile',
        targetId: String(admin.id),
        metadata: { email },
        ipAddress: ip,
      });
      const { password_hash: _ph, id_document_data: _id, ...safeUser } = admin;
      setSessionCookie(req, res, token);
      const csrfSecret = ensureCsrfSecret(req, res);
      const csrfToken = createCsrfToken(csrfSecret, token);
      res.json({ token, user: safeUser, csrfToken });
    })
  );

  app.post(
    '/api/auth/register',
    asyncHandler(async (req, res) => {
      const ip = req.ip || 'unknown';
      const rl = registerIpLimiter.consume(ip);
      if (rl.blocked) {
        res.setHeader('Retry-After', String(rl.retryAfterSeconds));
        res.status(429).json({ error: 'Too many registration attempts. Please try again later.' });
        return;
      }

      const fullName = String(req.body?.fullName ?? '').trim();
      const email = String(req.body?.email ?? '').trim().toLowerCase();
      const password = String(req.body?.password ?? '');
      const mobileRaw = String(req.body?.mobileNumber ?? '').trim();
      const consentAccepted = Boolean(req.body?.consentAccepted);

      if (!fullName || fullName.length < 2) {
        res.status(400).json({ error: 'Please enter your full name.' });
        return;
      }
      if (!email || !email.includes('@')) {
        res.status(400).json({ error: 'Please enter a valid email address.' });
        return;
      }
      if (password.length < 6) {
        res.status(400).json({ error: 'Password must be at least 6 characters.' });
        return;
      }
      if (!consentAccepted) {
        res.status(400).json({ error: 'Please accept the Privacy Policy and Terms of Use.' });
        return;
      }

      const mobile = mobileRaw ? normalizeLesothoMobile(mobileRaw) : '';
      const { token, user } = await registerAttendeeAsync({
        fullName,
        email,
        password,
        mobileNumber: mobile,
      });

      setSessionCookie(req, res, token);
      const csrfSecret = ensureCsrfSecret(req, res);
      const csrfToken = createCsrfToken(csrfSecret, token);
      res.status(201).json({ token, user, csrfToken });
    })
  );

  app.post(
    '/api/auth/login',
    asyncHandler(async (req, res) => {
      const ip = req.ip || 'unknown';
      const email = String(req.body?.email ?? '').trim().toLowerCase();
      const password = String(req.body?.password ?? '');
      const accountKey = `${ip}:${email || 'unknown'}`;
      const distKey = email || 'unknown';

      const ipCheck = loginIpLimiter.check(ip);
      const acctCheck = loginIpAccountLimiter.check(accountKey);
      const distCheck = loginAccountDistributedLimiter.check(distKey);
      if (ipCheck.blocked || acctCheck.blocked || distCheck.blocked) {
        const retryAfter = Math.max(
          ipCheck.retryAfterSeconds,
          acctCheck.retryAfterSeconds,
          distCheck.retryAfterSeconds
        );
        res.setHeader('Retry-After', String(retryAfter));
        res.status(429).json({ error: 'Too many sign-in attempts. Wait before trying again.' });
        return;
      }

      const row = await findProfileForLoginAsync(email);
      if (!row || !verifyPassword(password, String(row.password_hash))) {
        loginIpLimiter.recordFailure(ip);
        loginIpAccountLimiter.recordFailure(accountKey);
        loginAccountDistributedLimiter.recordFailure(distKey);
        res.status(401).json({ error: 'Incorrect email or password.' });
        return;
      }
      if (row.is_suspended) {
        res.status(403).json({ error: 'This account has been suspended. Contact support.' });
        return;
      }

      loginIpLimiter.reset(ip);
      loginIpAccountLimiter.reset(accountKey);
      loginAccountDistributedLimiter.reset(distKey);
      const token = await createSessionAsync(String(row.id));
      const { password_hash: _ph, id_document_data: _id, ...safeUser } = row;
      setSessionCookie(req, res, token);
      const csrfSecret = ensureCsrfSecret(req, res);
      const csrfToken = createCsrfToken(csrfSecret, token);
      res.json({ token, user: safeUser, csrfToken });
    })
  );

  app.post(
    '/api/auth/logout',
    asyncHandler(async (req, res) => {
      const tokens = new Set<string>();
      const bearer = getBearerToken(req);
      const cookieToken = getSessionCookieToken(req);
      if (bearer) tokens.add(bearer);
      if (cookieToken) tokens.add(cookieToken);
      for (const token of tokens) {
        await revokeSessionAsync(token);
      }
      clearSessionCookie(req, res);
      const newSecret = rotateCsrfSecret(req, res);
      const csrfToken = createCsrfToken(newSecret, null);
      res.json({ ok: true, csrfToken });
    })
  );

  app.get(
    '/api/auth/me',
    asyncHandler(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const csrfSecret = ensureCsrfSecret(req, res);
      const cookieToken = getSessionCookieToken(req);
      const user = await resolveUserFromReqAsync(req);
      if (!user) {
        if (cookieToken) {
          clearSessionCookie(req, res);
        }
        const csrfToken = createCsrfToken(csrfSecret, null);
        res.json({ user: null, csrfToken });
        return;
      }
      const activeCookieSession =
        cookieToken && (await resolveSessionAsync(cookieToken)) ? cookieToken : null;
      const csrfToken = createCsrfToken(csrfSecret, activeCookieSession);
      res.json({ user, csrfToken });
    })
  );

  app.post(
    '/api/auth/forgot-password',
    asyncHandler(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const ip = req.ip || 'unknown';
      const email = String(req.body?.email ?? '').trim().toLowerCase();
      const ipAcctKey = `${ip}:${email || 'unknown'}`;
      const distAcctKey = email || 'unknown';

      const ipCheck = forgotPasswordIpLimiter.consume(ip);
      const ipAcctCheck = forgotPasswordIpAccountLimiter.consume(ipAcctKey);
      const distAcctCheck = forgotPasswordAccountDistributedLimiter.consume(distAcctKey);
      if (ipCheck.blocked || ipAcctCheck.blocked || distAcctCheck.blocked) {
        const retryAfter = Math.max(
          ipCheck.retryAfterSeconds,
          ipAcctCheck.retryAfterSeconds,
          distAcctCheck.retryAfterSeconds
        );
        res.setHeader('Retry-After', String(retryAfter));
        res.status(429).json({ error: 'Too many password recovery requests. Please try again later.' });
        return;
      }

      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        res.status(400).json({ error: 'Please enter a valid email address.' });
        return;
      }

      const transport = getEmailTransport();
      const requestOrigin = String(req.headers.origin || req.headers.referer || '');
      const baseOrigin = getTrustedAppBaseOrigin(requestOrigin);

      if (!transport.isConfigured() || !baseOrigin) {
        res.status(503).json({
          error: 'Password recovery email delivery is not configured yet. Please contact support for assistance.',
        });
        return;
      }

      const neutralMessage =
        'If an eligible account matches that email address, a password reset link has been sent.';

      const issued = await issuePasswordResetTokenAsync({ email, ipAddress: ip });
      if (issued.outcome !== 'issued') {
        res.json({ ok: true, message: neutralMessage });
        return;
      }

      const resetUrl = `${baseOrigin}/#reset-password?token=${encodeURIComponent(issued.rawToken)}`;

      try {
        const delivery = await sendPasswordResetEmail({
          to: issued.email,
          fullName: issued.fullName,
          resetUrl,
          expiresMinutes: 30,
        });
        if (!delivery.delivered) {
          await invalidatePasswordResetTokenAsync(issued.tokenId);
          console.error(
            `Password reset email delivery failed (provider=${transport.providerName}, status=0, code=not_delivered).`
          );
        }
      } catch (err) {
        await invalidatePasswordResetTokenAsync(issued.tokenId);
        const diag = getSanitizedEmailErrorInfo(err, transport.providerName);
        console.error(
          `Password reset email delivery failed (provider=${diag.provider}, status=${diag.status}, code=${diag.providerCode}).`
        );
      }

      res.json({ ok: true, message: neutralMessage });
    })
  );

  app.post(
    '/api/auth/reset-password',
    asyncHandler(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const ip = req.ip || 'unknown';
      const ipCheck = resetPasswordIpLimiter.consume(ip);
      if (ipCheck.blocked) {
        res.setHeader('Retry-After', String(ipCheck.retryAfterSeconds));
        res.status(429).json({ error: 'Too many password reset attempts. Please try again later.' });
        return;
      }

      const token = String(req.body?.token ?? '').trim();
      const newPassword = String(req.body?.newPassword ?? '');
      const confirmPassword = String(req.body?.confirmPassword ?? '');

      await consumePasswordResetTokenAsync({
        rawToken: token,
        newPassword,
        confirmPassword,
      });

      clearSessionCookie(req, res);
      const newSecret = rotateCsrfSecret(req, res);
      const csrfToken = createCsrfToken(newSecret, null);
      res.json({
        ok: true,
        csrfToken,
        message: 'Your password has been updated. Please sign in with your new password.',
      });
    })
  );

  app.patch(
    '/api/profile',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const user = req.user!;
      const fullName = String(req.body?.fullName ?? user.full_name).trim();
      const mobileRaw = String(req.body?.mobileNumber ?? user.mobile_number).trim();
      const mobile = mobileRaw ? normalizeLesothoMobile(mobileRaw) : '';
      const businessName = String(req.body?.businessName ?? user.business_name).trim();

      if (!fullName) {
        res.status(400).json({ error: 'Full name cannot be empty.' });
        return;
      }

      const updated = await updateProfileAsync(user.id, { fullName, mobileNumber: mobile, businessName });
      res.json({ user: updated });
    })
  );

  app.post(
    '/api/profile/host-verification',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const user = req.user!;
      const fullName = String(req.body?.fullName ?? '').trim();
      const mobileRaw = String(req.body?.mobileNumber ?? '').trim();
      const businessName = String(req.body?.businessName ?? '').trim();
      const idDocumentData = String(req.body?.idDocumentData ?? '').trim();

      if (!fullName || !mobileRaw || !idDocumentData) {
        res.status(400).json({ error: 'Full name, mobile money number, and ID photo are required.' });
        return;
      }
      const mobile = normalizeLesothoMobile(mobileRaw);
      if (mobile.length < 11) {
        res
          .status(400)
          .json({ error: 'Enter a valid Lesotho mobile money number (e.g. 5812 3456 or 26658123456).' });
        return;
      }
      if (!idDocumentData.startsWith('data:image/')) {
        res.status(400).json({ error: 'Please upload a valid image of your National ID or Passport.' });
        return;
      }

      const updated = await submitHostVerificationAsync(user.id, {
        fullName,
        mobileNumber: mobile,
        businessName,
        idDocumentData,
      });
      res.json({ user: updated });
    })
  );

  app.post(
    '/api/profile/delete-request',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      await deleteProfileAccountAsync(req.user!.id);
      clearSessionCookie(req, res);
      const newSecret = rotateCsrfSecret(req, res);
      const csrfToken = createCsrfToken(newSecret, null);
      res.json({ ok: true, csrfToken });
    })
  );

  // ---------------- EVENTS FEED & DETAIL ----------------
  app.get(
    '/api/events',
    asyncHandler(async (req, res) => {
      const viewer = await resolveUserFromReqAsync(req);
      const q = String(req.query.q ?? '').trim();
      const category = String(req.query.category ?? '').trim();
      const town = String(req.query.town ?? '').trim();
      const dateFilter = String(req.query.date ?? '').trim();

      const events = await listPublicEventsAsync({
        viewerId: viewer?.id || null,
        q,
        category,
        town,
        dateFilter,
      });
      res.json({ events });
    })
  );

  app.get(
    '/api/events/:id',
    asyncHandler(async (req, res) => {
      const viewer = await resolveUserFromReqAsync(req);
      const event = await getPublicEventDetailAsync({
        eventId: req.params.id,
        viewer: viewer ? { id: viewer.id, role: viewer.role } : null,
      });
      res.json({ event });
    })
  );

  app.post(
    '/api/events/:id/react',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const type = req.body?.type === 'going' ? 'going' : 'like';
      const result = await toggleReactionAsync({
        userId: req.user!.id,
        eventId: req.params.id,
        type,
      });
      res.json(result);
    })
  );

  app.post(
    '/api/events/:id/comments',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const user = req.user!;
      const text = String(req.body?.text ?? '').trim();
      if (!text) {
        res.status(400).json({ error: 'Comment cannot be empty.' });
        return;
      }
      if (text.length > 500) {
        res.status(400).json({ error: 'Comment must be 500 characters or fewer.' });
        return;
      }
      const comment = await createCommentAsync({
        userId: user.id,
        userFullName: user.full_name,
        userRole: user.role,
        eventId: req.params.id,
        text,
      });
      res.status(201).json({ comment });
    })
  );

  app.delete(
    '/api/comments/:id',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      await hideCommentByActorAsync({
        commentId: req.params.id,
        actorId: req.user!.id,
        actorRole: req.user!.role,
      });
      res.json({ ok: true });
    })
  );

  app.post(
    '/api/reports',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const targetType = req.body?.targetType === 'comment' ? 'comment' : 'event';
      const targetId = String(req.body?.targetId ?? '').trim();
      const reason = String(req.body?.reason ?? '').trim();
      if (!targetId || !reason) {
        res.status(400).json({ error: 'Please select a reason for your report.' });
        return;
      }
      await createReportAsync({
        reporterId: req.user!.id,
        targetType,
        targetId,
        reason,
      });
      res.status(201).json({ ok: true });
    })
  );

  // ---------------- CHECKOUT & ORDERS ----------------
  app.post(
    '/api/orders/checkout',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const user = req.user!;
      const eventId = String(req.body?.eventId ?? '');
      const provider =
        req.body?.provider === 'ecocash' ? 'ecocash' : req.body?.provider === 'manual' ? 'manual' : 'mpesa';
      const mobileRaw = String(req.body?.mobileNumber ?? '').trim();
      const manualTxRef = String(req.body?.manualTxRef ?? '').trim();
      const itemsInput = Array.isArray(req.body?.items)
        ? (req.body.items as Array<{ ticketTypeId: string; holderNames: string[] }>)
        : [];
      const mobile = normalizeLesothoMobile(mobileRaw);

      const reserved = await reserveTicketsForOrderAsync({
        buyerId: user.id,
        buyerFullName: user.full_name,
        eventId,
        provider,
        mobileNumber: mobile,
        manualTxRef,
        items: itemsInput,
      });

      if (reserved.total === 0) {
        await finalizeOrderFromProviderResultAsync({
          providerReference: reserved.providerReference,
          status: 'paid',
          amountCents: 0,
          currency: 'LSL',
          rawPayload: { adapter: 'FreeTicket', orderRef: reserved.orderRef },
        });
        const updatedOrder = await getOrderByIdAsync(reserved.orderId);
        const tickets = await getTicketsByOrderIdAsync(reserved.orderId);
        res.status(201).json({ order: updatedOrder, tickets, reservationExpiresAt: reserved.expiresAt });
        return;
      }

      if (provider === 'manual') {
        const updatedOrder = await setOrderPendingManualAsync(reserved.orderId, {
          mode: 'manual_bridge',
          manualTxRef,
          mobile,
        });
        res.status(201).json({ order: updatedOrder, tickets: [], reservationExpiresAt: reserved.expiresAt });
        return;
      }

      const chargeResult = await paymentAdapter.createCharge({
        orderId: reserved.orderId,
        orderRef: reserved.orderRef,
        amountCents: reserved.total,
        currency: 'LSL',
        mobileNumber: mobile,
        provider,
        description: reserved.eventTitle.slice(0, 60),
      });

      await setOrderProviderRefAndLogAsync(
        reserved.orderId,
        chargeResult.providerReference,
        chargeResult.rawPayload
      );

      if (chargeResult.status === 'failed') {
        await finalizeOrderFromProviderResultAsync({
          providerReference: chargeResult.providerReference,
          status: 'failed',
          rawPayload: chargeResult.rawPayload,
        });
      }

      const updatedOrder = await getOrderByIdAsync(reserved.orderId);
      res.status(201).json({ order: updatedOrder, tickets: [], reservationExpiresAt: reserved.expiresAt });
    })
  );

  app.get(
    '/api/orders/:id/status',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const user = req.user!;
      const order = await getOrderByIdAsync(req.params.id);
      if (!order || (order.buyer_id !== user.id && user.role !== 'admin')) {
        res.status(404).json({ error: 'Order not found.' });
        return;
      }

      if (order.status === 'pending' && order.provider !== 'manual' && isPaidPaymentsEnabled()) {
        const createdMs = new Date(String(order.created_at)).getTime();
        const statusRes = await paymentAdapter.getStatus(String(order.provider_reference));
        if (statusRes.status === 'paid' || statusRes.status === 'failed') {
          await finalizeOrderFromProviderResultAsync({
            providerReference: String(order.provider_reference),
            status: statusRes.status,
            amountCents: statusRes.amountCents,
            currency: statusRes.currency,
            rawPayload: statusRes.rawPayload,
          });
        } else if (Date.now() - createdMs >= 180_000 || statusRes.status === 'needs_review') {
          await finalizeOrderFromProviderResultAsync({
            providerReference: String(order.provider_reference),
            status: 'needs_review',
            rawPayload: statusRes.rawPayload,
          });
        }
      }

      const latestOrder = (await getOrderByIdAsync(req.params.id))!;
      const tickets =
        latestOrder.status === 'paid' ? await getTicketsByOrderIdAsync(String(latestOrder.id)) : [];
      res.json({ order: latestOrder, tickets });
    })
  );

  app.post(
    '/api/payments/callback/:provider',
    asyncHandler(async (req, res) => {
      if (!isPaidPaymentsEnabled()) {
        res.status(503).json({
          error: 'Payment callbacks are disabled until a verified payment provider is configured.',
        });
        return;
      }
      try {
        const parsed = paymentAdapter.handleCallback(req.body ?? {});
        if (!parsed.providerReference) {
          res.status(400).json({ error: 'Missing providerReference.' });
          return;
        }
        const outcome = await finalizeOrderFromProviderResultAsync(parsed);
        res.json({ ok: true, ...outcome });
      } catch (err) {
        if (err instanceof StoreError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        res.status(404).json({ error: err instanceof Error ? err.message : 'Callback failed.' });
      }
    })
  );

  app.post(
    '/api/payments/mock/simulate',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      if (!isMockSimulationEnabled()) {
        res.status(404).json({ error: 'Mock payment simulation is not available.' });
        return;
      }
      const user = req.user!;
      const orderId = String(req.body?.orderId ?? '');
      const outcome =
        req.body?.outcome === 'paid' ? 'paid' : req.body?.outcome === 'failed' ? 'failed' : 'needs_review';
      const order = await getOrderByIdAsync(orderId);
      if (!order || (order.buyer_id !== user.id && user.role !== 'admin')) {
        res.status(404).json({ error: 'Order not found.' });
        return;
      }
      const providerRef = String(order.provider_reference);
      const total = Number(order.total);
      setMockChargeOutcome(providerRef, outcome, total);
      const result = await finalizeOrderFromProviderResultAsync({
        providerReference: providerRef,
        status: outcome,
        amountCents: total,
        currency: 'LSL',
        rawPayload: { adapter: 'MockProvider', simulatedOutcome: outcome, providerReference: providerRef },
      });
      const latestOrder = await getOrderByIdAsync(orderId);
      const tickets = await getTicketsByOrderIdAsync(orderId);
      res.json({ result, order: latestOrder, tickets });
    })
  );

  // ---------------- MY TICKETS & PAYMENTS ----------------
  app.get(
    '/api/tickets/mine',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const tickets = await listMyTicketsAsync(req.user!.id);
      res.json({ tickets });
    })
  );

  app.get(
    '/api/orders/mine',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const orders = await listMyOrdersAsync(req.user!.id);
      res.json({ orders });
    })
  );

  // ---------------- NOTIFICATIONS & 24H REMINDERS ----------------
  app.get(
    '/api/notifications',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const user = req.user!;
      const data = await getNotificationsAndEmailsAsync({
        userId: user.id,
        userEmail: user.email,
      });
      res.json(data);
    })
  );

  app.post(
    '/api/notifications/read-all',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      await markAllNotificationsReadAsync(req.user!.id);
      res.json({ ok: true });
    })
  );

  // ---------------- HOST DASHBOARD & EVENT CREATION ----------------
  app.get(
    '/api/host/events',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const result = await listHostEventsAndPayoutsAsync(req.user!.id);
      res.json(result);
    })
  );

  app.post(
    '/api/host/events',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const user = req.user!;
      if (user.host_status !== 'approved' && user.role !== 'admin') {
        res.status(403).json({ error: 'Host verification must be approved before creating events.' });
        return;
      }

      const title = String(req.body?.title ?? '').trim();
      const description = String(req.body?.description ?? '').trim();
      const category = String(req.body?.category ?? 'Music').trim();
      const venueName = String(req.body?.venueName ?? '').trim();
      const town = String(req.body?.town ?? 'Maseru').trim();
      const mapsUrl = sanitizeMapsUrl(String(req.body?.mapsUrl ?? ''));
      const posterUrl = String(req.body?.posterUrl ?? '').trim();
      const startsAt = String(req.body?.startsAt ?? '');
      const endsAt = String(req.body?.endsAt ?? '');
      const reentryAllowed = req.body?.reentryAllowed !== false;
      const refundPolicy = String(
        req.body?.refundPolicy ?? 'Tickets are non-refundable unless the host cancels the event.'
      ).trim();
      const submitForReview = Boolean(req.body?.submitForReview);
      const ticketTypes = Array.isArray(req.body?.ticketTypes) ? req.body.ticketTypes : [];

      if (!title || !description || !venueName || !startsAt || !endsAt || !posterUrl) {
        res.status(400).json({ error: 'Fill in title, description, venue, dates, and upload a poster.' });
        return;
      }
      if (ticketTypes.length === 0) {
        res.status(400).json({ error: 'Add at least one ticket type.' });
        return;
      }

      const result = await createHostEventAsync({
        hostId: user.id,
        title,
        description,
        category,
        venueName,
        town,
        mapsUrl,
        posterUrl,
        startsAt,
        endsAt,
        reentryAllowed,
        refundPolicy,
        submitForReview,
        ticketTypes,
      });
      res.status(201).json(result);
    })
  );

  app.post(
    '/api/host/events/:id/submit',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const user = req.user!;
      const ev = await getEventByIdAsync(req.params.id);
      if (!ev || (ev.host_id !== user.id && user.role !== 'admin')) {
        res.status(404).json({ error: 'Event not found.' });
        return;
      }

      const types = await getTicketTypesForEventAsync(String(ev.id));
      const isFreeOnly = types.every((t) => Number(t.price_lsl) === 0);

      if (isFreeOnly && !ev.listing_fee_paid && !ev.listing_fee_waived) {
        const settings = await getSettingsMapAsync();
        const fee = settings.listing_fee ?? 10000;
        if (!isPaidPaymentsEnabled()) {
          res.status(503).json({
            error: 'Listing fee payments are disabled until a verified payment provider is configured.',
            requiresListingFee: true,
            listingFeeCents: fee,
          });
          return;
        }
        const mobileRaw = String(req.body?.mobileNumber ?? user.mobile_number ?? '').trim();
        const mobile = normalizeLesothoMobile(mobileRaw);
        if (mobile.length < 11) {
          res.status(400).json({
            error: 'Free events require the M100 upfront listing fee. Enter a valid mobile money number.',
            requiresListingFee: true,
            listingFeeCents: fee,
          });
          return;
        }
        const provider = req.body?.provider === 'ecocash' ? 'ecocash' : 'mpesa';
        const orderId = generateId('ord');
        const orderRef = `ELLIST-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
        const charge = await paymentAdapter.createCharge({
          orderId,
          orderRef,
          amountCents: fee,
          currency: 'LSL',
          mobileNumber: mobile,
          provider,
          description: `Listing fee: ${String(ev.title).slice(0, 40)}`,
        });
        const order = await createFeeOrderAsync({
          orderId,
          orderRef,
          buyerId: user.id,
          eventId: String(ev.id),
          orderKind: 'listing_fee',
          feeCents: fee,
          provider,
          providerReference: charge.providerReference,
          mobile,
        });
        res.json({ requiresPayment: true, order });
        return;
      }

      await setEventPendingReviewAsync(String(ev.id));
      res.json({ ok: true, status: 'pending_review' });
    })
  );

  app.post(
    '/api/host/events/:id/boost',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const user = req.user!;
      const ev = await getEventByIdAsync(req.params.id);
      if (!ev || (ev.host_id !== user.id && user.role !== 'admin')) {
        res.status(404).json({ error: 'Event not found.' });
        return;
      }
      if (!isPaidPaymentsEnabled()) {
        res.status(503).json({
          error: 'Event boost payments are disabled until a verified payment provider is configured.',
        });
        return;
      }
      const settings = await getSettingsMapAsync();
      const boostFee = settings.boost_fee ?? 15000;
      const mobile = normalizeLesothoMobile(String(req.body?.mobileNumber ?? user.mobile_number ?? ''));
      if (mobile.length < 11) {
        res.status(400).json({ error: 'Enter a valid Lesotho mobile money number to pay the M150 boost fee.' });
        return;
      }
      const provider = req.body?.provider === 'ecocash' ? 'ecocash' : 'mpesa';
      const orderId = generateId('ord');
      const orderRef = `ELBOOST-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
      const charge = await paymentAdapter.createCharge({
        orderId,
        orderRef,
        amountCents: boostFee,
        currency: 'LSL',
        mobileNumber: mobile,
        provider,
        description: `7-day boost: ${String(ev.title).slice(0, 40)}`,
      });
      const order = await createFeeOrderAsync({
        orderId,
        orderRef,
        buyerId: user.id,
        eventId: String(ev.id),
        orderKind: 'boost_fee',
        feeCents: boostFee,
        provider,
        providerReference: charge.providerReference,
        mobile,
      });
      res.json({ order });
    })
  );

  app.patch(
    '/api/host/events/:id/ticket-types/:ttId',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      await updateHostTicketTypeAsync({
        eventId: req.params.id,
        ticketTypeId: req.params.ttId,
        actorId: req.user!.id,
        actorRole: req.user!.role,
        priceLsl: req.body?.priceLsl !== undefined ? Number(req.body.priceLsl) : undefined,
        quantityTotal: req.body?.quantityTotal !== undefined ? Number(req.body.quantityTotal) : undefined,
      });
      res.json({ ok: true });
    })
  );

  app.post(
    '/api/host/events/:id/gate-access',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const result = await setEventGateAccessAsync({
        eventId: req.params.id,
        actorId: req.user!.id,
        actorRole: req.user!.role,
      });
      res.json(result);
    })
  );

  app.post(
    '/api/host/events/:id/cancel',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      await cancelHostEventAsync({
        eventId: req.params.id,
        actorId: req.user!.id,
        actorRole: req.user!.role,
      });
      res.json({ ok: true });
    })
  );

  app.get(
    '/api/host/events/:id/dashboard',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const result = await getHostEventDashboardAsync({
        eventId: req.params.id,
        actorId: req.user!.id,
        actorRole: req.user!.role,
      });
      res.json(result);
    })
  );

  app.get(
    '/api/host/events/:id/attendees.csv',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const { eventCode, rows } = await getHostAttendeesCsvAsync({
        eventId: req.params.id,
        actorId: req.user!.id,
        actorRole: req.user!.role,
      });
      const escapeCsv = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const header = 'Holder Name,Ticket Type,Reference Code,Status,Checked In At,Gate\n';
      const body = rows
        .map((r) =>
          [r.holder_name, r.ticket_type, r.reference_code, r.status, r.checked_in_at, r.checked_in_gate]
            .map(escapeCsv)
            .join(',')
        )
        .join('\n');

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${eventCode}-attendees.csv"`);
      res.send(header + body);
    })
  );

  // ---------------- HOST QR SCANNER (AUTHENTICATED HOST) ----------------
  app.post(
    '/api/host/qr-inspect',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const user = req.user!;
      const rawInput = String(req.body?.qrInput ?? '').trim();
      const filterEventId = String(req.body?.eventId ?? '').trim();
      if (!rawInput) {
        res.status(400).json({ error: 'Scan a QR code or enter a ticket reference.' });
        return;
      }
      const inspection = await inspectHostQrAsync({
        actorId: user.id,
        actorRole: user.role,
        actorHostStatus: user.host_status,
        rawInput,
        filterEventId: filterEventId || undefined,
      });
      res.json(inspection);
    })
  );

  app.post(
    '/api/host/qr-confirm-checkin',
    requireAuth,
    asyncHandler(async (req: AuthedRequest, res) => {
      const user = req.user!;
      const ticketId = String(req.body?.ticketId ?? '').trim();
      const action = req.body?.action === 'reentry' ? 'reentry' : 'checkin';
      const gateLabel = String(req.body?.gateLabel ?? 'Host Scanner').trim() || 'Host Scanner';
      const result = await hostCheckinTicketAsync({
        actorId: user.id,
        actorRole: user.role,
        actorHostStatus: user.host_status,
        ticketId,
        action,
        gateLabel,
      });
      res.json(result);
    })
  );

  // ---------------- GATE SCANNER (PIN-PROTECTED, NO ACCOUNT) ----------------
  app.post(
    '/api/gate/:eventCode/verify-pin',
    asyncHandler(async (req, res) => {
      const eventCode = String(req.params.eventCode ?? '').trim().toUpperCase();
      const pin = String(req.body?.pin ?? '').trim();
      const ip = req.ip || 'unknown';
      const rlKey = `${ip}:${eventCode}`;

      const ipCheck = gateIpLimiter.check(ip);
      const ipEventCheck = gateIpEventLimiter.check(rlKey);
      const distEventCheck = gateEventDistributedLimiter.check(eventCode || 'UNKNOWN');

      if (ipCheck.blocked || ipEventCheck.blocked || distEventCheck.blocked) {
        const retryAfter = Math.max(
          ipCheck.retryAfterSeconds,
          ipEventCheck.retryAfterSeconds,
          distEventCheck.retryAfterSeconds
        );
        res.setHeader('Retry-After', String(retryAfter));
        res.status(429).json({ error: 'Too many PIN attempts. Wait 5 minutes before trying again.' });
        return;
      }

      const ev = await findEventByCodeAsync(eventCode);
      if (!ev || !ev.gate_pin_hash) {
        gateIpLimiter.recordFailure(ip);
        res.status(404).json({ error: 'Gate access is not active for this event code.' });
        return;
      }

      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      if (ev.gate_valid_until && String(ev.gate_valid_until) < nowIso) {
        res.status(403).json({ error: 'Gate PIN has expired after event end.' });
        return;
      }

      const candidateHash = hashGatePin(pin, String(ev.id));
      if (candidateHash !== ev.gate_pin_hash) {
        gateIpLimiter.recordFailure(ip);
        gateIpEventLimiter.recordFailure(rlKey);
        gateEventDistributedLimiter.recordFailure(eventCode);
        res.status(401).json({ error: 'Incorrect 6-digit gate PIN.' });
        return;
      }

      gateIpLimiter.reset(ip);
      gateIpEventLimiter.reset(rlKey);
      gateEventDistributedLimiter.reset(eventCode);
      const expiresMs = ev.gate_valid_until
        ? new Date(String(ev.gate_valid_until)).getTime()
        : now + 12 * 3600 * 1000;
      const gateToken = signGateToken(String(ev.id), eventCode, Math.max(expiresMs, now + 3600 * 1000));

      res.json({
        gateToken,
        event: {
          id: ev.id,
          event_code: eventCode,
          title: ev.title,
          venue_name: ev.venue_name,
          starts_at: ev.starts_at,
          reentry_allowed: Boolean(ev.reentry_allowed),
        },
      });
    })
  );

  function requireGateToken(req: Request, res: Response): { eventId: string; eventCode: string } | null {
    const eventCode = String(req.params.eventCode ?? '').trim().toUpperCase();
    const token = String(req.headers['x-gate-token'] ?? '');
    const verified = verifyGateToken(token, eventCode);
    if (!verified) {
      res.status(401).json({ error: 'Gate session expired. Re-enter the 6-digit gate PIN.' });
      return null;
    }
    return verified;
  }

  app.get(
    '/api/gate/:eventCode/stats',
    asyncHandler(async (req, res) => {
      const gate = requireGateToken(req, res);
      if (!gate) return;
      res.json(await getGateStatsAsync(gate.eventId));
    })
  );

  app.post(
    '/api/gate/:eventCode/scan',
    asyncHandler(async (req, res) => {
      const gate = requireGateToken(req, res);
      if (!gate) return;

      const qrTokenRaw = String(req.body?.qrToken ?? '').trim();
      const referenceCodeRaw = String(req.body?.referenceCode ?? '').trim().toUpperCase();
      const holderNameRaw = String(req.body?.holderName ?? '').trim();
      const gateLabel = String(req.body?.gateLabel ?? 'Main Gate').trim() || 'Main Gate';

      if (!qrTokenRaw && !(referenceCodeRaw && holderNameRaw)) {
        res.status(400).json({
          result: 'invalid',
          reason: 'Provide a QR scan or both reference code and holder name.',
        });
        return;
      }

      const scanResult = await gateScanTicketAsync({
        assignedEventId: gate.eventId,
        qrTokenRaw,
        referenceCodeRaw,
        holderNameRaw,
        gateLabel,
      });
      res.json(scanResult);
    })
  );

  app.post(
    '/api/gate/:eventCode/reentry',
    asyncHandler(async (req, res) => {
      const gate = requireGateToken(req, res);
      if (!gate) return;
      const ticketId = String(req.body?.ticketId ?? '');
      const gateLabel = String(req.body?.gateLabel ?? 'Main Gate').trim() || 'Main Gate';
      res.json(
        await logGateReentryAsync({
          assignedEventId: gate.eventId,
          ticketId,
          gateLabel,
        })
      );
    })
  );

  app.get(
    '/api/gate/:eventCode/offline-bundle',
    asyncHandler(async (req, res) => {
      const gate = requireGateToken(req, res);
      if (!gate) return;
      const rows = await getGateOfflineBundleAsync(gate.eventId);
      res.json({ downloadedAt: new Date().toISOString(), tickets: rows });
    })
  );

  app.post(
    '/api/gate/:eventCode/sync-offline',
    asyncHandler(async (req, res) => {
      const gate = requireGateToken(req, res);
      if (!gate) return;
      const scans = Array.isArray(req.body?.scans)
        ? (req.body.scans as Array<{
            referenceCode: string;
            action: 'checkin' | 'reentry';
            gateLabel: string;
            at: string;
          }>)
        : [];
      res.json(
        await syncOfflineGateScansAsync({
          assignedEventId: gate.eventId,
          scans,
        })
      );
    })
  );

  // ---------------- ADMIN PANEL ----------------
  app.get(
    '/api/admin/overview',
    requireAdmin,
    asyncHandler(async (_req, res) => {
      const overview = await getAdminOverviewAsync();
      res.json({
        ...overview,
        devSqliteBackupExportEnabled: !isProduction() && getDatabaseDriver() === 'sqlite',
      });
    })
  );

  // Temporary development-only encrypted SQLite backup export (removed after Stage C.2 cutover)
  app.post(
    '/api/admin/backup/encrypted-export',
    asyncHandler(async (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      if (isProduction()) {
        res.status(403).json({
          error: 'Temporary encrypted backup export is disabled in production.',
        });
        return;
      }
      next();
    }),
    requireAdmin,
    asyncHandler(async (req: AuthedRequest, res) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.setHeader('X-Content-Type-Options', 'nosniff');

      if (isProduction()) {
        res.status(403).json({
          error: 'Temporary encrypted backup export is disabled in production.',
        });
        return;
      }

      if (getDatabaseDriver() !== 'sqlite') {
        res.status(400).json({
          error: 'Encrypted SQLite backup export is only available while DB_DRIVER=sqlite.',
        });
        return;
      }

      const ip = req.ip || 'unknown';
      const adminUser = req.user!;
      const ipFailCheck = backupExportIpLimiter.check(ip);
      const adminFailCheck = backupExportAdminLimiter.check(adminUser.id);
      const runCheck = backupExportRunLimiter.check(adminUser.id);
      if (ipFailCheck.blocked || adminFailCheck.blocked || runCheck.blocked) {
        const retryAfter = Math.max(
          ipFailCheck.retryAfterSeconds,
          adminFailCheck.retryAfterSeconds,
          runCheck.retryAfterSeconds
        );
        res.setHeader('Retry-After', String(retryAfter));
        res.status(429).json({
          error: 'Too many backup export attempts. Please wait before trying again.',
        });
        return;
      }

      const currentPassword =
        typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
      if (!currentPassword || currentPassword.length > 256) {
        res.status(400).json({
          error: 'Fresh administrator password verification is required before every backup export.',
        });
        return;
      }

      const adminRecord = await findAdminForLoginAsync(adminUser.email);
      if (
        !adminRecord ||
        !adminRecord.password_hash ||
        !verifyPassword(currentPassword, String(adminRecord.password_hash))
      ) {
        backupExportIpLimiter.recordFailure(ip);
        backupExportAdminLimiter.recordFailure(adminUser.id);
        await recordAdminAuditAsync({
          adminId: adminUser.id,
          action: 'backup_export_reauth_failed',
          targetType: 'database',
          targetId: 'sqlite',
          ipAddress: ip,
        });
        res.status(403).json({
          error: 'Administrator password verification failed.',
        });
        return;
      }

      backupExportIpLimiter.reset(ip);
      backupExportAdminLimiter.reset(adminUser.id);
      const runAttempt = backupExportRunLimiter.consume(adminUser.id);
      if (runAttempt.blocked) {
        res.setHeader('Retry-After', String(runAttempt.retryAfterSeconds));
        res.status(429).json({
          error: 'Too many backup export requests. Please wait before trying again.',
        });
        return;
      }

      try {
        const exportResult = createPublicKeyEncryptedSqliteBackupBuffer(
          getActiveSqliteDbPath() ?? undefined,
          req.body?.publicKeyPem
        );

        await recordAdminAuditAsync({
          adminId: adminUser.id,
          action: 'export_encrypted_backup',
          targetType: 'database',
          targetId: 'sqlite',
          metadata: {
            sha256Prefix: exportResult.sha256.slice(0, 12),
            encryptedBytes: exportResult.encryptedSizeBytes,
            tablesVerified: Object.keys(exportResult.tableCounts).length,
          },
          ipAddress: ip,
        });

        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${exportResult.filename}"`);
        res.setHeader('X-Backup-Sha256', exportResult.sha256);
        res.setHeader('X-Backup-Tables-Json', JSON.stringify(exportResult.tableCounts));
        res.status(200).send(exportResult.encryptedBuffer);
      } catch (err) {
        if (err instanceof BackupExportValidationError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        throw err;
      }
    })
  );

  app.get(
    '/api/admin/verifications/:userId/document',
    requireAdmin,
    asyncHandler(async (req, res) => {
      const row = await getAdminVerificationDocAsync(req.params.userId);
      if (!row) {
        res.status(404).json({ error: 'Verification record not found.' });
        return;
      }
      res.json(row);
    })
  );

  app.post(
    '/api/admin/verifications/:userId/decision',
    requireAdmin,
    asyncHandler(async (req: AuthedRequest, res) => {
      const decision = req.body?.decision === 'approved' ? 'approved' : 'rejected';
      await decideHostVerificationAsync({
        adminId: req.user!.id,
        userId: req.params.userId,
        decision,
        ipAddress: req.ip || '',
      });
      res.json({ ok: true });
    })
  );

  app.post(
    '/api/admin/events/:id/decision',
    requireAdmin,
    asyncHandler(async (req: AuthedRequest, res) => {
      const decision = req.body?.decision === 'live' ? 'live' : 'rejected';
      const reason = String(req.body?.reason ?? '').trim();
      await decideAdminEventAsync({
        adminId: req.user!.id,
        eventId: req.params.id,
        decision,
        reason,
        ipAddress: req.ip || '',
      });
      res.json({ ok: true });
    })
  );

  app.patch(
    '/api/admin/events/:id/flags',
    requireAdmin,
    asyncHandler(async (req: AuthedRequest, res) => {
      await updateAdminEventFlagsAsync({
        adminId: req.user!.id,
        eventId: req.params.id,
        manualPaymentEnabled:
          typeof req.body?.manualPaymentEnabled === 'boolean' ? req.body.manualPaymentEnabled : undefined,
        listingFeeWaived:
          typeof req.body?.listingFeeWaived === 'boolean' ? req.body.listingFeeWaived : undefined,
        ipAddress: req.ip || '',
      });
      res.json({ ok: true });
    })
  );

  app.post(
    '/api/admin/payments/:orderId/confirm',
    requireAdmin,
    asyncHandler(async (req: AuthedRequest, res) => {
      const order = await getOrderByIdAsync(req.params.orderId);
      if (!order) {
        res.status(404).json({ error: 'Order not found.' });
        return;
      }
      if (!isPaidPaymentsEnabled() && String(order.provider) !== 'manual' && Number(order.total) > 0) {
        res.status(503).json({
          error: 'Paid payment confirmation is disabled until a verified payment provider is configured.',
        });
        return;
      }
      const result = await finalizeOrderFromProviderResultAsync({
        providerReference: String(order.provider_reference),
        status: 'paid',
        amountCents: Number(order.total),
        currency: 'LSL',
        rawPayload: { adminConfirmedBy: req.user?.id, confirmedAt: new Date().toISOString() },
      });
      await recordAdminAuditAsync({
        adminId: req.user!.id,
        action: 'payment_confirmed_manually',
        targetType: 'order',
        targetId: String(order.id),
        metadata: { orderRef: order.order_ref },
        ipAddress: req.ip || '',
      });
      res.json({ ok: true, result });
    })
  );

  app.post(
    '/api/admin/payments/:orderId/refund',
    requireAdmin,
    asyncHandler(async (req: AuthedRequest, res) => {
      const order = await getOrderByIdAsync(req.params.orderId);
      if (!order) {
        res.status(404).json({ error: 'Order not found.' });
        return;
      }
      if (!isPaidPaymentsEnabled() && String(order.provider) !== 'manual') {
        res.status(503).json({
          error: 'Automated provider refunds are disabled until a verified payment provider is configured.',
        });
        return;
      }
      const refundRes =
        String(order.provider) === 'manual'
          ? { refundReference: `MANUAL-REF-${Date.now()}`, status: 'refunded' as const }
          : await paymentAdapter.refund({
              providerReference: String(order.provider_reference),
              amountCents: Number(order.total),
              reason: 'Event cancelled / Admin refund',
            });
      await refundOrderByAdminAsync({
        adminId: req.user!.id,
        orderId: String(order.id),
        buyerId: String(order.buyer_id),
        orderRef: String(order.order_ref),
        refundRes,
        ipAddress: req.ip || '',
      });
      res.json({ ok: true, refundReference: refundRes.refundReference });
    })
  );

  app.post(
    '/api/admin/payouts/:payoutId/pay',
    requireAdmin,
    asyncHandler(async (req: AuthedRequest, res) => {
      if (!isPaidPaymentsEnabled()) {
        res.status(503).json({
          error: 'Host payout settlement is disabled until a verified payment provider is configured.',
        });
        return;
      }
      const payout = await getPayoutWithHostMobileAsync(req.params.payoutId);
      if (!payout) {
        res.status(404).json({ error: 'Payout not found.' });
        return;
      }
      const paidRef =
        String(req.body?.paidReference ?? '').trim() || `MPESA-PAYOUT-${Date.now().toString().slice(-6)}`;
      await markPayoutPaidAsync({
        adminId: req.user!.id,
        payoutId: String(payout.id),
        hostId: String(payout.host_id),
        hostMobile: String(payout.mobile_number),
        netCents: Number(payout.net),
        paidRef,
        ipAddress: req.ip || '',
      });
      res.json({ ok: true });
    })
  );

  app.post(
    '/api/admin/comments/:id/hide',
    requireAdmin,
    asyncHandler(async (req: AuthedRequest, res) => {
      await adminHideCommentAsync({
        adminId: req.user!.id,
        commentId: req.params.id,
        ipAddress: req.ip || '',
      });
      res.json({ ok: true });
    })
  );

  app.post(
    '/api/admin/reports/:id/resolve',
    requireAdmin,
    asyncHandler(async (req: AuthedRequest, res) => {
      await adminResolveReportAsync({
        adminId: req.user!.id,
        reportId: req.params.id,
        ipAddress: req.ip || '',
      });
      res.json({ ok: true });
    })
  );

  app.post(
    '/api/admin/users/:id/suspend',
    requireAdmin,
    asyncHandler(async (req: AuthedRequest, res) => {
      const targetId = req.params.id;
      if (targetId === req.user!.id) {
        res.status(400).json({ error: 'Cannot suspend your own admin account.' });
        return;
      }
      const suspend = Boolean(req.body?.suspended);
      await adminSuspendUserAsync({
        adminId: req.user!.id,
        targetId,
        suspend,
        ipAddress: req.ip || '',
      });
      res.json({ ok: true });
    })
  );

  app.patch(
    '/api/admin/settings',
    requireAdmin,
    asyncHandler(async (req: AuthedRequest, res) => {
      const allowedKeys = [
        'service_fee_percent',
        'service_fee_min',
        'listing_fee',
        'boost_fee',
        'reservation_minutes',
        'payout_hold_hours',
      ];
      const updates: Record<string, number> = {};
      for (const k of allowedKeys) {
        if (req.body?.[k] !== undefined) {
          const val = Math.max(0, Math.round(Number(req.body[k])));
          if (!Number.isNaN(val)) {
            updates[k] = val;
          }
        }
      }
      const settings = await adminUpdateSettingsAsync({
        adminId: req.user!.id,
        updates,
        ipAddress: req.ip || '',
      });
      res.json({ settings });
    })
  );

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    if (err instanceof HttpError || err instanceof StoreError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    if (err instanceof PgPersistenceError) {
      console.error(`PostgreSQL API error (code=${err.sqlState}, category=${err.category}).`);
      if (err.category === 'constraint' && err.sqlState === '23505') {
        res.status(409).json({ error: 'A conflicting record already exists.' });
        return;
      }
      res.status(503).json({ error: 'Database operation temporarily unavailable. Please try again.' });
      return;
    }
    console.error('Unhandled API error:', err instanceof Error ? err.message : 'Unknown error');
    res.status(500).json({ error: 'Internal server error.' });
  });
}
