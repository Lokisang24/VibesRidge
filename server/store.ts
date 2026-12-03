import { getDatabaseDriver, isPaidPaymentsEnabled } from './config.ts';
import {
  generateGatePin,
  generateId,
  generatePasswordResetToken,
  generateSessionToken,
  hashGatePin,
  hashPassword,
  sha256,
} from './crypto.ts';
import {
  createNotification,
  db,
  getSettingsMap,
  recordAdminAudit,
  withTransaction,
} from './db.ts';
import {
  asIso,
  asIsoOrNull,
  pgAdminHideComment,
  pgAdminResolveReport,
  pgAdminSuspendUser,
  pgAdminUpdateSettings,
  pgCancelHostEvent,
  pgConsumePasswordResetToken,
  pgCreateComment,
  pgCreateFeeOrder,
  pgCreateHostEvent,
  pgCreateReport,
  pgCreateSession,
  pgDecideAdminEvent,
  pgDecideHostVerification,
  pgDeleteProfileAccount,
  pgFindAdminForLogin,
  pgFindEventByCode,
  pgFindProfileForLogin,
  pgGateScanTicket,
  pgGetAdminOverview,
  pgGetAdminVerificationDoc,
  pgGetEventById,
  pgGetGateOfflineBundle,
  pgGetGateStats,
  pgGetHostAttendeesCsv,
  pgGetHostEventDashboard,
  pgGetNotificationsAndEmails,
  pgGetOrderById,
  pgGetOrderByProviderRef,
  pgGetPayoutWithHostMobile,
  pgGetPublicEventDetail,
  pgGetSettingsMap,
  pgGetTicketsByOrderId,
  pgGetTicketTypesForEvent,
  pgHideCommentByActor,
  pgHostCheckinTicket,
  pgInspectHostQr,
  pgInvalidatePasswordResetToken,
  pgIssuePasswordResetToken,
  pgListHostEventsAndPayouts,
  pgListMyOrders,
  pgListMyTickets,
  pgListPublicEvents,
  pgLogGateReentry,
  pgLogPaymentEvent,
  pgMarkAllNotificationsRead,
  pgMarkPayoutPaid,
  pgRecordAdminAudit,
  pgRefundOrderByAdmin,
  pgRegisterAttendee,
  pgReserveTicketsForOrder,
  pgResolveSession,
  pgRevokeSession,
  pgSetEventGateAccess,
  pgSetEventPendingReview,
  pgSetOrderPendingManual,
  pgSetOrderProviderRefAndLog,
  pgSubmitHostVerification,
  pgSyncOfflineGateScans,
  pgToggleReaction,
  pgUpdateAdminEventFlags,
  pgUpdateHostTicketType,
  pgUpdateProfile,
  StoreError,
  type PgCheckoutItemInput,
  type PgUserProfile,
} from './pg-store.ts';
import { withPgTransaction } from './pg.ts';
import { calculateTicketServiceFee } from './pricing.ts';

export { StoreError };
export type { PgCheckoutItemInput, PgUserProfile };

export interface AuthUser {
  id: string;
  full_name: string;
  email: string;
  mobile_number: string;
  avatar_url: string;
  role: 'attendee' | 'host' | 'admin';
  host_status: 'none' | 'pending' | 'approved' | 'rejected';
  business_name: string;
  is_suspended: number | boolean;
  created_at: string;
}

function isPgDriver(): boolean {
  return getDatabaseDriver() === 'postgres';
}

function getComputedTicketTypesSqlite(eventId: string) {
  const nowIso = new Date().toISOString();
  const types = db
    .prepare(
      'SELECT id, event_id, name, price_lsl, quantity_total, sales_end_at FROM ticket_types WHERE event_id = ? ORDER BY price_lsl ASC'
    )
    .all(eventId) as Array<{
    id: string;
    event_id: string;
    name: string;
    price_lsl: number;
    quantity_total: number;
    sales_end_at: string;
  }>;

  return types.map((tt) => {
    const soldRow = db
      .prepare("SELECT COUNT(*) as c FROM tickets WHERE ticket_type_id = ? AND status IN ('valid', 'checked_in')")
      .get(tt.id) as { c: number };
    const reservedRow = db
      .prepare('SELECT COALESCE(SUM(quantity), 0) as c FROM reservations WHERE ticket_type_id = ? AND expires_at > ?')
      .get(tt.id, nowIso) as { c: number };
    const sold = soldRow.c;
    const reserved = reservedRow.c;
    const remaining = Math.max(0, tt.quantity_total - sold - reserved);
    return {
      ...tt,
      sold_count: sold,
      reserved_count: reserved,
      remaining,
    };
  });
}

// ---------------- SETTINGS & AUDIT ----------------

export async function getSettingsMapAsync(): Promise<Record<string, number>> {
  if (isPgDriver()) {
    return pgGetSettingsMap();
  }
  return getSettingsMap();
}

export async function recordAdminAuditAsync(params: {
  adminId?: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  metadata?: Record<string, unknown>;
  ipAddress?: string;
}): Promise<void> {
  if (isPgDriver()) {
    await withPgTransaction(async (tx) => {
      await pgRecordAdminAudit(tx, params);
    });
    return;
  }
  recordAdminAudit(params);
}

// ---------------- AUTH, SESSIONS, PROFILES & PASSWORD RECOVERY ----------------

export async function createSessionAsync(userId: string): Promise<string> {
  if (isPgDriver()) {
    return pgCreateSession(userId, 14);
  }
  const token = generateSessionToken();
  const tokenHash = sha256(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 14 * 86400 * 1000).toISOString();
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)').run(
    tokenHash,
    userId,
    expiresAt,
    now.toISOString()
  );
  return token;
}

export async function resolveSessionAsync(token: string | null): Promise<AuthUser | undefined> {
  if (!token) return undefined;
  if (isPgDriver()) {
    return pgResolveSession(token);
  }
  const tokenHash = sha256(token);
  const nowIso = new Date().toISOString();
  const row = db
    .prepare(
      `SELECT p.id, p.full_name, p.email, p.mobile_number, p.avatar_url, p.role, p.host_status, p.business_name, p.is_suspended, p.created_at
       FROM sessions s
       JOIN profiles p ON p.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`
    )
    .get(tokenHash, nowIso) as AuthUser | undefined;
  if (!row || row.is_suspended) return undefined;
  return row;
}

export async function revokeSessionAsync(token: string): Promise<void> {
  if (!token) return;
  if (isPgDriver()) {
    await pgRevokeSession(token);
    return;
  }
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

export async function findAdminForLoginAsync(
  email: string
): Promise<Record<string, unknown> | undefined> {
  if (isPgDriver()) {
    return pgFindAdminForLogin(email);
  }
  return db.prepare("SELECT * FROM profiles WHERE email = ? AND role = 'admin'").get(email) as
    | Record<string, unknown>
    | undefined;
}

export async function findProfileForLoginAsync(
  email: string
): Promise<Record<string, unknown> | undefined> {
  if (isPgDriver()) {
    return pgFindProfileForLogin(email);
  }
  return db.prepare('SELECT * FROM profiles WHERE email = ?').get(email) as
    | Record<string, unknown>
    | undefined;
}

export async function registerAttendeeAsync(params: {
  fullName: string;
  email: string;
  password: string;
  mobileNumber: string;
}): Promise<{ token: string; user: AuthUser }> {
  if (isPgDriver()) {
    const res = await pgRegisterAttendee(params);
    return {
      token: res.token,
      user: {
        ...res.user,
        created_at: asIso(res.user.created_at),
      },
    };
  }
  const existing = db.prepare('SELECT 1 FROM profiles WHERE email = ?').get(params.email);
  if (existing) {
    throw new StoreError(409, 'An account with this email already exists.');
  }

  const userId = generateId('usr');
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT INTO profiles (id, full_name, email, password_hash, mobile_number, role, host_status, consent_accepted_at, created_at)
     VALUES (?, ?, ?, ?, ?, 'attendee', 'none', ?, ?)`
  ).run(userId, params.fullName, params.email, hashPassword(params.password), params.mobileNumber, nowIso, nowIso);

  const token = await createSessionAsync(userId);
  const user = db
    .prepare(
      'SELECT id, full_name, email, mobile_number, avatar_url, role, host_status, business_name, is_suspended, created_at FROM profiles WHERE id = ?'
    )
    .get(userId) as unknown as AuthUser;
  return { token, user };
}

export async function updateProfileAsync(
  userId: string,
  params: { fullName: string; mobileNumber: string; businessName: string }
): Promise<AuthUser> {
  if (isPgDriver()) {
    const updated = await pgUpdateProfile(userId, params);
    return { ...updated, created_at: asIso(updated.created_at) };
  }
  db.prepare('UPDATE profiles SET full_name = ?, mobile_number = ?, business_name = ? WHERE id = ?').run(
    params.fullName,
    params.mobileNumber,
    params.businessName,
    userId
  );
  const updated = db
    .prepare(
      'SELECT id, full_name, email, mobile_number, avatar_url, role, host_status, business_name, is_suspended, created_at FROM profiles WHERE id = ?'
    )
    .get(userId) as unknown as AuthUser | undefined;
  if (!updated) throw new StoreError(404, 'Account not found.');
  return updated;
}

export async function submitHostVerificationAsync(
  userId: string,
  params: { fullName: string; mobileNumber: string; businessName: string; idDocumentData: string }
): Promise<AuthUser> {
  if (isPgDriver()) {
    const updated = await pgSubmitHostVerification(userId, params);
    return { ...updated, created_at: asIso(updated.created_at) };
  }
  db.prepare(
    `UPDATE profiles
     SET full_name = ?, mobile_number = ?, business_name = ?, id_document_data = ?, id_document_path = ?, host_status = 'pending'
     WHERE id = ?`
  ).run(
    params.fullName,
    params.mobileNumber,
    params.businessName,
    params.idDocumentData,
    `private/id_${userId}`,
    userId
  );
  const updated = db
    .prepare(
      'SELECT id, full_name, email, mobile_number, avatar_url, role, host_status, business_name, is_suspended, created_at FROM profiles WHERE id = ?'
    )
    .get(userId) as unknown as AuthUser | undefined;
  if (!updated) throw new StoreError(404, 'Account not found.');
  return updated;
}

export async function deleteProfileAccountAsync(userId: string): Promise<void> {
  if (isPgDriver()) {
    await pgDeleteProfileAccount(userId);
    return;
  }
  const activeOrders = db
    .prepare("SELECT COUNT(*) as c FROM orders WHERE buyer_id = ? AND status IN ('pending', 'needs_review')")
    .get(userId) as { c: number };
  if (activeOrders.c > 0) {
    throw new StoreError(400, 'Wait for pending payments to settle before deleting your account.');
  }

  withTransaction(() => {
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    db.prepare(
      `UPDATE profiles
       SET full_name = 'Deleted User', email = ?, mobile_number = '', avatar_url = '', id_document_data = '', is_suspended = 1
       WHERE id = ?`
    ).run(`deleted_${userId}@anonymized.ls`, userId);
  });
}

export async function issuePasswordResetTokenAsync(params: {
  email: string;
  ipAddress: string;
}): Promise<
  | { outcome: 'ignored' }
  | { outcome: 'admin_blocked' }
  | { outcome: 'issued'; tokenId: string; rawToken: string; fullName: string; email: string }
> {
  if (isPgDriver()) {
    return pgIssuePasswordResetToken(params);
  }
  const profile = db
    .prepare('SELECT id, full_name, email, role, is_suspended FROM profiles WHERE email = ?')
    .get(params.email) as
    | { id: string; full_name: string; email: string; role: string; is_suspended: number }
    | undefined;

  if (!profile || profile.is_suspended) {
    return { outcome: 'ignored' };
  }

  if (profile.role === 'admin') {
    recordAdminAudit({
      adminId: null,
      action: 'admin_self_reset_blocked',
      targetType: 'profile',
      targetId: profile.id,
      metadata: { via: 'forgot_password_endpoint' },
      ipAddress: params.ipAddress,
    });
    return { outcome: 'admin_blocked' };
  }

  const rawToken = generatePasswordResetToken();
  const tokenHash = sha256(rawToken);
  const tokenId = generateId('prt');
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + 30 * 60 * 1000).toISOString();

  withTransaction(() => {
    db.prepare('UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(
      nowIso,
      profile.id
    );
    db.prepare(
      `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, used_at, created_at, requested_ip)
       VALUES (?, ?, ?, ?, NULL, ?, ?)`
    ).run(tokenId, profile.id, tokenHash, expiresAt, nowIso, params.ipAddress);
  });

  return {
    outcome: 'issued',
    tokenId,
    rawToken,
    fullName: profile.full_name,
    email: profile.email,
  };
}

export async function invalidatePasswordResetTokenAsync(tokenId: string): Promise<void> {
  if (isPgDriver()) {
    await pgInvalidatePasswordResetToken(tokenId);
    return;
  }
  db.prepare('UPDATE password_reset_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL').run(
    new Date().toISOString(),
    tokenId
  );
}

export async function consumePasswordResetTokenAsync(params: {
  rawToken: string;
  newPassword: string;
  confirmPassword: string;
}): Promise<void> {
  if (isPgDriver()) {
    await pgConsumePasswordResetToken(params);
    return;
  }

  const token = params.rawToken.trim();
  if (!token) {
    throw new StoreError(400, 'Password reset token is missing or invalid.');
  }
  if (params.newPassword.length < 8 || params.newPassword.length > 128) {
    throw new StoreError(400, 'New password must be between 8 and 128 characters long.');
  }
  if (params.newPassword !== params.confirmPassword) {
    throw new StoreError(400, 'Password confirmation does not match.');
  }

  const tokenHash = sha256(token);
  const nowIso = new Date().toISOString();

  withTransaction(() => {
    const row = db
      .prepare(
        `SELECT prt.id, prt.user_id, prt.expires_at, prt.used_at, p.role, p.is_suspended
         FROM password_reset_tokens prt
         JOIN profiles p ON p.id = prt.user_id
         WHERE prt.token_hash = ?`
      )
      .get(tokenHash) as
      | {
          id: string;
          user_id: string;
          expires_at: string;
          used_at: string | null;
          role: string;
          is_suspended: number;
        }
      | undefined;

    if (!row) {
      throw new StoreError(400, 'This password reset link is invalid or has expired.');
    }
    if (row.role === 'admin') {
      db.prepare('UPDATE password_reset_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL').run(
        nowIso,
        row.id
      );
      throw new StoreError(403, 'Administrator passwords cannot be reset through self-service recovery.');
    }
    if (row.is_suspended) {
      throw new StoreError(403, 'This account has been suspended. Contact support.');
    }
    if (row.used_at !== null) {
      throw new StoreError(400, 'This password reset link has already been used or replaced.');
    }
    if (row.expires_at <= nowIso) {
      throw new StoreError(400, 'This password reset link has expired. Please request a new one.');
    }

    const claimed = db
      .prepare(
        'UPDATE password_reset_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?'
      )
      .run(nowIso, row.id, nowIso);
    if (claimed.changes !== 1) {
      throw new StoreError(400, 'This password reset link is invalid, expired, or already used.');
    }

    db.prepare('UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(
      nowIso,
      row.user_id
    );
    db.prepare('UPDATE profiles SET password_hash = ? WHERE id = ?').run(
      hashPassword(params.newPassword),
      row.user_id
    );
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.user_id);
  });
}

// ---------------- EVENT DISCOVERY, REACTIONS, COMMENTS & REPORTS ----------------

export async function listPublicEventsAsync(params: {
  viewerId?: string | null;
  q: string;
  category: string;
  town: string;
  dateFilter: string;
}): Promise<Array<Record<string, unknown>>> {
  if (isPgDriver()) {
    return pgListPublicEvents(params);
  }

  const nowIso = new Date().toISOString();
  const rows = db
    .prepare(
      `SELECT e.*, p.full_name as host_name, p.business_name as host_business_name, p.host_status
       FROM events e
       JOIN profiles p ON p.id = e.host_id
       WHERE e.status = 'live' AND e.ends_at >= ?
       ORDER BY
         CASE WHEN e.is_boosted_until IS NOT NULL AND e.is_boosted_until > ? THEN 0 ELSE 1 END,
         e.starts_at ASC`
    )
    .all(nowIso, nowIso) as Array<Record<string, unknown>>;

  const now = new Date();
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const endOfToday = new Date(now);
  endOfToday.setHours(23, 59, 59, 999);
  const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);

  const day = now.getDay();
  const daysUntilSat = (6 - day + 7) % 7;
  const weekendStart = new Date(startOfToday);
  if (day === 0) {
    weekendStart.setDate(weekendStart.getDate() - 1);
  } else if (day !== 6) {
    weekendStart.setDate(weekendStart.getDate() + Math.max(0, daysUntilSat - 1));
  }
  const weekendEnd = new Date(weekendStart);
  weekendEnd.setDate(weekendStart.getDate() + (day === 0 ? 1 : 2));
  weekendEnd.setHours(23, 59, 59, 999);

  const q = params.q.toLowerCase();
  return rows
    .filter((ev) => {
      if (q && !String(ev.title).toLowerCase().includes(q) && !String(ev.venue_name).toLowerCase().includes(q)) {
        return false;
      }
      if (params.category && params.category !== 'All' && ev.category !== params.category) return false;
      if (params.town && params.town !== 'All' && ev.town !== params.town) return false;
      if (params.dateFilter) {
        const st = new Date(String(ev.starts_at));
        if (params.dateFilter === 'today' && (st < startOfToday || st > endOfToday)) return false;
        if (params.dateFilter === 'weekend' && (st < weekendStart || st > weekendEnd)) return false;
        if (params.dateFilter === 'month' && (st < startOfToday || st > endOfMonth)) return false;
      }
      return true;
    })
    .map((ev) => {
      const eventId = String(ev.id);
      const ticketTypes = getComputedTicketTypesSqlite(eventId);
      const lowestPrice = ticketTypes.length > 0 ? Math.min(...ticketTypes.map((t) => t.price_lsl)) : 0;
      const remainingTotal = ticketTypes.reduce((acc, t) => acc + t.remaining, 0);
      const likeCount = (
        db.prepare("SELECT COUNT(*) as c FROM reactions WHERE event_id = ? AND type = 'like'").get(eventId) as {
          c: number;
        }
      ).c;
      const goingCount = (
        db.prepare("SELECT COUNT(*) as c FROM reactions WHERE event_id = ? AND type = 'going'").get(eventId) as {
          c: number;
        }
      ).c;
      const commentCount = (
        db.prepare("SELECT COUNT(*) as c FROM comments WHERE event_id = ? AND status = 'visible'").get(eventId) as {
          c: number;
        }
      ).c;

      let viewerLiked = false;
      let viewerGoing = false;
      if (params.viewerId) {
        viewerLiked = Boolean(
          db
            .prepare("SELECT 1 FROM reactions WHERE user_id = ? AND event_id = ? AND type = 'like'")
            .get(params.viewerId, eventId)
        );
        viewerGoing = Boolean(
          db
            .prepare("SELECT 1 FROM reactions WHERE user_id = ? AND event_id = ? AND type = 'going'")
            .get(params.viewerId, eventId)
        );
      }

      const { gate_pin_hash: _gph, ...safeEv } = ev;
      return {
        ...safeEv,
        reentry_allowed: Boolean(ev.reentry_allowed),
        manual_payment_enabled: Boolean(ev.manual_payment_enabled),
        is_boosted: Boolean(ev.is_boosted_until && String(ev.is_boosted_until) > nowIso),
        host_verified: ev.host_status === 'approved',
        lowest_price_lsl: lowestPrice,
        remaining_total: remainingTotal,
        like_count: likeCount,
        going_count: goingCount,
        comment_count: commentCount,
        viewer_liked: viewerLiked,
        viewer_going: viewerGoing,
        ticket_types: ticketTypes,
      };
    });
}

export async function getPublicEventDetailAsync(params: {
  eventId: string;
  viewer?: { id: string; role: string } | null;
}): Promise<Record<string, unknown>> {
  if (isPgDriver()) {
    return pgGetPublicEventDetail(params);
  }
  const ev = db
    .prepare(
      `SELECT e.*, p.full_name as host_name, p.business_name as host_business_name, p.host_status
       FROM events e
       JOIN profiles p ON p.id = e.host_id
       WHERE e.id = ?`
    )
    .get(params.eventId) as Record<string, unknown> | undefined;

  if (!ev) throw new StoreError(404, 'Event not found.');
  const canViewUnpublished =
    params.viewer && (params.viewer.role === 'admin' || params.viewer.id === ev.host_id);
  if (ev.status !== 'live' && !canViewUnpublished) {
    throw new StoreError(404, 'Event not found.');
  }

  const eventId = String(ev.id);
  const ticketTypes = getComputedTicketTypesSqlite(eventId);
  const comments = db
    .prepare(
      `SELECT c.id, c.user_id, c.text, c.status, c.created_at, p.full_name as author_name, p.role as author_role
       FROM comments c
       JOIN profiles p ON p.id = c.user_id
       WHERE c.event_id = ? AND c.status = 'visible'
       ORDER BY c.created_at DESC`
    )
    .all(eventId);

  const likeCount = (
    db.prepare("SELECT COUNT(*) as c FROM reactions WHERE event_id = ? AND type = 'like'").get(eventId) as { c: number }
  ).c;
  const goingCount = (
    db.prepare("SELECT COUNT(*) as c FROM reactions WHERE event_id = ? AND type = 'going'").get(eventId) as { c: number }
  ).c;

  let viewerLiked = false;
  let viewerGoing = false;
  if (params.viewer) {
    viewerLiked = Boolean(
      db
        .prepare("SELECT 1 FROM reactions WHERE user_id = ? AND event_id = ? AND type = 'like'")
        .get(params.viewer.id, eventId)
    );
    viewerGoing = Boolean(
      db
        .prepare("SELECT 1 FROM reactions WHERE user_id = ? AND event_id = ? AND type = 'going'")
        .get(params.viewer.id, eventId)
    );
  }

  const { gate_pin_hash: _gph, ...safeEv } = ev;
  return {
    ...safeEv,
    reentry_allowed: Boolean(ev.reentry_allowed),
    manual_payment_enabled: Boolean(ev.manual_payment_enabled),
    host_verified: ev.host_status === 'approved',
    like_count: likeCount,
    going_count: goingCount,
    viewer_liked: viewerLiked,
    viewer_going: viewerGoing,
    ticket_types: ticketTypes,
    comments,
  };
}

export async function toggleReactionAsync(params: {
  userId: string;
  eventId: string;
  type: 'like' | 'going';
}): Promise<{ active: boolean; like_count: number; going_count: number }> {
  if (isPgDriver()) {
    return pgToggleReaction(params);
  }
  const ev = db.prepare("SELECT id FROM events WHERE id = ? AND status = 'live'").get(params.eventId);
  if (!ev) throw new StoreError(404, 'Event not found.');

  const existing = db
    .prepare('SELECT 1 FROM reactions WHERE user_id = ? AND event_id = ? AND type = ?')
    .get(params.userId, params.eventId, params.type);

  if (existing) {
    db.prepare('DELETE FROM reactions WHERE user_id = ? AND event_id = ? AND type = ?').run(
      params.userId,
      params.eventId,
      params.type
    );
  } else {
    db.prepare('INSERT INTO reactions (user_id, event_id, type, created_at) VALUES (?, ?, ?, ?)').run(
      params.userId,
      params.eventId,
      params.type,
      new Date().toISOString()
    );
  }

  const likeCount = (
    db.prepare("SELECT COUNT(*) as c FROM reactions WHERE event_id = ? AND type = 'like'").get(params.eventId) as {
      c: number;
    }
  ).c;
  const goingCount = (
    db.prepare("SELECT COUNT(*) as c FROM reactions WHERE event_id = ? AND type = 'going'").get(params.eventId) as {
      c: number;
    }
  ).c;
  return { active: !existing, like_count: likeCount, going_count: goingCount };
}

export async function createCommentAsync(params: {
  userId: string;
  userFullName: string;
  userRole: string;
  eventId: string;
  text: string;
}): Promise<Record<string, unknown>> {
  if (isPgDriver()) {
    return pgCreateComment(params);
  }
  const ev = db.prepare("SELECT id, host_id, title FROM events WHERE id = ? AND status = 'live'").get(params.eventId) as
    | { id: string; host_id: string; title: string }
    | undefined;
  if (!ev) throw new StoreError(404, 'Event not found.');

  const id = generateId('cmt');
  const nowIso = new Date().toISOString();
  db.prepare(
    "INSERT INTO comments (id, user_id, event_id, text, status, created_at) VALUES (?, ?, ?, ?, 'visible', ?)"
  ).run(id, params.userId, params.eventId, params.text, nowIso);

  if (ev.host_id !== params.userId) {
    createNotification(
      ev.host_id,
      'new_comment',
      `${params.userFullName} commented on ${ev.title}: "${params.text.slice(0, 60)}"`,
      `/event/${params.eventId}`,
      `New comment on ${ev.title}`
    );
  }

  return {
    id,
    user_id: params.userId,
    text: params.text,
    status: 'visible',
    created_at: nowIso,
    author_name: params.userFullName,
    author_role: params.userRole,
  };
}

export async function hideCommentByActorAsync(params: {
  commentId: string;
  actorId: string;
  actorRole: string;
}): Promise<void> {
  if (isPgDriver()) {
    await pgHideCommentByActor(params);
    return;
  }
  const comment = db
    .prepare('SELECT c.id, c.user_id, e.host_id FROM comments c JOIN events e ON e.id = c.event_id WHERE c.id = ?')
    .get(params.commentId) as { id: string; user_id: string; host_id: string } | undefined;
  if (!comment) throw new StoreError(404, 'Comment not found.');
  if (params.actorRole !== 'admin' && params.actorId !== comment.host_id && params.actorId !== comment.user_id) {
    throw new StoreError(403, 'You cannot delete this comment.');
  }
  db.prepare("UPDATE comments SET status = 'hidden' WHERE id = ?").run(comment.id);
}

export async function createReportAsync(params: {
  reporterId: string;
  targetType: 'event' | 'comment';
  targetId: string;
  reason: string;
}): Promise<void> {
  if (isPgDriver()) {
    await pgCreateReport(params);
    return;
  }
  db.prepare(
    "INSERT INTO reports (id, reporter_id, target_type, target_id, reason, status, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)"
  ).run(
    generateId('rpt'),
    params.reporterId,
    params.targetType,
    params.targetId,
    params.reason.slice(0, 300),
    new Date().toISOString()
  );
}

// ---------------- CHECKOUT, ORDERS & TICKETS ----------------

export async function reserveTicketsForOrderAsync(params: {
  buyerId: string;
  buyerFullName: string;
  eventId: string;
  provider: 'mpesa' | 'ecocash' | 'manual';
  mobileNumber: string;
  manualTxRef: string;
  items: PgCheckoutItemInput[];
}): Promise<{
  orderId: string;
  orderRef: string;
  providerReference: string;
  eventTitle: string;
  total: number;
  expiresAt: string;
}> {
  if (isPgDriver()) {
    return pgReserveTicketsForOrder(params);
  }

  const totalQty = params.items.reduce(
    (s, item) => s + (Array.isArray(item.holderNames) ? item.holderNames.length : 0),
    0
  );
  if (totalQty < 1 || totalQty > 10) {
    throw new StoreError(400, 'Select between 1 and 10 tickets per order.');
  }

  const ev = db.prepare("SELECT * FROM events WHERE id = ? AND status = 'live'").get(params.eventId) as
    | Record<string, unknown>
    | undefined;
  if (!ev) {
    throw new StoreError(404, 'Event is not available for ticket sales.');
  }

  const settings = getSettingsMap();
  let subtotal = 0;
  let serviceFee = 0;
  const normalizedItems: Array<{
    ticketTypeId: string;
    name: string;
    priceLsl: number;
    quantity: number;
    holderNames: string[];
  }> = [];

  const orderId = generateId('ord');
  const orderRef = `VRORD-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  const providerRef = `${params.provider.toUpperCase()}-INIT-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 6)
    .toUpperCase()}`;
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + (settings.reservation_minutes ?? 5) * 60 * 1000).toISOString();
  let finalTotal = 0;

  try {
    withTransaction(() => {
      for (const item of params.items) {
        const qty = Array.isArray(item.holderNames) ? item.holderNames.length : 0;
        if (qty <= 0) continue;
        const tt = db
          .prepare('SELECT * FROM ticket_types WHERE id = ? AND event_id = ?')
          .get(item.ticketTypeId, params.eventId) as
          | { id: string; name: string; price_lsl: number; quantity_total: number; sales_end_at: string }
          | undefined;

        if (!tt) throw new Error('Ticket type not found.');
        if (tt.sales_end_at < nowIso) throw new Error(`Sales have closed for ${tt.name}.`);

        const sold = (
          db
            .prepare("SELECT COUNT(*) as c FROM tickets WHERE ticket_type_id = ? AND status IN ('valid', 'checked_in')")
            .get(tt.id) as { c: number }
        ).c;
        const reserved = (
          db
            .prepare('SELECT COALESCE(SUM(quantity), 0) as c FROM reservations WHERE ticket_type_id = ? AND expires_at > ?')
            .get(tt.id, nowIso) as { c: number }
        ).c;
        const available = tt.quantity_total - sold - reserved;
        if (available < qty) {
          throw new Error(`Only ${Math.max(0, available)} tickets remaining for ${tt.name}.`);
        }

        subtotal += tt.price_lsl * qty;
        serviceFee += calculateTicketServiceFee(tt.price_lsl, settings) * qty;
        normalizedItems.push({
          ticketTypeId: tt.id,
          name: tt.name,
          priceLsl: tt.price_lsl,
          quantity: qty,
          holderNames: item.holderNames.map((n) => String(n || params.buyerFullName).trim().slice(0, 80)),
        });
      }

      const total = subtotal + serviceFee;
      finalTotal = total;
      if (total > 0 && !isPaidPaymentsEnabled()) {
        throw new StoreError(
          503,
          'Paid ticket checkout is disabled until a verified payment provider is configured.'
        );
      }
      if (total > 0 && params.mobileNumber.length < 11) {
        throw new Error('Enter a valid Lesotho mobile money number (e.g. 5812 3456).');
      }
      if (params.provider === 'manual') {
        if (!ev.manual_payment_enabled) {
          throw new Error('Manual payment mode is not enabled for this event.');
        }
        if (!params.manualTxRef) {
          throw new Error('Enter the mobile money transaction reference from your payment.');
        }
      }

      db.prepare(
        `INSERT INTO orders (id, order_ref, buyer_id, event_id, order_kind, subtotal, service_fee, total, provider, provider_reference, status, mobile_number, items_json, manual_tx_ref, created_at)
         VALUES (?, ?, ?, ?, 'ticket', ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`
      ).run(
        orderId,
        orderRef,
        params.buyerId,
        params.eventId,
        subtotal,
        serviceFee,
        total,
        params.provider,
        providerRef,
        params.mobileNumber || 'FREE',
        JSON.stringify(normalizedItems),
        params.manualTxRef,
        nowIso
      );

      for (const item of normalizedItems) {
        db.prepare(
          'INSERT INTO reservations (id, order_id, ticket_type_id, quantity, expires_at) VALUES (?, ?, ?, ?, ?)'
        ).run(generateId('res'), orderId, item.ticketTypeId, item.quantity, expiresAt);
      }
    });
  } catch (err) {
    if (err instanceof StoreError) throw err;
    throw new StoreError(409, err instanceof Error ? err.message : 'Unable to reserve tickets.');
  }

  return {
    orderId,
    orderRef,
    providerReference: providerRef,
    eventTitle: String(ev.title || 'VibesRidge'),
    total: finalTotal,
    expiresAt,
  };
}

export async function getOrderByIdAsync(orderId: string): Promise<Record<string, unknown> | undefined> {
  if (isPgDriver()) {
    return pgGetOrderById(orderId);
  }
  return db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as
    | Record<string, unknown>
    | undefined;
}

export async function getOrderByProviderRefAsync(
  providerReference: string
): Promise<{ total: number; status: string; created_at: string } | undefined> {
  if (isPgDriver()) {
    return pgGetOrderByProviderRef(providerReference);
  }
  return db
    .prepare('SELECT total, status, created_at FROM orders WHERE provider_reference = ?')
    .get(providerReference) as { total: number; status: string; created_at: string } | undefined;
}

export async function getTicketsByOrderIdAsync(
  orderId: string
): Promise<Array<Record<string, unknown>>> {
  if (isPgDriver()) {
    return pgGetTicketsByOrderId(orderId);
  }
  return db.prepare('SELECT * FROM tickets WHERE order_id = ?').all(orderId) as Array<
    Record<string, unknown>
  >;
}

export async function setOrderPendingManualAsync(
  orderId: string,
  payload: unknown
): Promise<Record<string, unknown> | undefined> {
  if (isPgDriver()) {
    return pgSetOrderPendingManual(orderId, payload);
  }
  db.prepare("UPDATE orders SET status = 'pending_manual' WHERE id = ?").run(orderId);
  db.prepare(
    'INSERT INTO payment_events (id, order_id, raw_provider_payload, received_at) VALUES (?, ?, ?, ?)'
  ).run(generateId('pevt'), orderId, JSON.stringify(payload), new Date().toISOString());
  return db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as
    | Record<string, unknown>
    | undefined;
}

export async function setOrderProviderRefAndLogAsync(
  orderId: string,
  providerReference: string,
  rawPayload: unknown
): Promise<void> {
  if (isPgDriver()) {
    await pgSetOrderProviderRefAndLog(orderId, providerReference, rawPayload);
    return;
  }
  db.prepare('UPDATE orders SET provider_reference = ? WHERE id = ?').run(providerReference, orderId);
  db.prepare(
    'INSERT INTO payment_events (id, order_id, raw_provider_payload, received_at) VALUES (?, ?, ?, ?)'
  ).run(generateId('pevt'), orderId, JSON.stringify(rawPayload), new Date().toISOString());
}

export async function listMyTicketsAsync(userId: string): Promise<Array<Record<string, unknown>>> {
  if (isPgDriver()) {
    return pgListMyTickets(userId);
  }
  return db
    .prepare(
      `SELECT t.*, tt.name as ticket_type_name, tt.price_lsl,
              e.id as event_id, e.title as event_title, e.starts_at, e.ends_at, e.venue_name, e.town, e.poster_url, e.reentry_allowed, e.status as event_status
       FROM tickets t
       JOIN orders o ON o.id = t.order_id
       JOIN ticket_types tt ON tt.id = t.ticket_type_id
       JOIN events e ON e.id = t.event_id
       WHERE o.buyer_id = ?
       ORDER BY e.starts_at ASC, t.created_at DESC`
    )
    .all(userId) as Array<Record<string, unknown>>;
}

export async function listMyOrdersAsync(userId: string): Promise<Array<Record<string, unknown>>> {
  if (isPgDriver()) {
    return pgListMyOrders(userId);
  }
  return db
    .prepare(
      `SELECT o.*, e.title as event_title, e.starts_at as event_starts_at, e.venue_name as event_venue
       FROM orders o
       JOIN events e ON e.id = o.event_id
       WHERE o.buyer_id = ?
       ORDER BY o.created_at DESC`
    )
    .all(userId) as Array<Record<string, unknown>>;
}

export async function getNotificationsAndEmailsAsync(params: {
  userId: string;
  userEmail: string;
}): Promise<{ notifications: Array<Record<string, unknown>>; emails: Array<Record<string, unknown>> }> {
  if (isPgDriver()) {
    return pgGetNotificationsAndEmails(params);
  }

  const now = Date.now();
  const in24h = new Date(now + 24 * 3600 * 1000).toISOString();
  const nowIso = new Date(now).toISOString();
  const upcoming = db
    .prepare(
      `SELECT DISTINCT e.id, e.title, e.starts_at, e.venue_name
       FROM tickets t
       JOIN orders o ON o.id = t.order_id
       JOIN events e ON e.id = t.event_id
       WHERE o.buyer_id = ? AND t.status = 'valid' AND e.status = 'live' AND e.starts_at > ? AND e.starts_at <= ?`
    )
    .all(params.userId, nowIso, in24h) as Array<{
    id: string;
    title: string;
    starts_at: string;
    venue_name: string;
  }>;

  for (const ev of upcoming) {
    const exists = db
      .prepare("SELECT 1 FROM notifications WHERE user_id = ? AND type = 'event_reminder' AND link = ?")
      .get(params.userId, `/event/${ev.id}`);
    if (!exists) {
      createNotification(
        params.userId,
        'event_reminder',
        `Reminder: ${ev.title} starts within 24 hours at ${ev.venue_name}. Have your QR ticket ready!`,
        `/event/${ev.id}`,
        `Reminder: ${ev.title} is coming up`
      );
    }
  }

  const notifications = db
    .prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 50')
    .all(params.userId) as Array<Record<string, unknown>>;
  const emails = db
    .prepare('SELECT * FROM email_outbox WHERE recipient_email = ? ORDER BY created_at DESC LIMIT 20')
    .all(params.userEmail) as Array<Record<string, unknown>>;
  return { notifications, emails };
}

export async function markAllNotificationsReadAsync(userId: string): Promise<void> {
  if (isPgDriver()) {
    await pgMarkAllNotificationsRead(userId);
    return;
  }
  db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL').run(
    new Date().toISOString(),
    userId
  );
}

// ---------------- HOST EVENTS & HOST QR INSPECTION ----------------

export async function listHostEventsAndPayoutsAsync(hostId: string): Promise<{
  events: Array<Record<string, unknown>>;
  payouts: Array<Record<string, unknown>>;
}> {
  if (isPgDriver()) {
    return pgListHostEventsAndPayouts(hostId);
  }
  const events = db
    .prepare('SELECT * FROM events WHERE host_id = ? ORDER BY created_at DESC')
    .all(hostId) as Array<Record<string, unknown>>;
  const settings = getSettingsMap();
  const enriched = events.map((ev) => {
    const eventId = String(ev.id);
    const ticketTypes = getComputedTicketTypesSqlite(eventId);
    const totals = db
      .prepare(
        "SELECT COALESCE(SUM(subtotal), 0) as gross, COALESCE(SUM(service_fee), 0) as fees FROM orders WHERE event_id = ? AND order_kind = 'ticket' AND status = 'paid'"
      )
      .get(eventId) as { gross: number; fees: number };
    const checkins = (
      db
        .prepare("SELECT COUNT(*) as c FROM tickets WHERE event_id = ? AND status = 'checked_in'")
        .get(eventId) as { c: number }
    ).c;
    const payout = db.prepare('SELECT * FROM payouts WHERE event_id = ?').get(eventId) as
      | Record<string, unknown>
      | undefined;
    const listingFee = ev.listing_fee_waived || ev.listing_fee_paid ? 0 : (settings.listing_fee ?? 10000);
    const { gate_pin_hash: _gph, ...safeEv } = ev;
    return {
      ...safeEv,
      reentry_allowed: Boolean(ev.reentry_allowed),
      has_gate_pin: Boolean(ev.gate_pin_hash),
      ticket_types: ticketTypes,
      gross_sales: totals.gross,
      service_fees: totals.fees,
      listing_fee: listingFee,
      estimated_net: Math.max(0, totals.gross - listingFee),
      checked_in_count: checkins,
      payout: payout || null,
    };
  });

  const payouts = db
    .prepare(
      `SELECT p.*, e.title as event_title
       FROM payouts p
       JOIN events e ON e.id = p.event_id
       WHERE p.host_id = ?
       ORDER BY p.status ASC, e.ends_at DESC`
    )
    .all(hostId) as Array<Record<string, unknown>>;

  return { events: enriched, payouts };
}

export async function createHostEventAsync(params: {
  hostId: string;
  title: string;
  description: string;
  category: string;
  venueName: string;
  town: string;
  mapsUrl: string;
  posterUrl: string;
  startsAt: string;
  endsAt: string;
  reentryAllowed: boolean;
  refundPolicy: string;
  submitForReview: boolean;
  ticketTypes: Array<{ name?: string; priceLsl?: number; quantity?: number; salesEndAt?: string }>;
}): Promise<{ event: Record<string, unknown>; requiresUpfrontListingFee: boolean }> {
  if (isPgDriver()) {
    return pgCreateHostEvent(params);
  }

  const isFreeOnly = params.ticketTypes.every((t) => Number(t.priceLsl ?? 0) === 0);
  const eventId = generateId('evt');
  const eventCode = `LS${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const nowIso = new Date().toISOString();
  const status = params.submitForReview && !isFreeOnly ? 'pending_review' : 'draft';

  withTransaction(() => {
    db.prepare(
      `INSERT INTO events (
        id, event_code, host_id, title, description, category, venue_name, town, maps_url, poster_url,
        starts_at, ends_at, status, reentry_allowed, refund_policy, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      eventId,
      eventCode,
      params.hostId,
      params.title,
      params.description,
      params.category,
      params.venueName,
      params.town,
      params.mapsUrl,
      params.posterUrl,
      new Date(params.startsAt).toISOString(),
      new Date(params.endsAt).toISOString(),
      status,
      params.reentryAllowed ? 1 : 0,
      params.refundPolicy,
      nowIso
    );

    for (const tt of params.ticketTypes) {
      const priceCents = Math.max(0, Math.round(Number(tt.priceLsl ?? 0)));
      const qty = Math.max(1, Math.round(Number(tt.quantity ?? 1)));
      const salesEnd = tt.salesEndAt
        ? new Date(String(tt.salesEndAt)).toISOString()
        : new Date(params.endsAt).toISOString();
      db.prepare(
        'INSERT INTO ticket_types (id, event_id, name, price_lsl, quantity_total, sales_end_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(
        generateId('tt'),
        eventId,
        String(tt.name || 'General Admission').trim(),
        priceCents,
        qty,
        salesEnd
      );
    }
  });

  const created = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as Record<string, unknown>;
  return { event: created, requiresUpfrontListingFee: params.submitForReview && isFreeOnly };
}

export async function getEventByIdAsync(eventId: string): Promise<Record<string, unknown> | undefined> {
  if (isPgDriver()) {
    return pgGetEventById(eventId);
  }
  return db.prepare('SELECT * FROM events WHERE id = ?').get(eventId) as
    | Record<string, unknown>
    | undefined;
}

export async function getTicketTypesForEventAsync(
  eventId: string
): Promise<Array<{ id: string; price_lsl: number; quantity_total: number }>> {
  if (isPgDriver()) {
    return pgGetTicketTypesForEvent(eventId);
  }
  return db
    .prepare('SELECT id, price_lsl, quantity_total FROM ticket_types WHERE event_id = ?')
    .all(eventId) as Array<{ id: string; price_lsl: number; quantity_total: number }>;
}

export async function createFeeOrderAsync(params: {
  orderId: string;
  orderRef: string;
  buyerId: string;
  eventId: string;
  orderKind: 'listing_fee' | 'boost_fee';
  feeCents: number;
  provider: string;
  providerReference: string;
  mobile: string;
}): Promise<Record<string, unknown>> {
  if (isPgDriver()) {
    return pgCreateFeeOrder(params);
  }
  db.prepare(
    `INSERT INTO orders (id, order_ref, buyer_id, event_id, order_kind, subtotal, service_fee, total, provider, provider_reference, status, mobile_number, items_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 'pending', ?, '[]', ?)`
  ).run(
    params.orderId,
    params.orderRef,
    params.buyerId,
    params.eventId,
    params.orderKind,
    params.feeCents,
    params.feeCents,
    params.provider,
    params.providerReference,
    params.mobile,
    new Date().toISOString()
  );
  return db.prepare('SELECT * FROM orders WHERE id = ?').get(params.orderId) as Record<
    string,
    unknown
  >;
}

export async function setEventPendingReviewAsync(eventId: string): Promise<void> {
  if (isPgDriver()) {
    await pgSetEventPendingReview(eventId);
    return;
  }
  db.prepare("UPDATE events SET status = 'pending_review' WHERE id = ?").run(eventId);
}

export async function updateHostTicketTypeAsync(params: {
  eventId: string;
  ticketTypeId: string;
  actorId: string;
  actorRole: string;
  priceLsl?: number;
  quantityTotal?: number;
}): Promise<void> {
  if (isPgDriver()) {
    await pgUpdateHostTicketType(params);
    return;
  }

  const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(params.eventId) as
    | Record<string, unknown>
    | undefined;
  if (!ev || (ev.host_id !== params.actorId && params.actorRole !== 'admin')) {
    throw new StoreError(404, 'Event not found.');
  }
  const tt = db
    .prepare('SELECT * FROM ticket_types WHERE id = ? AND event_id = ?')
    .get(params.ticketTypeId, params.eventId) as
    | { id: string; price_lsl: number; quantity_total: number }
    | undefined;
  if (!tt) throw new StoreError(404, 'Ticket type not found.');

  const soldAny =
    (
      db
        .prepare("SELECT COUNT(*) as c FROM tickets WHERE event_id = ? AND status IN ('valid', 'checked_in')")
        .get(params.eventId) as { c: number }
    ).c > 0;
  const newPrice = params.priceLsl !== undefined ? Math.round(Number(params.priceLsl)) : tt.price_lsl;
  const newQty =
    params.quantityTotal !== undefined ? Math.round(Number(params.quantityTotal)) : tt.quantity_total;

  if (soldAny) {
    if (newPrice !== tt.price_lsl) {
      throw new StoreError(400, 'Ticket price cannot be edited after sales start.');
    }
    if (newQty < tt.quantity_total) {
      throw new StoreError(400, 'Ticket quantity can only be increased after sales start.');
    }
  }
  db.prepare('UPDATE ticket_types SET price_lsl = ?, quantity_total = ? WHERE id = ?').run(
    newPrice,
    newQty,
    tt.id
  );
}

export async function setEventGateAccessAsync(params: {
  eventId: string;
  actorId: string;
  actorRole: string;
}): Promise<{ eventCode: string; gatePath: string; pin: string; validFrom: string; validUntil: string }> {
  if (isPgDriver()) {
    return pgSetEventGateAccess(params);
  }
  const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(params.eventId) as
    | Record<string, unknown>
    | undefined;
  if (!ev || (ev.host_id !== params.actorId && params.actorRole !== 'admin')) {
    throw new StoreError(404, 'Event not found.');
  }
  const pin = generateGatePin();
  const startsMs = new Date(String(ev.starts_at)).getTime();
  const endsMs = new Date(String(ev.ends_at)).getTime();
  const validFrom = new Date(startsMs - 6 * 3600 * 1000).toISOString();
  const validUntil = new Date(endsMs + 6 * 3600 * 1000).toISOString();

  db.prepare(
    'UPDATE events SET gate_pin_hash = ?, gate_valid_from = ?, gate_valid_until = ? WHERE id = ?'
  ).run(hashGatePin(pin, String(ev.id)), validFrom, validUntil, String(ev.id));

  return {
    eventCode: String(ev.event_code),
    gatePath: `/gate/${String(ev.event_code)}`,
    pin,
    validFrom,
    validUntil,
  };
}

export async function cancelHostEventAsync(params: {
  eventId: string;
  actorId: string;
  actorRole: string;
}): Promise<void> {
  if (isPgDriver()) {
    await pgCancelHostEvent(params);
    return;
  }
  const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(params.eventId) as
    | Record<string, unknown>
    | undefined;
  if (!ev || (ev.host_id !== params.actorId && params.actorRole !== 'admin')) {
    throw new StoreError(404, 'Event not found.');
  }

  withTransaction(() => {
    db.prepare("UPDATE events SET status = 'cancelled' WHERE id = ?").run(String(ev.id));
    const buyers = db
      .prepare("SELECT DISTINCT buyer_id FROM orders WHERE event_id = ? AND status = 'paid'")
      .all(String(ev.id)) as Array<{ buyer_id: string }>;
    for (const b of buyers) {
      createNotification(
        b.buyer_id,
        'event_cancelled',
        `${String(ev.title)} was cancelled by the host. Your order (ticket price + service fee) is queued for automatic refund.`,
        '/payments',
        `Event Cancelled: ${String(ev.title)}`
      );
    }
  });
}

export async function getHostEventDashboardAsync(params: {
  eventId: string;
  actorId: string;
  actorRole: string;
}): Promise<{ attendees: Array<Record<string, unknown>>; logs: Array<Record<string, unknown>> }> {
  if (isPgDriver()) {
    return pgGetHostEventDashboard(params);
  }
  const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(params.eventId) as
    | Record<string, unknown>
    | undefined;
  if (!ev || (ev.host_id !== params.actorId && params.actorRole !== 'admin')) {
    throw new StoreError(404, 'Event not found.');
  }

  const attendees = db
    .prepare(
      `SELECT t.id, t.holder_name, t.reference_code, t.status, t.checked_in_at, t.checked_in_gate, tt.name as ticket_type_name
       FROM tickets t
       JOIN ticket_types tt ON tt.id = t.ticket_type_id
       WHERE t.event_id = ?
       ORDER BY t.created_at DESC`
    )
    .all(String(ev.id)) as Array<Record<string, unknown>>;

  const logs = db
    .prepare(
      `SELECT cl.*, t.holder_name, t.reference_code
       FROM checkin_log cl
       LEFT JOIN tickets t ON t.id = cl.ticket_id
       WHERE cl.event_id = ?
       ORDER BY cl.at DESC LIMIT 100`
    )
    .all(String(ev.id)) as Array<Record<string, unknown>>;

  return { attendees, logs };
}

export async function getHostAttendeesCsvAsync(params: {
  eventId: string;
  actorId: string;
  actorRole: string;
}): Promise<{ eventCode: string; rows: Array<Record<string, unknown>> }> {
  if (isPgDriver()) {
    return pgGetHostAttendeesCsv(params);
  }
  const ev = db.prepare('SELECT id, host_id, event_code FROM events WHERE id = ?').get(params.eventId) as
    | { id: string; host_id: string; event_code: string }
    | undefined;
  if (!ev || (ev.host_id !== params.actorId && params.actorRole !== 'admin')) {
    throw new StoreError(404, 'Not found');
  }
  const rows = db
    .prepare(
      `SELECT t.holder_name, tt.name as ticket_type, t.reference_code, t.status, t.checked_in_at, t.checked_in_gate
       FROM tickets t
       JOIN ticket_types tt ON tt.id = t.ticket_type_id
       WHERE t.event_id = ?
       ORDER BY t.holder_name ASC`
    )
    .all(ev.id) as Array<Record<string, unknown>>;
  return { eventCode: ev.event_code, rows };
}

export async function inspectHostQrAsync(params: {
  actorId: string;
  actorRole: string;
  actorHostStatus: string;
  rawInput: string;
  filterEventId?: string;
}): Promise<Record<string, unknown>> {
  if (isPgDriver()) {
    return pgInspectHostQr(params);
  }
  if (params.actorHostStatus !== 'approved' && params.actorRole !== 'admin') {
    throw new StoreError(403, 'Verified host access is required.');
  }

  const tokenPart = params.rawInput.includes('/t/')
    ? params.rawInput.split('/t/').pop()!.split('?')[0].split('#')[0].trim()
    : params.rawInput;

  const baseQuery = `
    SELECT
      t.id as ticket_id, t.order_id, t.event_id, t.ticket_type_id, t.holder_name, t.reference_code,
      t.status as ticket_status, t.checked_in_at, t.checked_in_gate, t.created_at as ticket_created_at,
      tt.name as ticket_type_name, tt.price_lsl,
      e.event_code, e.host_id, e.title as event_title, e.venue_name, e.town, e.starts_at, e.ends_at,
      e.reentry_allowed, e.status as event_status,
      o.order_ref, o.buyer_id, o.subtotal, o.service_fee, o.total, o.provider, o.provider_reference,
      o.status as order_status, o.mobile_number as payer_mobile, o.manual_tx_ref,
      o.created_at as order_created_at, o.paid_at,
      p.full_name as buyer_name, p.email as buyer_email, p.mobile_number as buyer_mobile
    FROM tickets t
    JOIN orders o ON o.id = t.order_id
    JOIN profiles p ON p.id = o.buyer_id
    JOIN ticket_types tt ON tt.id = t.ticket_type_id
    JOIN events e ON e.id = t.event_id
  `;

  let row = db.prepare(`${baseQuery} WHERE t.token_hash = ?`).get(sha256(tokenPart)) as
    | Record<string, unknown>
    | undefined;
  if (!row && /^(?:VR|EL)-[A-Z0-9-]+$/i.test(tokenPart)) {
    row = db.prepare(`${baseQuery} WHERE UPPER(t.reference_code) = ?`).get(tokenPart.toUpperCase()) as
      | Record<string, unknown>
      | undefined;
  }

  if (!row) {
    return { found: false, reason: 'No ticket matched this QR code or reference.' };
  }
  if (row.host_id !== params.actorId && params.actorRole !== 'admin') {
    return {
      found: false,
      reason: 'This ticket belongs to an event hosted by another organiser.',
    };
  }
  if (params.filterEventId && String(row.event_id) !== params.filterEventId) {
    return {
      found: false,
      reason: `This ticket is for "${String(row.event_title)}" (${String(row.event_code)}), not the selected event.`,
    };
  }

  const orderId = String(row.order_id);
  const ticketCountRow = db
    .prepare('SELECT COUNT(*) as c FROM tickets WHERE order_id = ?')
    .get(orderId) as { c: number };
  const latestPaymentEvent = db
    .prepare('SELECT received_at, raw_provider_payload FROM payment_events WHERE order_id = ? ORDER BY received_at DESC LIMIT 1')
    .get(orderId) as { received_at: string; raw_provider_payload: string } | undefined;

  const orderStatus = String(row.order_status);
  const ticketStatus = String(row.ticket_status);
  const paymentConfirmed = orderStatus === 'paid';

  let checkStatus: 'valid' | 'already_checked_in' | 'invalid' = 'invalid';
  let reason = '';
  if (!paymentConfirmed) {
    reason =
      orderStatus === 'refunded'
        ? 'Order was refunded — ticket is no longer valid.'
        : `Payment is not confirmed yet (status: ${orderStatus.replace('_', ' ')}).`;
  } else if (ticketStatus === 'refunded' || ticketStatus === 'void') {
    reason = ticketStatus === 'refunded' ? 'Ticket has been refunded.' : 'Ticket is void.';
  } else if (ticketStatus === 'checked_in') {
    checkStatus = 'already_checked_in';
    reason = 'Ticket has already been checked in.';
  } else {
    checkStatus = 'valid';
  }

  return {
    found: true,
    checkStatus,
    reason,
    ticket: {
      id: String(row.ticket_id),
      referenceCode: String(row.reference_code),
      holderName: String(row.holder_name),
      ticketTypeName: String(row.ticket_type_name),
      priceLsl: Number(row.price_lsl),
      status: ticketStatus,
      checkedInAt: row.checked_in_at ? String(row.checked_in_at) : null,
      checkedInGate: row.checked_in_gate ? String(row.checked_in_gate) : null,
      createdAt: String(row.ticket_created_at),
    },
    event: {
      id: String(row.event_id),
      eventCode: String(row.event_code),
      title: String(row.event_title),
      venueName: String(row.venue_name),
      town: String(row.town),
      startsAt: String(row.starts_at),
      reentryAllowed: Boolean(row.reentry_allowed),
      status: String(row.event_status),
    },
    attendee: {
      holderName: String(row.holder_name),
      buyerId: String(row.buyer_id),
      buyerName: String(row.buyer_name),
      buyerEmail: String(row.buyer_email),
      buyerMobile: String(row.buyer_mobile || row.payer_mobile || ''),
    },
    payment: {
      confirmed: paymentConfirmed,
      orderId,
      orderRef: String(row.order_ref),
      status: orderStatus,
      provider: String(row.provider),
      providerReference: String(row.provider_reference),
      manualTxRef: String(row.manual_tx_ref || ''),
      payerMobile: String(row.payer_mobile || ''),
      subtotal: Number(row.subtotal),
      serviceFee: Number(row.service_fee),
      total: Number(row.total),
      ticketCountInOrder: ticketCountRow.c,
      paidAt: row.paid_at ? String(row.paid_at) : null,
      createdAt: String(row.order_created_at),
      lastProviderEventAt: latestPaymentEvent?.received_at || null,
    },
  };
}

export async function hostCheckinTicketAsync(params: {
  actorId: string;
  actorRole: 'attendee' | 'host' | 'admin';
  actorHostStatus: string;
  ticketId: string;
  action: 'checkin' | 'reentry';
  gateLabel: string;
}): Promise<{ ok: true; status: 'checked_in'; checkedInAt: string; checkedInGate: string; reentry?: boolean }> {
  if (isPgDriver()) {
    return pgHostCheckinTicket(params);
  }
  if (params.actorHostStatus !== 'approved' && params.actorRole !== 'admin') {
    throw new StoreError(403, 'Verified host access is required.');
  }

  const row = db
    .prepare(
      `SELECT t.id, t.event_id, t.status as ticket_status, e.host_id, e.reentry_allowed, o.status as order_status
       FROM tickets t
       JOIN events e ON e.id = t.event_id
       JOIN orders o ON o.id = t.order_id
       WHERE t.id = ?`
    )
    .get(params.ticketId) as
    | {
        id: string;
        event_id: string;
        ticket_status: string;
        host_id: string;
        reentry_allowed: number;
        order_status: string;
      }
    | undefined;

  if (!row || (row.host_id !== params.actorId && params.actorRole !== 'admin')) {
    throw new StoreError(404, 'Ticket not found for your events.');
  }
  if (row.order_status !== 'paid') {
    throw new StoreError(400, 'Cannot check in an unpaid or unconfirmed order.');
  }
  if (row.ticket_status === 'void' || row.ticket_status === 'refunded') {
    throw new StoreError(400, `Ticket is ${row.ticket_status} and cannot be checked in.`);
  }

  const nowIso = new Date().toISOString();
  const label = params.gateLabel.trim() || 'Host Scanner';

  if (params.action === 'reentry') {
    if (row.ticket_status !== 'checked_in') {
      throw new StoreError(400, 'Ticket has not been checked in yet.');
    }
    if (!row.reentry_allowed) {
      throw new StoreError(403, 'Re-entry is disabled for this event.');
    }
    db.prepare(
      "INSERT INTO checkin_log (id, ticket_id, event_id, action, gate_label, at) VALUES (?, ?, ?, 'reentry', ?, ?)"
    ).run(generateId('chk'), row.id, row.event_id, label, nowIso);
    return {
      ok: true,
      status: 'checked_in',
      checkedInAt: nowIso,
      checkedInGate: label,
      reentry: true,
    };
  }

  if (row.ticket_status === 'checked_in') {
    throw new StoreError(409, 'Ticket is already checked in.');
  }

  withTransaction(() => {
    db.prepare("UPDATE tickets SET status = 'checked_in', checked_in_at = ?, checked_in_gate = ? WHERE id = ?").run(
      nowIso,
      label,
      row.id
    );
    db.prepare(
      "INSERT INTO checkin_log (id, ticket_id, event_id, action, gate_label, at) VALUES (?, ?, ?, 'checkin', ?, ?)"
    ).run(generateId('chk'), row.id, row.event_id, label, nowIso);
  });

  return { ok: true, status: 'checked_in', checkedInAt: nowIso, checkedInGate: label };
}

// ---------------- GATE STAFF SCANNER ----------------

export async function findEventByCodeAsync(
  eventCode: string
): Promise<Record<string, unknown> | undefined> {
  if (isPgDriver()) {
    return pgFindEventByCode(eventCode);
  }
  return db.prepare('SELECT * FROM events WHERE UPPER(event_code) = ?').get(eventCode) as
    | Record<string, unknown>
    | undefined;
}

export async function getGateStatsAsync(
  eventId: string
): Promise<{ checkedIn: number; total: number }> {
  if (isPgDriver()) {
    return pgGetGateStats(eventId);
  }
  const total = (
    db
      .prepare("SELECT COUNT(*) as c FROM tickets WHERE event_id = ? AND status IN ('valid', 'checked_in')")
      .get(eventId) as { c: number }
  ).c;
  const checkedIn = (
    db
      .prepare("SELECT COUNT(*) as c FROM tickets WHERE event_id = ? AND status = 'checked_in'")
      .get(eventId) as { c: number }
  ).c;
  return { checkedIn, total };
}

export async function gateScanTicketAsync(params: {
  assignedEventId: string;
  qrTokenRaw?: string;
  referenceCodeRaw?: string;
  holderNameRaw?: string;
  gateLabel?: string;
}): Promise<Record<string, unknown>> {
  if (isPgDriver()) {
    return pgGateScanTicket(params);
  }

  const qrTokenRaw = (params.qrTokenRaw || '').trim();
  const referenceCodeRaw = (params.referenceCodeRaw || '').trim().toUpperCase();
  const holderNameRaw = (params.holderNameRaw || '').trim();
  const gateLabel = (params.gateLabel || 'Main Gate').trim() || 'Main Gate';

  const ev = db.prepare('SELECT id, title, reentry_allowed FROM events WHERE id = ?').get(params.assignedEventId) as {
    id: string;
    title: string;
    reentry_allowed: number;
  };

  let ticket: Record<string, unknown> | undefined;
  let lookupMode: 'qr' | 'manual' = 'qr';

  if (qrTokenRaw) {
    const tokenPart = qrTokenRaw.includes('/t/') ? qrTokenRaw.split('/t/').pop()!.split('?')[0] : qrTokenRaw;
    ticket = db
      .prepare(
        `SELECT t.*, tt.name as ticket_type_name
         FROM tickets t
         JOIN ticket_types tt ON tt.id = t.ticket_type_id
         WHERE t.token_hash = ?`
      )
      .get(sha256(tokenPart)) as Record<string, unknown> | undefined;
  } else if (referenceCodeRaw && holderNameRaw) {
    lookupMode = 'manual';
    ticket = db
      .prepare(
        `SELECT t.*, tt.name as ticket_type_name
         FROM tickets t
         JOIN ticket_types tt ON tt.id = t.ticket_type_id
         WHERE UPPER(t.reference_code) = ?`
      )
      .get(referenceCodeRaw) as Record<string, unknown> | undefined;
  } else {
    throw new StoreError(400, 'Provide a QR scan or both reference code and holder name.');
  }

  const nowIso = new Date().toISOString();

  if (!ticket) {
    db.prepare(
      "INSERT INTO checkin_log (id, ticket_id, event_id, action, gate_label, reason, at) VALUES (?, NULL, ?, 'rejected', ?, ?, ?)"
    ).run(generateId('chk'), params.assignedEventId, gateLabel, 'Ticket not found', nowIso);
    return { result: 'invalid', reason: 'Ticket not found' };
  }

  if (ticket.event_id !== params.assignedEventId) {
    db.prepare(
      "INSERT INTO checkin_log (id, ticket_id, event_id, action, gate_label, reason, at) VALUES (?, ?, ?, 'rejected', ?, ?, ?)"
    ).run(generateId('chk'), String(ticket.id), params.assignedEventId, gateLabel, 'Wrong event', nowIso);
    return { result: 'invalid', reason: 'Wrong event' };
  }

  if (lookupMode === 'manual') {
    if (String(ticket.holder_name).trim().toLowerCase() !== holderNameRaw.toLowerCase()) {
      db.prepare(
        "INSERT INTO checkin_log (id, ticket_id, event_id, action, gate_label, reason, at) VALUES (?, ?, ?, 'rejected', ?, ?, ?)"
      ).run(
        generateId('chk'),
        String(ticket.id),
        params.assignedEventId,
        gateLabel,
        'Holder name does not match',
        nowIso
      );
      return { result: 'invalid', reason: 'Holder name does not match' };
    }
  }

  if (ticket.status === 'void' || ticket.status === 'refunded') {
    const reason = ticket.status === 'refunded' ? 'Ticket refunded' : 'Ticket void';
    db.prepare(
      "INSERT INTO checkin_log (id, ticket_id, event_id, action, gate_label, reason, at) VALUES (?, ?, ?, 'rejected', ?, ?, ?)"
    ).run(generateId('chk'), String(ticket.id), params.assignedEventId, gateLabel, reason, nowIso);
    return { result: 'invalid', reason };
  }

  if (ticket.status === 'checked_in') {
    const checkedAt = String(ticket.checked_in_at || nowIso);
    if (ev.reentry_allowed) {
      return {
        result: 'already_checked_in',
        ticketId: ticket.id,
        holderName: ticket.holder_name,
        ticketType: ticket.ticket_type_name,
        referenceCode: ticket.reference_code,
        checkedInAt: checkedAt,
        reentryAllowed: true,
      };
    }
    db.prepare(
      "INSERT INTO checkin_log (id, ticket_id, event_id, action, gate_label, reason, at) VALUES (?, ?, ?, 'rejected', ?, ?, ?)"
    ).run(
      generateId('chk'),
      String(ticket.id),
      params.assignedEventId,
      gateLabel,
      'Already checked in (re-entry disabled)',
      nowIso
    );
    return {
      result: 'invalid',
      reason: `Already checked in at ${new Date(checkedAt).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      })} (re-entry off)`,
    };
  }

  withTransaction(() => {
    db.prepare("UPDATE tickets SET status = 'checked_in', checked_in_at = ?, checked_in_gate = ? WHERE id = ?").run(
      nowIso,
      gateLabel,
      String(ticket!.id)
    );
    db.prepare("INSERT INTO checkin_log (id, ticket_id, event_id, action, gate_label, at) VALUES (?, ?, ?, 'checkin', ?, ?)").run(
      generateId('chk'),
      String(ticket!.id),
      params.assignedEventId,
      gateLabel,
      nowIso
    );
  });

  return {
    result: 'valid',
    ticketId: ticket.id,
    holderName: ticket.holder_name,
    ticketType: ticket.ticket_type_name,
    referenceCode: ticket.reference_code,
    checkedInAt: nowIso,
  };
}

export async function logGateReentryAsync(params: {
  assignedEventId: string;
  ticketId: string;
  gateLabel: string;
}): Promise<{ ok: true; checkedInAt: string }> {
  if (isPgDriver()) {
    return pgLogGateReentry(params);
  }
  const ev = db.prepare('SELECT reentry_allowed FROM events WHERE id = ?').get(params.assignedEventId) as {
    reentry_allowed: number;
  };
  if (!ev?.reentry_allowed) {
    throw new StoreError(403, 'Re-entry is disabled for this event.');
  }
  const nowIso = new Date().toISOString();
  db.prepare(
    "INSERT INTO checkin_log (id, ticket_id, event_id, action, gate_label, at) VALUES (?, ?, ?, 'reentry', ?, ?)"
  ).run(generateId('chk'), params.ticketId, params.assignedEventId, params.gateLabel, nowIso);
  return { ok: true, checkedInAt: nowIso };
}

export async function getGateOfflineBundleAsync(
  assignedEventId: string
): Promise<Array<Record<string, unknown>>> {
  if (isPgDriver()) {
    return pgGetGateOfflineBundle(assignedEventId);
  }
  return db
    .prepare(
      `SELECT t.id, t.token_hash, t.holder_name, t.reference_code, t.status, t.checked_in_at, tt.name as ticket_type_name
       FROM tickets t
       JOIN ticket_types tt ON tt.id = t.ticket_type_id
       WHERE t.event_id = ? AND t.status IN ('valid', 'checked_in')`
    )
    .all(assignedEventId) as Array<Record<string, unknown>>;
}

export async function syncOfflineGateScansAsync(params: {
  assignedEventId: string;
  scans: Array<{
    referenceCode: string;
    action: 'checkin' | 'reentry';
    gateLabel: string;
    at: string;
  }>;
}): Promise<{ synced: number; duplicates: number }> {
  if (isPgDriver()) {
    return pgSyncOfflineGateScans(params);
  }

  let synced = 0;
  let duplicates = 0;

  withTransaction(() => {
    for (const s of params.scans) {
      const ticket = db
        .prepare('SELECT id, status FROM tickets WHERE event_id = ? AND UPPER(reference_code) = ?')
        .get(params.assignedEventId, String(s.referenceCode).toUpperCase()) as
        | { id: string; status: string }
        | undefined;
      if (!ticket) continue;

      const isDuplicate = ticket.status === 'checked_in' && s.action === 'checkin';
      if (isDuplicate) duplicates++;
      if (ticket.status === 'valid' && s.action === 'checkin') {
        db.prepare("UPDATE tickets SET status = 'checked_in', checked_in_at = ?, checked_in_gate = ? WHERE id = ?").run(
          s.at,
          s.gateLabel || 'Offline Gate',
          ticket.id
        );
      }
      db.prepare(
        'INSERT INTO checkin_log (id, ticket_id, event_id, action, gate_label, reason, at, synced_from_offline, duplicate_flagged) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)'
      ).run(
        generateId('chk'),
        ticket.id,
        params.assignedEventId,
        s.action,
        s.gateLabel || 'Offline Gate',
        isDuplicate ? 'Duplicate offline check-in flagged' : '',
        s.at,
        isDuplicate ? 1 : 0
      );
      synced++;
    }
  });

  return { synced, duplicates };
}

// ---------------- ADMIN OPERATIONS ----------------

export async function getAdminOverviewAsync(): Promise<Record<string, unknown>> {
  if (isPgDriver()) {
    return pgGetAdminOverview();
  }
  const verifications = db
    .prepare(
      "SELECT id, full_name, email, mobile_number, business_name, host_status, created_at FROM profiles WHERE host_status = 'pending' ORDER BY created_at DESC"
    )
    .all();
  const eventsPending = db
    .prepare(
      `SELECT e.*, p.full_name as host_name, p.business_name as host_business_name
       FROM events e
       JOIN profiles p ON p.id = e.host_id
       WHERE e.status IN ('pending_review', 'live', 'cancelled', 'ended')
       ORDER BY CASE WHEN e.status = 'pending_review' THEN 0 ELSE 1 END, e.created_at DESC`
    )
    .all()
    .map((e: Record<string, unknown>) => {
      const { gate_pin_hash: _g, ...rest } = e;
      return rest;
    });
  const paymentsAttention = db
    .prepare(
      `SELECT o.*, p.full_name as buyer_name, p.email as buyer_email, e.title as event_title, e.status as event_status
       FROM orders o
       JOIN profiles p ON p.id = o.buyer_id
       JOIN events e ON e.id = o.event_id
       WHERE o.status IN ('needs_review', 'pending_manual', 'pending') OR (o.status = 'paid' AND e.status = 'cancelled')
       ORDER BY o.created_at DESC`
    )
    .all();
  const payouts = db
    .prepare(
      `SELECT pay.*, p.full_name as host_name, p.mobile_number as host_mobile, p.business_name, e.title as event_title, e.ends_at
       FROM payouts pay
       JOIN profiles p ON p.id = pay.host_id
       JOIN events e ON e.id = pay.event_id
       ORDER BY CASE WHEN pay.status = 'due' THEN 0 ELSE 1 END, e.ends_at DESC`
    )
    .all();
  const reports = db
    .prepare(
      `SELECT r.*, p.full_name as reporter_name
       FROM reports r
       JOIN profiles p ON p.id = r.reporter_id
       ORDER BY CASE WHEN r.status = 'open' THEN 0 ELSE 1 END, r.created_at DESC`
    )
    .all();
  const revenueStats = db
    .prepare(
      `SELECT
         COUNT(*) as paid_orders,
         COALESCE(SUM(subtotal), 0) as total_gross,
         COALESCE(SUM(service_fee), 0) as total_service_fees
       FROM orders WHERE status = 'paid' AND order_kind = 'ticket'`
    )
    .get() as { paid_orders: number; total_gross: number; total_service_fees: number };
  const recentOrders = db
    .prepare(
      `SELECT o.id, o.order_ref, o.subtotal, o.service_fee, o.total, o.provider, o.status, o.created_at,
              p.full_name as buyer_name, e.title as event_title
       FROM orders o
       JOIN profiles p ON p.id = o.buyer_id
       JOIN events e ON e.id = o.event_id
       ORDER BY o.created_at DESC LIMIT 30`
    )
    .all();
  const users = db
    .prepare(
      'SELECT id, full_name, email, mobile_number, role, host_status, is_suspended, created_at FROM profiles ORDER BY created_at DESC LIMIT 50'
    )
    .all();
  const auditLogs = db
    .prepare(
      `SELECT l.id, l.admin_id, l.action, l.target_type, l.target_id, l.metadata_json, l.ip_address, l.created_at,
              p.email as admin_email
       FROM admin_audit_log l
       LEFT JOIN profiles p ON p.id = l.admin_id
       ORDER BY l.created_at DESC LIMIT 50`
    )
    .all();

  return {
    verifications,
    events: eventsPending,
    paymentsAttention,
    payouts,
    reports,
    revenueStats,
    recentOrders,
    users,
    auditLogs,
    settings: getSettingsMap(),
  };
}

export async function getAdminVerificationDocAsync(
  userId: string
): Promise<{ id_document_data: string; full_name: string; business_name: string } | undefined> {
  if (isPgDriver()) {
    return pgGetAdminVerificationDoc(userId);
  }
  return db
    .prepare('SELECT id_document_data, full_name, business_name FROM profiles WHERE id = ?')
    .get(userId) as { id_document_data: string; full_name: string; business_name: string } | undefined;
}

export async function decideHostVerificationAsync(params: {
  adminId: string;
  userId: string;
  decision: 'approved' | 'rejected';
  ipAddress: string;
}): Promise<void> {
  if (isPgDriver()) {
    await pgDecideHostVerification(params);
    return;
  }
  const role = params.decision === 'approved' ? 'host' : 'attendee';
  db.prepare('UPDATE profiles SET host_status = ?, role = CASE WHEN role = ? THEN role ELSE ? END WHERE id = ?').run(
    params.decision,
    'admin',
    role,
    params.userId
  );
  createNotification(
    params.userId,
    'host_decision',
    params.decision === 'approved'
      ? 'Your host verification is approved! You can now create and publish events.'
      : 'Your host verification needs attention. Please check your ID photo and mobile money number and resubmit.',
    '/profile',
    `Host Verification ${params.decision === 'approved' ? 'Approved' : 'Update'}`
  );
  recordAdminAudit({
    adminId: params.adminId,
    action: `verification_${params.decision}`,
    targetType: 'profile',
    targetId: params.userId,
    ipAddress: params.ipAddress,
  });
}

export async function decideAdminEventAsync(params: {
  adminId: string;
  eventId: string;
  decision: 'live' | 'rejected';
  reason: string;
  ipAddress: string;
}): Promise<void> {
  if (isPgDriver()) {
    await pgDecideAdminEvent(params);
    return;
  }
  const ev = db.prepare('SELECT id, host_id, title FROM events WHERE id = ?').get(params.eventId) as
    | { id: string; host_id: string; title: string }
    | undefined;
  if (!ev) throw new StoreError(404, 'Event not found.');

  db.prepare('UPDATE events SET status = ?, rejection_reason = ? WHERE id = ?').run(
    params.decision,
    params.decision === 'rejected' ? params.reason || 'Please review event details and resubmit.' : '',
    ev.id
  );
  createNotification(
    ev.host_id,
    'event_decision',
    params.decision === 'live'
      ? `Your event "${ev.title}" is now LIVE on the VibesRidge feed!`
      : `Your event "${ev.title}" was not approved: ${params.reason || 'Please check details.'}`,
    '/host',
    `Event ${params.decision === 'live' ? 'Approved' : 'Rejected'}: ${ev.title}`
  );
  recordAdminAudit({
    adminId: params.adminId,
    action: `event_${params.decision}`,
    targetType: 'event',
    targetId: ev.id,
    metadata: params.decision === 'rejected' ? { reason: params.reason } : {},
    ipAddress: params.ipAddress,
  });
}

export async function updateAdminEventFlagsAsync(params: {
  adminId: string;
  eventId: string;
  manualPaymentEnabled?: boolean;
  listingFeeWaived?: boolean;
  ipAddress: string;
}): Promise<void> {
  if (isPgDriver()) {
    await pgUpdateAdminEventFlags(params);
    return;
  }
  if (typeof params.manualPaymentEnabled === 'boolean') {
    db.prepare('UPDATE events SET manual_payment_enabled = ? WHERE id = ?').run(
      params.manualPaymentEnabled ? 1 : 0,
      params.eventId
    );
  }
  if (typeof params.listingFeeWaived === 'boolean') {
    db.prepare('UPDATE events SET listing_fee_waived = ? WHERE id = ?').run(
      params.listingFeeWaived ? 1 : 0,
      params.eventId
    );
  }
  recordAdminAudit({
    adminId: params.adminId,
    action: 'event_flags_updated',
    targetType: 'event',
    targetId: params.eventId,
    metadata: {
      ...(typeof params.manualPaymentEnabled === 'boolean'
        ? { manualPaymentEnabled: params.manualPaymentEnabled }
        : {}),
      ...(typeof params.listingFeeWaived === 'boolean'
        ? { listingFeeWaived: params.listingFeeWaived }
        : {}),
    },
    ipAddress: params.ipAddress,
  });
}

export async function refundOrderByAdminAsync(params: {
  adminId: string;
  orderId: string;
  buyerId: string;
  orderRef: string;
  refundRes: { refundReference: string; status: string };
  ipAddress: string;
}): Promise<void> {
  if (isPgDriver()) {
    await pgRefundOrderByAdmin(params);
    return;
  }
  withTransaction(() => {
    db.prepare("UPDATE orders SET status = 'refunded' WHERE id = ?").run(params.orderId);
    db.prepare("UPDATE tickets SET status = 'refunded' WHERE order_id = ?").run(params.orderId);
    db.prepare(
      'INSERT INTO payment_events (id, order_id, raw_provider_payload, received_at) VALUES (?, ?, ?, ?)'
    ).run(generateId('pevt'), params.orderId, JSON.stringify(params.refundRes), new Date().toISOString());
  });
  createNotification(
    params.buyerId,
    'refund',
    `Your order ${params.orderRef} has been refunded (${params.refundRes.refundReference}).`,
    '/payments',
    `Refund processed: ${params.orderRef}`
  );
  recordAdminAudit({
    adminId: params.adminId,
    action: 'payment_refunded',
    targetType: 'order',
    targetId: params.orderId,
    metadata: { refundReference: params.refundRes.refundReference },
    ipAddress: params.ipAddress,
  });
}

export async function getPayoutWithHostMobileAsync(
  payoutId: string
): Promise<Record<string, unknown> | undefined> {
  if (isPgDriver()) {
    return pgGetPayoutWithHostMobile(payoutId);
  }
  return db
    .prepare('SELECT p.*, u.mobile_number FROM payouts p JOIN profiles u ON u.id = p.host_id WHERE p.id = ?')
    .get(payoutId) as Record<string, unknown> | undefined;
}

export async function markPayoutPaidAsync(params: {
  adminId: string;
  payoutId: string;
  hostId: string;
  hostMobile: string;
  netCents: number;
  paidRef: string;
  ipAddress: string;
}): Promise<void> {
  if (isPgDriver()) {
    await pgMarkPayoutPaid(params);
    return;
  }
  const nowIso = new Date().toISOString();
  db.prepare("UPDATE payouts SET status = 'paid', paid_reference = ?, paid_at = ?, paid_by = ? WHERE id = ?").run(
    params.paidRef,
    nowIso,
    params.adminId,
    params.payoutId
  );
  createNotification(
    params.hostId,
    'payout_paid',
    `Payout of M${(params.netCents / 100).toFixed(2)} sent to ${params.hostMobile}. Ref: ${params.paidRef}.`,
    '/host',
    'VibesRidge Host Payout Sent'
  );
  recordAdminAudit({
    adminId: params.adminId,
    action: 'payout_marked_paid',
    targetType: 'payout',
    targetId: params.payoutId,
    metadata: { paidRef: params.paidRef },
    ipAddress: params.ipAddress,
  });
}

export async function adminHideCommentAsync(params: {
  adminId: string;
  commentId: string;
  ipAddress: string;
}): Promise<void> {
  if (isPgDriver()) {
    await pgAdminHideComment(params);
    return;
  }
  db.prepare("UPDATE comments SET status = 'hidden' WHERE id = ?").run(params.commentId);
  db.prepare("UPDATE reports SET status = 'resolved' WHERE target_type = 'comment' AND target_id = ?").run(
    params.commentId
  );
  recordAdminAudit({
    adminId: params.adminId,
    action: 'comment_hidden',
    targetType: 'comment',
    targetId: params.commentId,
    ipAddress: params.ipAddress,
  });
}

export async function adminResolveReportAsync(params: {
  adminId: string;
  reportId: string;
  ipAddress: string;
}): Promise<void> {
  if (isPgDriver()) {
    await pgAdminResolveReport(params);
    return;
  }
  db.prepare("UPDATE reports SET status = 'resolved' WHERE id = ?").run(params.reportId);
  recordAdminAudit({
    adminId: params.adminId,
    action: 'report_resolved',
    targetType: 'report',
    targetId: params.reportId,
    ipAddress: params.ipAddress,
  });
}

export async function adminSuspendUserAsync(params: {
  adminId: string;
  targetId: string;
  suspend: boolean;
  ipAddress: string;
}): Promise<void> {
  if (isPgDriver()) {
    await pgAdminSuspendUser(params);
    return;
  }
  db.prepare('UPDATE profiles SET is_suspended = ? WHERE id = ?').run(params.suspend ? 1 : 0, params.targetId);
  if (params.suspend) {
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(params.targetId);
  }
  recordAdminAudit({
    adminId: params.adminId,
    action: params.suspend ? 'user_suspended' : 'user_unsuspended',
    targetType: 'profile',
    targetId: params.targetId,
    ipAddress: params.ipAddress,
  });
}

export async function adminUpdateSettingsAsync(params: {
  adminId: string;
  updates: Record<string, number>;
  ipAddress: string;
}): Promise<Record<string, number>> {
  if (isPgDriver()) {
    return pgAdminUpdateSettings(params);
  }
  const upsert = db.prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(params.updates)) {
    upsert.run(k, String(v));
  }
  recordAdminAudit({
    adminId: params.adminId,
    action: 'settings_updated',
    targetType: 'app_settings',
    metadata: params.updates,
    ipAddress: params.ipAddress,
  });
  return getSettingsMap();
}
