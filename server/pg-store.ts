import { isAdminBootstrapEnabled, isPaidPaymentsEnabled, isProduction } from './config.ts';
import {
  generateGatePin,
  generateId,
  generatePasswordResetToken,
  generateQrToken,
  generateReferenceCode,
  generateSessionToken,
  hashGatePin,
  hashPassword,
  sha256,
} from './crypto.ts';
import { calculateTicketServiceFee } from './pricing.ts';
import { pgQuery, pgQueryOne, withPgTransaction, type PgTx } from './pg.ts';

export class StoreError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'StoreError';
    this.status = status;
  }
}

export interface PgUserProfile {
  id: string;
  full_name: string;
  email: string;
  mobile_number: string;
  avatar_url: string;
  role: 'attendee' | 'host' | 'admin';
  host_status: 'none' | 'pending' | 'approved' | 'rejected';
  business_name: string;
  is_suspended: boolean;
  created_at: string;
}

export function asIso(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  if (val === null || val === undefined) return '';
  return String(val);
}

export function asIsoOrNull(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  const s = String(val);
  return s ? s : null;
}

export async function pgCreateNotification(
  executor: PgTx | { query: typeof pgQuery },
  userId: string,
  type: string,
  message: string,
  link = '',
  emailSubject?: string
): Promise<void> {
  const now = new Date().toISOString();
  await executor.query(
    `INSERT INTO notifications (id, user_id, type, message, link, created_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [generateId('ntf'), userId, type, message, link, now]
  );

  if (emailSubject) {
    const userRes = await executor.query<{ email: string }>(
      'SELECT email FROM profiles WHERE id = $1',
      [userId]
    );
    const email = userRes.rows[0]?.email;
    if (email) {
      await executor.query(
        `INSERT INTO email_outbox (id, recipient_email, subject, body, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [generateId('eml'), email, emailSubject, message, now]
      );
    }
  }
}

export async function pgGetSettingsMap(executor: PgTx | { query: typeof pgQuery } = { query: pgQuery }): Promise<Record<string, number>> {
  const res = await executor.query<{ key: string; value: string }>(
    'SELECT key, value FROM app_settings'
  );
  const map: Record<string, number> = {
    service_fee_percent: 8,
    service_fee_min: 500,
    listing_fee: 10000,
    boost_fee: 15000,
    reservation_minutes: 5,
    payout_hold_hours: 48,
  };
  for (const r of res.rows) {
    const n = Number(r.value);
    if (!Number.isNaN(n)) {
      map[r.key] = n;
    }
  }
  return map;
}

export async function pgRecordAdminAudit(
  tx: PgTx,
  params: {
    adminId?: string | null;
    action: string;
    targetType?: string;
    targetId?: string;
    metadata?: Record<string, unknown>;
    ipAddress?: string;
  }
): Promise<void> {
  await tx.query(
    `INSERT INTO admin_audit_log (id, admin_id, action, target_type, target_id, metadata_json, ip_address, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      generateId('aud'),
      params.adminId ?? null,
      params.action,
      params.targetType ?? '',
      params.targetId ?? '',
      JSON.stringify(params.metadata ?? {}),
      params.ipAddress ?? '',
      new Date().toISOString(),
    ]
  );
}

// ---------------- SESSION MANAGEMENT ----------------

export async function pgCreateSession(userId: string, ttlDays = 14): Promise<string> {
  const token = generateSessionToken();
  const now = Date.now();
  const expiresAt = new Date(now + ttlDays * 24 * 60 * 60 * 1000).toISOString();
  await pgQuery(
    `INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
     VALUES ($1, $2, $3, $4)`,
    [sha256(token), userId, expiresAt, new Date(now).toISOString()]
  );
  return token;
}

export async function pgResolveSession(token: string): Promise<PgUserProfile | undefined> {
  if (!token) return undefined;
  const row = await pgQueryOne<PgUserProfile>(
    `SELECT p.id, p.full_name, p.email, p.mobile_number, p.avatar_url,
            p.role, p.host_status, p.business_name, p.is_suspended, p.created_at
     FROM sessions s
     JOIN profiles p ON p.id = s.user_id
     WHERE s.token_hash = $1
       AND s.expires_at > $2
       AND p.is_suspended = FALSE`,
    [sha256(token), new Date().toISOString()]
  );
  if (!row) return undefined;
  return {
    ...row,
    is_suspended: Boolean(row.is_suspended),
    created_at: asIso(row.created_at),
  };
}

export async function pgRevokeSession(token: string): Promise<void> {
  if (!token) return;
  await pgQuery('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
}

export async function pgRevokeAllUserSessions(userId: string, tx?: PgTx): Promise<void> {
  const run = tx ? tx.query.bind(tx) : pgQuery;
  await run('DELETE FROM sessions WHERE user_id = $1', [userId]);
}

// ---------------- CONCURRENT TICKET CHECKOUT & RESERVATIONS ----------------

export interface PgCheckoutItemInput {
  ticketTypeId: string;
  holderNames: string[];
}

export async function pgReserveTicketsForOrder(params: {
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
  const requestedQty = params.items.reduce(
    (sum, item) => sum + (Array.isArray(item.holderNames) ? item.holderNames.length : 0),
    0
  );
  if (requestedQty < 1 || requestedQty > 10) {
    throw new StoreError(400, 'Select between 1 and 10 tickets per order.');
  }

  return withPgTransaction(async (tx) => {
    const evRes = await tx.query<{
      id: string;
      title: string;
      status: string;
      manual_payment_enabled: boolean;
    }>(
      `SELECT id, title, status, manual_payment_enabled
       FROM events
       WHERE id = $1 AND status = 'live'`,
      [params.eventId]
    );
    const ev = evRes.rows[0];
    if (!ev) {
      throw new StoreError(404, 'Event is not available for ticket sales.');
    }

    const settings = await pgGetSettingsMap(tx);
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresAt = new Date(
      now.getTime() + (settings.reservation_minutes ?? 5) * 60 * 1000
    ).toISOString();

    const uniqueSortedIds = Array.from(
      new Set(
        params.items
          .filter((i) => Array.isArray(i.holderNames) && i.holderNames.length > 0)
          .map((i) => i.ticketTypeId)
      )
    ).sort();

    // Lock parent ticket_types rows in deterministic order to serialize concurrent inventory checks without deadlocks.
    const lockedTypesRes = await tx.query<{
      id: string;
      name: string;
      price_lsl: number;
      quantity_total: number;
      sales_end_at: string;
    }>(
      `SELECT id, name, price_lsl, quantity_total, sales_end_at
       FROM ticket_types
       WHERE event_id = $1 AND id = ANY($2::text[])
       ORDER BY id ASC
       FOR UPDATE`,
      [params.eventId, uniqueSortedIds]
    );

    const typeMap = new Map(lockedTypesRes.rows.map((r) => [r.id, r]));

    let subtotal = 0;
    let serviceFee = 0;
    const normalizedItems: Array<{
      ticketTypeId: string;
      name: string;
      priceLsl: number;
      quantity: number;
      holderNames: string[];
    }> = [];

    for (const item of params.items) {
      const qty = Array.isArray(item.holderNames) ? item.holderNames.length : 0;
      if (qty <= 0) continue;

      const tt = typeMap.get(item.ticketTypeId);
      if (!tt) {
        throw new StoreError(400, 'Ticket type not found.');
      }
      if (new Date(tt.sales_end_at).getTime() < now.getTime()) {
        throw new StoreError(400, `Sales have closed for ${tt.name}.`);
      }

      const soldRes = await tx.query<{ c: string }>(
        `SELECT COUNT(*)::text AS c
         FROM tickets
         WHERE ticket_type_id = $1 AND status IN ('valid', 'checked_in')`,
        [tt.id]
      );
      const reservedRes = await tx.query<{ c: string }>(
        `SELECT COALESCE(SUM(quantity), 0)::text AS c
         FROM reservations
         WHERE ticket_type_id = $1 AND expires_at > $2`,
        [tt.id, nowIso]
      );
      const sold = Number(soldRes.rows[0]?.c || 0);
      const reserved = Number(reservedRes.rows[0]?.c || 0);
      const available = Number(tt.quantity_total) - sold - reserved;

      if (available < qty) {
        throw new StoreError(
          400,
          `Only ${Math.max(0, available)} tickets remaining for ${tt.name}.`
        );
      }

      subtotal += Number(tt.price_lsl) * qty;
      serviceFee += calculateTicketServiceFee(Number(tt.price_lsl), settings) * qty;
      normalizedItems.push({
        ticketTypeId: tt.id,
        name: tt.name,
        priceLsl: Number(tt.price_lsl),
        quantity: qty,
        holderNames: item.holderNames.map((n) =>
          String(n || params.buyerFullName).trim().slice(0, 80)
        ),
      });
    }

    const total = subtotal + serviceFee;
    if (total > 0 && !isPaidPaymentsEnabled()) {
      throw new StoreError(
        503,
        'Paid ticket checkout is disabled until a verified payment provider is configured.'
      );
    }
    if (total > 0 && params.mobileNumber.length < 11) {
      throw new StoreError(
        400,
        'Enter a valid Lesotho mobile money number (e.g. 5812 3456).'
      );
    }
    if (params.provider === 'manual') {
      if (!ev.manual_payment_enabled) {
        throw new StoreError(400, 'Manual payment mode is not enabled for this event.');
      }
      if (!params.manualTxRef) {
        throw new StoreError(
          400,
          'Enter the mobile money transaction reference from your payment.'
        );
      }
    }

    const orderId = generateId('ord');
    const orderRef = `VRORD-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    const providerRef = `${params.provider.toUpperCase()}-INIT-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 6)
      .toUpperCase()}`;

    await tx.query(
      `INSERT INTO orders (
        id, order_ref, buyer_id, event_id, order_kind, subtotal, service_fee, total,
        provider, provider_reference, status, mobile_number, items_json, manual_tx_ref, created_at
      ) VALUES ($1, $2, $3, $4, 'ticket', $5, $6, $7, $8, $9, 'pending', $10, $11, $12, $13)`,
      [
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
        nowIso,
      ]
    );

    for (const item of normalizedItems) {
      await tx.query(
        `INSERT INTO reservations (id, order_id, ticket_type_id, quantity, expires_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [generateId('res'), orderId, item.ticketTypeId, item.quantity, expiresAt]
      );
    }

    return {
      orderId,
      orderRef,
      providerReference: providerRef,
      eventTitle: ev.title || 'VibesRidge',
      total,
      expiresAt,
    };
  });
}

export async function pgExpirePendingReservations(nowIso = new Date().toISOString()): Promise<number> {
  return withPgTransaction(async (tx) => {
    const expiredRes = await tx.query<{ id: string; order_id: string }>(
      `SELECT id, order_id
       FROM reservations
       WHERE expires_at < $1
       FOR UPDATE SKIP LOCKED`,
      [nowIso]
    );
    if (expiredRes.rows.length === 0) return 0;

    const reservationIds = expiredRes.rows.map((r) => r.id);
    const orderIds = Array.from(new Set(expiredRes.rows.map((r) => r.order_id)));

    await tx.query(
      `UPDATE orders
       SET status = 'failed'
       WHERE id = ANY($1::text[]) AND status = 'pending'`,
      [orderIds]
    );
    await tx.query('DELETE FROM reservations WHERE id = ANY($1::text[])', [reservationIds]);
    return expiredRes.rows.length;
  });
}

// ---------------- QR VERIFICATION & HOST / GATE AUTHORIZATION ----------------

export async function pgHostCheckinTicket(params: {
  actorId: string;
  actorRole: 'attendee' | 'host' | 'admin';
  actorHostStatus: string;
  ticketId: string;
  action: 'checkin' | 'reentry';
  gateLabel: string;
}): Promise<{ ok: true; status: 'checked_in'; checkedInAt: string; checkedInGate: string; reentry?: boolean }> {
  if (params.actorHostStatus !== 'approved' && params.actorRole !== 'admin') {
    throw new StoreError(403, 'Verified host access is required.');
  }

  return withPgTransaction(async (tx) => {
    const lookup = await tx.query<{
      id: string;
      event_id: string;
      ticket_status: string;
      host_id: string;
      reentry_allowed: boolean;
      order_status: string;
    }>(
      `SELECT t.id, t.event_id, t.status AS ticket_status, e.host_id, e.reentry_allowed, o.status AS order_status
       FROM tickets t
       JOIN events e ON e.id = t.event_id
       JOIN orders o ON o.id = t.order_id
       WHERE t.id = $1
       FOR UPDATE OF t`,
      [params.ticketId]
    );

    const row = lookup.rows[0];
    // Verified hosts retain permission to scan/check in tickets ONLY for their own events (or admin).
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
      await tx.query(
        `INSERT INTO checkin_log (id, ticket_id, event_id, action, gate_label, at)
         VALUES ($1, $2, $3, 'reentry', $4, $5)`,
        [generateId('chk'), row.id, row.event_id, label, nowIso]
      );
      return {
        ok: true,
        status: 'checked_in',
        checkedInAt: nowIso,
        checkedInGate: label,
        reentry: true,
      };
    }

    const updated = await tx.query<{ id: string }>(
      `UPDATE tickets
       SET status = 'checked_in', checked_in_at = $1, checked_in_gate = $2
       WHERE id = $3 AND status = 'valid'
       RETURNING id`,
      [nowIso, label, row.id]
    );

    if (updated.rows.length !== 1) {
      throw new StoreError(409, 'Ticket is already checked in.');
    }

    await tx.query(
      `INSERT INTO checkin_log (id, ticket_id, event_id, action, gate_label, at)
       VALUES ($1, $2, $3, 'checkin', $4, $5)`,
      [generateId('chk'), row.id, row.event_id, label, nowIso]
    );

    return { ok: true, status: 'checked_in', checkedInAt: nowIso, checkedInGate: label };
  });
}

export async function pgGateScanTicket(params: {
  assignedEventId: string;
  qrTokenRaw?: string;
  referenceCodeRaw?: string;
  holderNameRaw?: string;
  gateLabel?: string;
}): Promise<Record<string, unknown>> {
  const gateLabel = (params.gateLabel || 'Main Gate').trim() || 'Main Gate';
  const qrTokenRaw = (params.qrTokenRaw || '').trim();
  const referenceCodeRaw = (params.referenceCodeRaw || '').trim().toUpperCase();
  const holderNameRaw = (params.holderNameRaw || '').trim();

  if (!qrTokenRaw && !(referenceCodeRaw && holderNameRaw)) {
    throw new StoreError(400, 'Provide a QR scan or both reference code and holder name.');
  }

  return withPgTransaction(async (tx) => {
    const evRes = await tx.query<{ id: string; reentry_allowed: boolean }>(
      'SELECT id, reentry_allowed FROM events WHERE id = $1',
      [params.assignedEventId]
    );
    const ev = evRes.rows[0];
    if (!ev) {
      throw new StoreError(404, 'Event not found for gate session.');
    }

    let lookupMode: 'qr' | 'manual' = 'qr';
    let ticketRow:
      | {
          id: string;
          event_id: string;
          holder_name: string;
          reference_code: string;
          status: string;
          checked_in_at: string | null;
          ticket_type_name: string;
        }
      | undefined;

    if (qrTokenRaw) {
      const tokenPart = qrTokenRaw.includes('/t/')
        ? qrTokenRaw.split('/t/').pop()!.split('?')[0]
        : qrTokenRaw;
      const res = await tx.query<{
        id: string;
        event_id: string;
        holder_name: string;
        reference_code: string;
        status: string;
        checked_in_at: string | null;
        ticket_type_name: string;
      }>(
        `SELECT t.id, t.event_id, t.holder_name, t.reference_code, t.status, t.checked_in_at,
                tt.name AS ticket_type_name
         FROM tickets t
         JOIN ticket_types tt ON tt.id = t.ticket_type_id
         WHERE t.token_hash = $1
         FOR UPDATE OF t`,
        [sha256(tokenPart)]
      );
      ticketRow = res.rows[0];
    } else {
      lookupMode = 'manual';
      const res = await tx.query<{
        id: string;
        event_id: string;
        holder_name: string;
        reference_code: string;
        status: string;
        checked_in_at: string | null;
        ticket_type_name: string;
      }>(
        `SELECT t.id, t.event_id, t.holder_name, t.reference_code, t.status, t.checked_in_at,
                tt.name AS ticket_type_name
         FROM tickets t
         JOIN ticket_types tt ON tt.id = t.ticket_type_id
         WHERE UPPER(t.reference_code) = $1
         FOR UPDATE OF t`,
        [referenceCodeRaw]
      );
      ticketRow = res.rows[0];
    }

    const nowIso = new Date().toISOString();

    if (!ticketRow) {
      await tx.query(
        `INSERT INTO checkin_log (id, ticket_id, event_id, action, gate_label, reason, at)
         VALUES ($1, NULL, $2, 'rejected', $3, 'Ticket not found', $4)`,
        [generateId('chk'), params.assignedEventId, gateLabel, nowIso]
      );
      return { result: 'invalid', reason: 'Ticket not found' };
    }

    // Gate staff remain strictly restricted to their assigned event.
    if (ticketRow.event_id !== params.assignedEventId) {
      await tx.query(
        `INSERT INTO checkin_log (id, ticket_id, event_id, action, gate_label, reason, at)
         VALUES ($1, $2, $3, 'rejected', $4, 'Wrong event', $5)`,
        [generateId('chk'), ticketRow.id, params.assignedEventId, gateLabel, nowIso]
      );
      return { result: 'invalid', reason: 'Wrong event' };
    }

    if (
      lookupMode === 'manual' &&
      ticketRow.holder_name.trim().toLowerCase() !== holderNameRaw.toLowerCase()
    ) {
      await tx.query(
        `INSERT INTO checkin_log (id, ticket_id, event_id, action, gate_label, reason, at)
         VALUES ($1, $2, $3, 'rejected', $4, 'Holder name does not match', $5)`,
        [generateId('chk'), ticketRow.id, params.assignedEventId, gateLabel, nowIso]
      );
      return { result: 'invalid', reason: 'Holder name does not match' };
    }

    if (ticketRow.status === 'void' || ticketRow.status === 'refunded') {
      const reason = ticketRow.status === 'refunded' ? 'Ticket refunded' : 'Ticket void';
      await tx.query(
        `INSERT INTO checkin_log (id, ticket_id, event_id, action, gate_label, reason, at)
         VALUES ($1, $2, $3, 'rejected', $4, $5, $6)`,
        [generateId('chk'), ticketRow.id, params.assignedEventId, gateLabel, reason, nowIso]
      );
      return { result: 'invalid', reason };
    }

    // Atomic conditional admission prevents duplicate check-in across concurrent scanners.
    const claimed = await tx.query<{ id: string }>(
      `UPDATE tickets
       SET status = 'checked_in', checked_in_at = $1, checked_in_gate = $2
       WHERE id = $3 AND event_id = $4 AND status = 'valid'
       RETURNING id`,
      [nowIso, gateLabel, ticketRow.id, params.assignedEventId]
    );

    if (claimed.rows.length !== 1) {
      const checkedAt = asIsoOrNull(ticketRow.checked_in_at) || nowIso;
      if (ev.reentry_allowed) {
        return {
          result: 'already_checked_in',
          ticketId: ticketRow.id,
          holderName: ticketRow.holder_name,
          ticketType: ticketRow.ticket_type_name,
          referenceCode: ticketRow.reference_code,
          checkedInAt: checkedAt,
          reentryAllowed: true,
        };
      }
      await tx.query(
        `INSERT INTO checkin_log (id, ticket_id, event_id, action, gate_label, reason, at)
         VALUES ($1, $2, $3, 'rejected', $4, 'Already checked in (re-entry disabled)', $5)`,
        [generateId('chk'), ticketRow.id, params.assignedEventId, gateLabel, nowIso]
      );
      return {
        result: 'invalid',
        reason: `Already checked in at ${new Date(checkedAt).toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        })} (re-entry off)`,
      };
    }

    await tx.query(
      `INSERT INTO checkin_log (id, ticket_id, event_id, action, gate_label, at)
       VALUES ($1, $2, $3, 'checkin', $4, $5)`,
      [generateId('chk'), ticketRow.id, params.assignedEventId, gateLabel, nowIso]
    );

    return {
      result: 'valid',
      ticketId: ticketRow.id,
      holderName: ticketRow.holder_name,
      ticketType: ticketRow.ticket_type_name,
      referenceCode: ticketRow.reference_code,
      checkedInAt: nowIso,
    };
  });
}

// ---------------- PASSWORD RESET TOKEN CONSUMPTION ----------------

export async function pgConsumePasswordResetToken(params: {
  rawToken: string;
  newPassword: string;
  confirmPassword: string;
}): Promise<void> {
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

  await withPgTransaction(async (tx) => {
    const res = await tx.query<{
      id: string;
      user_id: string;
      expires_at: string;
      used_at: string | null;
      role: string;
      is_suspended: boolean;
    }>(
      `SELECT prt.id, prt.user_id, prt.expires_at, prt.used_at, p.role, p.is_suspended
       FROM password_reset_tokens prt
       JOIN profiles p ON p.id = prt.user_id
       WHERE prt.token_hash = $1
       FOR UPDATE OF prt`,
      [tokenHash]
    );
    const row = res.rows[0];
    if (!row || row.used_at !== null || new Date(row.expires_at).getTime() <= Date.now()) {
      throw new StoreError(400, 'This password reset link is invalid or has expired.');
    }
    if (row.role === 'admin') {
      await tx.query(
        'UPDATE password_reset_tokens SET used_at = $1 WHERE id = $2 AND used_at IS NULL',
        [nowIso, row.id]
      );
      throw new StoreError(403, 'Administrator password recovery must be completed on the server.');
    }
    if (row.is_suspended) {
      throw new StoreError(403, 'This account is currently suspended.');
    }

    const claimed = await tx.query<{ id: string }>(
      `UPDATE password_reset_tokens
       SET used_at = $1
       WHERE id = $2 AND used_at IS NULL AND expires_at > $1
       RETURNING id`,
      [nowIso, row.id]
    );
    if (claimed.rows.length !== 1) {
      throw new StoreError(400, 'This password reset link is invalid or has expired.');
    }

    await tx.query(
      'UPDATE password_reset_tokens SET used_at = $1 WHERE user_id = $2 AND used_at IS NULL',
      [nowIso, row.user_id]
    );
    await tx.query('UPDATE profiles SET password_hash = $1 WHERE id = $2', [
      hashPassword(params.newPassword),
      row.user_id,
    ]);
    await pgRevokeAllUserSessions(row.user_id, tx);
  });
}

// ---------------- PAYMENT IDEMPOTENCY ----------------

export async function pgFinalizeOrderFromProvider(params: {
  providerReference: string;
  status: 'paid' | 'failed' | 'needs_review';
  amountCents?: number;
  currency?: string;
  rawPayload: unknown;
  notify?: boolean;
}): Promise<{ orderId: string; status: string; alreadyProcessed: boolean }> {
  return withPgTransaction(async (tx) => {
    const orderRes = await tx.query<{
      id: string;
      order_ref: string;
      buyer_id: string;
      event_id: string;
      order_kind: string;
      total: number;
      status: string;
      items_json: string;
    }>(
      `SELECT id, order_ref, buyer_id, event_id, order_kind, total, status, items_json
       FROM orders
       WHERE provider_reference = $1
       FOR UPDATE`,
      [params.providerReference]
    );
    const orderRow = orderRes.rows[0];
    if (!orderRow) {
      throw new StoreError(404, 'Order not found for provider reference');
    }

    const nowIso = new Date().toISOString();
    await tx.query(
      `INSERT INTO payment_events (id, order_id, raw_provider_payload, received_at)
       VALUES ($1, $2, $3, $4)`,
      [generateId('pevt'), orderRow.id, JSON.stringify(params.rawPayload), nowIso]
    );

    if (orderRow.status === 'paid' || orderRow.status === 'refunded') {
      return { orderId: orderRow.id, status: orderRow.status, alreadyProcessed: true };
    }

    if (params.status === 'paid') {
      if (
        (typeof params.amountCents === 'number' && params.amountCents !== Number(orderRow.total)) ||
        (params.currency && params.currency !== 'LSL')
      ) {
        await tx.query("UPDATE orders SET status = 'needs_review' WHERE id = $1", [orderRow.id]);
        return { orderId: orderRow.id, status: 'needs_review', alreadyProcessed: false };
      }

      const claimed = await tx.query<{ id: string }>(
        `UPDATE orders
         SET status = 'paid', paid_at = $1
         WHERE id = $2 AND status NOT IN ('paid', 'refunded')
         RETURNING id`,
        [nowIso, orderRow.id]
      );
      if (claimed.rows.length !== 1) {
        return { orderId: orderRow.id, status: 'paid', alreadyProcessed: true };
      }

      if (orderRow.order_kind === 'ticket') {
        const items = JSON.parse(orderRow.items_json) as Array<{
          ticketTypeId: string;
          quantity: number;
          holderNames?: string[];
        }>;
        for (const item of items) {
          for (let i = 0; i < item.quantity; i++) {
            const holderName = (item.holderNames?.[i] || 'Guest').trim();
            const qrToken = generateQrToken();
            const tokenHash = sha256(qrToken);
            let refCode = generateReferenceCode();
            while (
              (await tx.query('SELECT 1 FROM tickets WHERE reference_code = $1', [refCode])).rows.length > 0
            ) {
              refCode = generateReferenceCode();
            }
            await tx.query(
              `INSERT INTO tickets (
                id, order_id, event_id, ticket_type_id, holder_name,
                reference_code, token_hash, qr_token, status, created_at
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'valid', $9)`,
              [
                generateId('tkt'),
                orderRow.id,
                orderRow.event_id,
                item.ticketTypeId,
                holderName,
                refCode,
                tokenHash,
                qrToken,
                nowIso,
              ]
            );
          }
        }
        await tx.query('DELETE FROM reservations WHERE order_id = $1', [orderRow.id]);
        if (params.notify) {
          const evRes = await tx.query<{ title: string }>('SELECT title FROM events WHERE id = $1', [
            orderRow.event_id,
          ]);
          const title = evRes.rows[0]?.title || 'the event';
          await pgCreateNotification(
            tx,
            orderRow.buyer_id,
            'ticket_issued',
            `Payment confirmed (${orderRow.order_ref}). Your tickets for ${title} are in My Tickets.`,
            '/tickets',
            `Tickets confirmed for ${title}`
          );
        }
      } else if (orderRow.order_kind === 'listing_fee') {
        await tx.query(
          "UPDATE events SET listing_fee_paid = TRUE, status = 'pending_review' WHERE id = $1",
          [orderRow.event_id]
        );
        if (params.notify) {
          await pgCreateNotification(
            tx,
            orderRow.buyer_id,
            'payment_confirmed',
            'Listing fee paid. Your free event has been submitted for admin review.',
            '/host',
            'Listing fee received'
          );
        }
      } else if (orderRow.order_kind === 'boost_fee') {
        const until = new Date(Date.now() + 7 * 86400 * 1000).toISOString();
        await tx.query('UPDATE events SET is_boosted_until = $1 WHERE id = $2', [
          until,
          orderRow.event_id,
        ]);
        if (params.notify) {
          await pgCreateNotification(
            tx,
            orderRow.buyer_id,
            'payment_confirmed',
            'Your 7-day feed boost is now active!',
            '/host',
            'Event boost activated'
          );
        }
      }

      return { orderId: orderRow.id, status: 'paid', alreadyProcessed: false };
    }

    if (params.status === 'failed') {
      await tx.query(
        "UPDATE orders SET status = 'failed' WHERE id = $1 AND status IN ('pending', 'needs_review')",
        [orderRow.id]
      );
      await tx.query('DELETE FROM reservations WHERE order_id = $1', [orderRow.id]);
      return { orderId: orderRow.id, status: 'failed', alreadyProcessed: false };
    }

    await tx.query("UPDATE orders SET status = 'needs_review' WHERE id = $1 AND status = 'pending'", [
      orderRow.id,
    ]);
    return { orderId: orderRow.id, status: 'needs_review', alreadyProcessed: false };
  });
}

// ---------------- ADMINISTRATOR PROVISIONING ----------------

export async function pgBootstrapFirstAdmin(): Promise<{
  created: boolean;
  reason: 'created' | 'disabled' | 'production_blocked' | 'already_consumed' | 'admin_already_exists';
  adminId?: string;
}> {
  if (isProduction()) {
    if (process.env.ADMIN_BOOTSTRAP_ENABLED === 'true') {
      throw new Error('ADMIN_BOOTSTRAP_ENABLED cannot be enabled in production.');
    }
    return { created: false, reason: 'production_blocked' };
  }
  if (!isAdminBootstrapEnabled()) {
    return { created: false, reason: 'disabled' };
  }

  return withPgTransaction(async (tx) => {
    const consumed = await tx.query<{ id: number }>(
      'SELECT id FROM admin_bootstrap_state WHERE id = 1 FOR UPDATE'
    );
    if (consumed.rows.length > 0) {
      return { created: false, reason: 'already_consumed' };
    }

    const existingAdmin = await tx.query<{ id: string }>(
      "SELECT id FROM profiles WHERE role = 'admin' LIMIT 1 FOR UPDATE"
    );
    if (existingAdmin.rows.length > 0) {
      return { created: false, reason: 'admin_already_exists' };
    }

    const email = (process.env.ADMIN_BOOTSTRAP_EMAIL || '').trim().toLowerCase();
    const password = process.env.ADMIN_BOOTSTRAP_PASSWORD || '';
    const fullName = (process.env.ADMIN_BOOTSTRAP_NAME || 'Platform Admin').trim() || 'Platform Admin';

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error('Admin bootstrap requires a valid ADMIN_BOOTSTRAP_EMAIL.');
    }
    if (!password || password.length < 12) {
      throw new Error('Admin bootstrap password must be at least 12 characters long.');
    }

    const existingAccount = await tx.query<{ id: string }>(
      'SELECT id FROM profiles WHERE email = $1 FOR UPDATE',
      [email]
    );
    if (existingAccount.rows.length > 0) {
      throw new Error('Admin bootstrap rejected: email belongs to an existing account.');
    }

    const nowIso = new Date().toISOString();
    const adminId = generateId('usr');
    await tx.query(
      `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, is_suspended, consent_accepted_at, created_at)
       VALUES ($1, $2, $3, $4, 'admin', 'approved', FALSE, $5, $6)`,
      [adminId, fullName, email, hashPassword(password), nowIso, nowIso]
    );

    const stateRes = await tx.query<{ id: number }>(
      `INSERT INTO admin_bootstrap_state (id, consumed_at, admin_id)
       VALUES (1, $1, $2)
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [nowIso, adminId]
    );
    if (stateRes.rows.length !== 1) {
      throw new Error('Admin bootstrap already consumed concurrently.');
    }

    await pgRecordAdminAudit(tx, {
      adminId,
      action: 'admin_bootstrap_created',
      targetType: 'profile',
      targetId: adminId,
      metadata: { via: 'pg_startup_bootstrap' },
    });

    return { created: true, reason: 'created', adminId };
  });
}

// ---------------- BACKGROUND RECONCILIATION (NO SESSION-SCOPED ADVISORY LOCKS) ----------------

const RECONCILIATION_LEASE_KEY = 'pg_reconciliation_lease_until';

/**
 * Coordinates background reconciliation across stateless Cloud Run instances using a
 * conditional table-row lease (no session-scoped pg_advisory_lock under transaction pooling).
 */
export async function pgRunReconciliationTick(leaseTtlMs = 240_000): Promise<{
  acquiredLease: boolean;
  expiredReservations: number;
  createdPayouts: number;
}> {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const leaseUntilIso = new Date(now + leaseTtlMs).toISOString();

  const acquired = await withPgTransaction(async (tx) => {
    const res = await tx.query<{ key: string }>(
      `INSERT INTO app_settings (key, value)
       VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE
         SET value = EXCLUDED.value
         WHERE app_settings.value <= $3
       RETURNING key`,
      [RECONCILIATION_LEASE_KEY, leaseUntilIso, nowIso]
    );
    return res.rows.length === 1;
  });

  if (!acquired) {
    return { acquiredLease: false, expiredReservations: 0, createdPayouts: 0 };
  }

  const expiredReservations = await pgExpirePendingReservations(nowIso);
  let createdPayouts = 0;

  await withPgTransaction(async (tx) => {
    const settings = await pgGetSettingsMap(tx);
    const holdHours = settings.payout_hold_hours ?? 48;
    const payoutCutoff = new Date(now - holdHours * 3600 * 1000).toISOString();

    const endedRes = await tx.query<{
      id: string;
      host_id: string;
      status: string;
      listing_fee_waived: boolean;
      listing_fee_paid: boolean;
    }>(
      `SELECT id, host_id, status, listing_fee_waived, listing_fee_paid
       FROM events
       WHERE status IN ('live', 'ended') AND ends_at < $1
       FOR UPDATE SKIP LOCKED`,
      [payoutCutoff]
    );

    for (const ev of endedRes.rows) {
      if (ev.status === 'live') {
        await tx.query("UPDATE events SET status = 'ended' WHERE id = $1", [ev.id]);
      }
      const totalsRes = await tx.query<{ gross: string; fees: string }>(
        `SELECT COALESCE(SUM(subtotal), 0)::text AS gross,
                COALESCE(SUM(service_fee), 0)::text AS fees
         FROM orders
         WHERE event_id = $1 AND order_kind = 'ticket' AND status = 'paid'`,
        [ev.id]
      );
      const gross = Number(totalsRes.rows[0]?.gross || 0);
      const fees = Number(totalsRes.rows[0]?.fees || 0);
      if (gross > 0) {
        const listingFee =
          ev.listing_fee_waived || ev.listing_fee_paid ? 0 : (settings.listing_fee ?? 10000);
        const net = Math.max(0, gross - listingFee);
        const inserted = await tx.query<{ id: string }>(
          `INSERT INTO payouts (id, host_id, event_id, gross, service_fees_excluded, listing_fee, net, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'due')
           ON CONFLICT (event_id) DO NOTHING
           RETURNING id`,
          [generateId('pay'), ev.host_id, ev.id, gross, fees, listingFee, net]
        );
        if (inserted.rows.length === 1) createdPayouts++;
      }
    }
  });

  return { acquiredLease: true, expiredReservations, createdPayouts };
}

export async function pgCreateOrRotateServerAdmin(input: {
  email: string;
  password: string;
  fullName?: string;
  promote?: boolean;
}): Promise<{ adminId: string; email: string; updated: boolean }> {
  const email = input.email.trim().toLowerCase();
  const password = input.password;
  const fullName = (input.fullName || 'Platform Admin').trim() || 'Platform Admin';
  const promote = Boolean(input.promote);

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Provide a valid admin email address.');
  }
  if (!password || password.length < 12) {
    throw new Error('Admin password must be at least 12 characters long.');
  }

  return withPgTransaction(async (tx) => {
    const existingRes = await tx.query<{ id: string; role: string }>(
      'SELECT id, role FROM profiles WHERE email = $1 FOR UPDATE',
      [email]
    );
    const existing = existingRes.rows[0];
    const nowIso = new Date().toISOString();
    const passwordHash = hashPassword(password);

    if (existing) {
      if (existing.role !== 'admin' && !promote) {
        throw new Error(
          `Account ${email} already exists with role "${existing.role}". Pass --promote to upgrade it to admin.`
        );
      }

      await tx.query(
        `UPDATE profiles
         SET full_name = $1, role = 'admin', host_status = 'approved', is_suspended = FALSE, password_hash = $2
         WHERE id = $3`,
        [fullName, passwordHash, existing.id]
      );
      await pgRevokeAllUserSessions(existing.id, tx);
      await pgRecordAdminAudit(tx, {
        adminId: existing.id,
        action: existing.role === 'admin' ? 'admin_password_rotated' : 'admin_promoted',
        targetType: 'profile',
        targetId: existing.id,
        metadata: { email, via: 'pg_server_cli' },
      });
      return { adminId: existing.id, email, updated: true };
    }

    const adminId = generateId('usr');
    await tx.query(
      `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, is_suspended, consent_accepted_at, created_at)
       VALUES ($1, $2, $3, $4, 'admin', 'approved', FALSE, $5, $6)`,
      [adminId, fullName, email, passwordHash, nowIso, nowIso]
    );
    await pgRecordAdminAudit(tx, {
      adminId,
      action: 'admin_created',
      targetType: 'profile',
      targetId: adminId,
      metadata: { email, via: 'pg_server_cli' },
    });
    return { adminId, email, updated: false };
  });
}

export async function pgSyncOfflineGateScans(params: {
  assignedEventId: string;
  scans: Array<{
    referenceCode: string;
    action: 'checkin' | 'reentry';
    gateLabel: string;
    at: string;
  }>;
}): Promise<{ synced: number; duplicates: number }> {
  return withPgTransaction(async (tx) => {
    let synced = 0;
    let duplicates = 0;

    for (const s of params.scans) {
      const refCode = String(s.referenceCode || '').trim().toUpperCase();
      if (!refCode) continue;

      const ticketRes = await tx.query<{ id: string; status: string }>(
        `SELECT id, status
         FROM tickets
         WHERE event_id = $1 AND UPPER(reference_code) = $2
         FOR UPDATE`,
        [params.assignedEventId, refCode]
      );
      const ticket = ticketRes.rows[0];
      if (!ticket) continue;

      const label = (s.gateLabel || 'Offline Gate').trim() || 'Offline Gate';
      const atIso = s.at || new Date().toISOString();
      let isDuplicate = false;

      if (s.action === 'checkin') {
        const claimed = await tx.query<{ id: string }>(
          `UPDATE tickets
           SET status = 'checked_in', checked_in_at = $1, checked_in_gate = $2
           WHERE id = $3 AND event_id = $4 AND status = 'valid'
           RETURNING id`,
          [atIso, label, ticket.id, params.assignedEventId]
        );
        if (claimed.rows.length !== 1) {
          isDuplicate = ticket.status === 'checked_in';
          if (isDuplicate) duplicates++;
        }
      }

      await tx.query(
        `INSERT INTO checkin_log (
          id, ticket_id, event_id, action, gate_label, reason, at, synced_from_offline, duplicate_flagged
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, $8)`,
        [
          generateId('chk'),
          ticket.id,
          params.assignedEventId,
          s.action,
          label,
          isDuplicate ? 'Duplicate offline check-in flagged' : '',
          atIso,
          isDuplicate,
        ]
      );
      synced++;
    }

    return { synced, duplicates };
  });
}

// ---------------- AUTH, PROFILES & PASSWORD RECOVERY ----------------

export async function pgFindAdminForLogin(email: string): Promise<Record<string, unknown> | undefined> {
  return pgQueryOne<Record<string, unknown>>(
    "SELECT * FROM profiles WHERE email = $1 AND role = 'admin'",
    [email]
  );
}

export async function pgFindProfileForLogin(email: string): Promise<Record<string, unknown> | undefined> {
  return pgQueryOne<Record<string, unknown>>(
    'SELECT * FROM profiles WHERE email = $1',
    [email]
  );
}

export async function pgRegisterAttendee(params: {
  fullName: string;
  email: string;
  password: string;
  mobileNumber: string;
}): Promise<{ token: string; user: PgUserProfile }> {
  const userId = generateId('usr');
  const nowIso = new Date().toISOString();
  const token = generateSessionToken();
  const expiresAt = new Date(Date.now() + 14 * 86400 * 1000).toISOString();
  const passwordHash = hashPassword(params.password);

  try {
    const user = await withPgTransaction(async (tx) => {
      const existing = await tx.query('SELECT 1 FROM profiles WHERE email = $1 FOR UPDATE', [
        params.email,
      ]);
      if (existing.rows.length > 0) {
        throw new StoreError(409, 'An account with this email already exists.');
      }

      await tx.query(
        `INSERT INTO profiles (
          id, full_name, email, password_hash, mobile_number, role, host_status, is_suspended, consent_accepted_at, created_at
        ) VALUES ($1, $2, $3, $4, $5, 'attendee', 'none', FALSE, $6, $7)`,
        [userId, params.fullName, params.email, passwordHash, params.mobileNumber, nowIso, nowIso]
      );

      await tx.query(
        `INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
         VALUES ($1, $2, $3, $4)`,
        [sha256(token), userId, expiresAt, nowIso]
      );

      const res = await tx.query<PgUserProfile>(
        `SELECT id, full_name, email, mobile_number, avatar_url, role, host_status, business_name, is_suspended, created_at
         FROM profiles WHERE id = $1`,
        [userId]
      );
      return res.rows[0];
    });
    return { token, user };
  } catch (err) {
    if (
      err &&
      typeof err === 'object' &&
      (('sqlState' in err && (err as { sqlState: string }).sqlState === '23505') ||
        ('code' in err && (err as { code: string }).code === '23505'))
    ) {
      throw new StoreError(409, 'An account with this email already exists.');
    }
    throw err;
  }
}

export async function pgUpdateProfile(
  userId: string,
  params: { fullName: string; mobileNumber: string; businessName: string }
): Promise<PgUserProfile> {
  const row = await pgQueryOne<PgUserProfile>(
    `UPDATE profiles
     SET full_name = $1, mobile_number = $2, business_name = $3
     WHERE id = $4
     RETURNING id, full_name, email, mobile_number, avatar_url, role, host_status, business_name, is_suspended, created_at`,
    [params.fullName, params.mobileNumber, params.businessName, userId]
  );
  if (!row) throw new StoreError(404, 'Account not found.');
  return row;
}

export async function pgSubmitHostVerification(
  userId: string,
  params: { fullName: string; mobileNumber: string; businessName: string; idDocumentData: string }
): Promise<PgUserProfile> {
  const row = await pgQueryOne<PgUserProfile>(
    `UPDATE profiles
     SET full_name = $1, mobile_number = $2, business_name = $3,
         id_document_data = $4, id_document_path = $5, host_status = 'pending'
     WHERE id = $6
     RETURNING id, full_name, email, mobile_number, avatar_url, role, host_status, business_name, is_suspended, created_at`,
    [
      params.fullName,
      params.mobileNumber,
      params.businessName,
      params.idDocumentData,
      `private/id_${userId}`,
      userId,
    ]
  );
  if (!row) throw new StoreError(404, 'Account not found.');
  return row;
}

export async function pgDeleteProfileAccount(userId: string): Promise<void> {
  await withPgTransaction(async (tx) => {
    const activeRes = await tx.query<{ c: string }>(
      "SELECT COUNT(*)::text AS c FROM orders WHERE buyer_id = $1 AND status IN ('pending', 'needs_review')",
      [userId]
    );
    if (Number(activeRes.rows[0]?.c || 0) > 0) {
      throw new StoreError(400, 'Wait for pending payments to settle before deleting your account.');
    }
    await tx.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
    await tx.query(
      `UPDATE profiles
       SET full_name = 'Deleted User', email = $1, mobile_number = '',
           avatar_url = '', id_document_data = '', is_suspended = TRUE
       WHERE id = $2`,
      [`deleted_${userId}@anonymized.ls`, userId]
    );
  });
}

export async function pgIssuePasswordResetToken(params: {
  email: string;
  ipAddress: string;
}): Promise<
  | { outcome: 'ignored' }
  | { outcome: 'admin_blocked' }
  | { outcome: 'issued'; tokenId: string; rawToken: string; fullName: string; email: string }
> {
  const profile = await pgQueryOne<{
    id: string;
    full_name: string;
    email: string;
    role: string;
    is_suspended: boolean;
  }>('SELECT id, full_name, email, role, is_suspended FROM profiles WHERE email = $1', [
    params.email,
  ]);

  if (!profile || profile.is_suspended) {
    return { outcome: 'ignored' };
  }

  if (profile.role === 'admin') {
    await withPgTransaction(async (tx) => {
      await pgRecordAdminAudit(tx, {
        adminId: null,
        action: 'admin_self_reset_blocked',
        targetType: 'profile',
        targetId: profile.id,
        metadata: { via: 'forgot_password_endpoint' },
        ipAddress: params.ipAddress,
      });
    });
    return { outcome: 'admin_blocked' };
  }

  const rawToken = generatePasswordResetToken();
  const tokenHash = sha256(rawToken);
  const tokenId = generateId('prt');
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + 30 * 60 * 1000).toISOString();

  await withPgTransaction(async (tx) => {
    await tx.query(
      'UPDATE password_reset_tokens SET used_at = $1 WHERE user_id = $2 AND used_at IS NULL',
      [nowIso, profile.id]
    );
    await tx.query(
      `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, used_at, created_at, requested_ip)
       VALUES ($1, $2, $3, $4, NULL, $5, $6)`,
      [tokenId, profile.id, tokenHash, expiresAt, nowIso, params.ipAddress]
    );
  });

  return {
    outcome: 'issued',
    tokenId,
    rawToken,
    fullName: profile.full_name,
    email: profile.email,
  };
}

export async function pgInvalidatePasswordResetToken(tokenId: string): Promise<void> {
  await pgQuery(
    'UPDATE password_reset_tokens SET used_at = $1 WHERE id = $2 AND used_at IS NULL',
    [new Date().toISOString(), tokenId]
  );
}

// ---------------- EVENT DISCOVERY, REACTIONS, COMMENTS & REPORTS ----------------

async function pgGetComputedTicketTypes(
  executor: PgTx | { query: typeof pgQuery },
  eventId: string,
  nowIso = new Date().toISOString()
) {
  const typesRes = await executor.query<{
    id: string;
    event_id: string;
    name: string;
    price_lsl: number;
    quantity_total: number;
    sales_end_at: string;
  }>(
    'SELECT id, event_id, name, price_lsl, quantity_total, sales_end_at FROM ticket_types WHERE event_id = $1 ORDER BY price_lsl ASC',
    [eventId]
  );

  const out: Array<Record<string, unknown>> = [];
  for (const tt of typesRes.rows) {
    const soldRes = await executor.query<{ c: string }>(
      "SELECT COUNT(*)::text AS c FROM tickets WHERE ticket_type_id = $1 AND status IN ('valid', 'checked_in')",
      [tt.id]
    );
    const reservedRes = await executor.query<{ c: string }>(
      'SELECT COALESCE(SUM(quantity), 0)::text AS c FROM reservations WHERE ticket_type_id = $1 AND expires_at > $2',
      [tt.id, nowIso]
    );
    const sold = Number(soldRes.rows[0]?.c || 0);
    const reserved = Number(reservedRes.rows[0]?.c || 0);
    const qtyTotal = Number(tt.quantity_total);
    const remaining = Math.max(0, qtyTotal - sold - reserved);
    out.push({
      id: tt.id,
      event_id: tt.event_id,
      name: tt.name,
      price_lsl: Number(tt.price_lsl),
      quantity_total: qtyTotal,
      sales_end_at: asIso(tt.sales_end_at),
      sold_count: sold,
      reserved_count: reserved,
      remaining,
    });
  }
  return out;
}

function sanitizeEventRecord(ev: Record<string, unknown>): Record<string, unknown> {
  const { gate_pin_hash: _gph, ...rest } = ev;
  return {
    ...rest,
    starts_at: asIso(ev.starts_at),
    ends_at: asIso(ev.ends_at),
    is_boosted_until: asIsoOrNull(ev.is_boosted_until),
    gate_valid_from: asIsoOrNull(ev.gate_valid_from),
    gate_valid_until: asIsoOrNull(ev.gate_valid_until),
    created_at: asIso(ev.created_at),
    reentry_allowed: Boolean(ev.reentry_allowed),
    manual_payment_enabled: Boolean(ev.manual_payment_enabled),
    listing_fee_waived: Boolean(ev.listing_fee_waived),
    listing_fee_paid: Boolean(ev.listing_fee_paid),
  };
}

export async function pgListPublicEvents(params: {
  viewerId?: string | null;
  q: string;
  category: string;
  town: string;
  dateFilter: string;
}): Promise<Array<Record<string, unknown>>> {
  const nowIso = new Date().toISOString();
  const evRes = await pgQuery<Record<string, unknown>>(
    `SELECT e.*, p.full_name AS host_name, p.business_name AS host_business_name, p.host_status
     FROM events e
     JOIN profiles p ON p.id = e.host_id
     WHERE e.status = 'live' AND e.ends_at >= $1
     ORDER BY
       CASE WHEN e.is_boosted_until IS NOT NULL AND e.is_boosted_until > $1 THEN 0 ELSE 1 END,
       e.starts_at ASC`,
    [nowIso]
  );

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
  const filtered = evRes.rows.filter((ev) => {
    if (
      q &&
      !String(ev.title).toLowerCase().includes(q) &&
      !String(ev.venue_name).toLowerCase().includes(q)
    ) {
      return false;
    }
    if (params.category && params.category !== 'All' && ev.category !== params.category) return false;
    if (params.town && params.town !== 'All' && ev.town !== params.town) return false;
    if (params.dateFilter) {
      const st = new Date(asIso(ev.starts_at));
      if (params.dateFilter === 'today' && (st < startOfToday || st > endOfToday)) return false;
      if (params.dateFilter === 'weekend' && (st < weekendStart || st > weekendEnd)) return false;
      if (params.dateFilter === 'month' && (st < startOfToday || st > endOfMonth)) return false;
    }
    return true;
  });

  const enriched: Array<Record<string, unknown>> = [];
  for (const ev of filtered) {
    const eventId = String(ev.id);
    const ticketTypes = await pgGetComputedTicketTypes({ query: pgQuery }, eventId, nowIso);
    const lowestPrice =
      ticketTypes.length > 0 ? Math.min(...ticketTypes.map((t) => Number(t.price_lsl))) : 0;
    const remainingTotal = ticketTypes.reduce((acc, t) => acc + Number(t.remaining), 0);

    const likeRow = await pgQueryOne<{ c: string }>(
      "SELECT COUNT(*)::text AS c FROM reactions WHERE event_id = $1 AND type = 'like'",
      [eventId]
    );
    const goingRow = await pgQueryOne<{ c: string }>(
      "SELECT COUNT(*)::text AS c FROM reactions WHERE event_id = $1 AND type = 'going'",
      [eventId]
    );
    const commentRow = await pgQueryOne<{ c: string }>(
      "SELECT COUNT(*)::text AS c FROM comments WHERE event_id = $1 AND status = 'visible'",
      [eventId]
    );

    let viewerLiked = false;
    let viewerGoing = false;
    if (params.viewerId) {
      viewerLiked = Boolean(
        await pgQueryOne(
          "SELECT 1 FROM reactions WHERE user_id = $1 AND event_id = $2 AND type = 'like'",
          [params.viewerId, eventId]
        )
      );
      viewerGoing = Boolean(
        await pgQueryOne(
          "SELECT 1 FROM reactions WHERE user_id = $1 AND event_id = $2 AND type = 'going'",
          [params.viewerId, eventId]
        )
      );
    }

    const safeEv = sanitizeEventRecord(ev);
    enriched.push({
      ...safeEv,
      is_boosted: Boolean(safeEv.is_boosted_until && String(safeEv.is_boosted_until) > nowIso),
      host_verified: ev.host_status === 'approved',
      lowest_price_lsl: lowestPrice,
      remaining_total: remainingTotal,
      like_count: Number(likeRow?.c || 0),
      going_count: Number(goingRow?.c || 0),
      comment_count: Number(commentRow?.c || 0),
      viewer_liked: viewerLiked,
      viewer_going: viewerGoing,
      ticket_types: ticketTypes,
    });
  }
  return enriched;
}

export async function pgGetPublicEventDetail(params: {
  eventId: string;
  viewer?: { id: string; role: string } | null;
}): Promise<Record<string, unknown>> {
  const ev = await pgQueryOne<Record<string, unknown>>(
    `SELECT e.*, p.full_name AS host_name, p.business_name AS host_business_name, p.host_status
     FROM events e
     JOIN profiles p ON p.id = e.host_id
     WHERE e.id = $1`,
    [params.eventId]
  );
  if (!ev) throw new StoreError(404, 'Event not found.');

  const canViewUnpublished =
    params.viewer && (params.viewer.role === 'admin' || params.viewer.id === ev.host_id);
  if (ev.status !== 'live' && !canViewUnpublished) {
    throw new StoreError(404, 'Event not found.');
  }

  const eventId = String(ev.id);
  const ticketTypes = await pgGetComputedTicketTypes({ query: pgQuery }, eventId);
  const commentsRes = await pgQuery<Record<string, unknown>>(
    `SELECT c.id, c.user_id, c.text, c.status, c.created_at, p.full_name AS author_name, p.role AS author_role
     FROM comments c
     JOIN profiles p ON p.id = c.user_id
     WHERE c.event_id = $1 AND c.status = 'visible'
     ORDER BY c.created_at DESC`,
    [eventId]
  );
  const comments = commentsRes.rows.map((c) => ({ ...c, created_at: asIso(c.created_at) }));

  const likeRow = await pgQueryOne<{ c: string }>(
    "SELECT COUNT(*)::text AS c FROM reactions WHERE event_id = $1 AND type = 'like'",
    [eventId]
  );
  const goingRow = await pgQueryOne<{ c: string }>(
    "SELECT COUNT(*)::text AS c FROM reactions WHERE event_id = $1 AND type = 'going'",
    [eventId]
  );

  let viewerLiked = false;
  let viewerGoing = false;
  if (params.viewer) {
    viewerLiked = Boolean(
      await pgQueryOne(
        "SELECT 1 FROM reactions WHERE user_id = $1 AND event_id = $2 AND type = 'like'",
        [params.viewer.id, eventId]
      )
    );
    viewerGoing = Boolean(
      await pgQueryOne(
        "SELECT 1 FROM reactions WHERE user_id = $1 AND event_id = $2 AND type = 'going'",
        [params.viewer.id, eventId]
      )
    );
  }

  const safeEv = sanitizeEventRecord(ev);
  return {
    ...safeEv,
    host_verified: ev.host_status === 'approved',
    like_count: Number(likeRow?.c || 0),
    going_count: Number(goingRow?.c || 0),
    viewer_liked: viewerLiked,
    viewer_going: viewerGoing,
    ticket_types: ticketTypes,
    comments,
  };
}

export async function pgToggleReaction(params: {
  userId: string;
  eventId: string;
  type: 'like' | 'going';
}): Promise<{ active: boolean; like_count: number; going_count: number }> {
  return withPgTransaction(async (tx) => {
    const evRes = await tx.query("SELECT id FROM events WHERE id = $1 AND status = 'live'", [
      params.eventId,
    ]);
    if (evRes.rows.length === 0) {
      throw new StoreError(404, 'Event not found.');
    }

    const delRes = await tx.query(
      'DELETE FROM reactions WHERE user_id = $1 AND event_id = $2 AND type = $3 RETURNING user_id',
      [params.userId, params.eventId, params.type]
    );
    let active = false;
    if (delRes.rows.length === 0) {
      await tx.query(
        `INSERT INTO reactions (user_id, event_id, type, created_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, event_id, type) DO NOTHING`,
        [params.userId, params.eventId, params.type, new Date().toISOString()]
      );
      active = true;
    }

    const likeRow = await tx.query<{ c: string }>(
      "SELECT COUNT(*)::text AS c FROM reactions WHERE event_id = $1 AND type = 'like'",
      [params.eventId]
    );
    const goingRow = await tx.query<{ c: string }>(
      "SELECT COUNT(*)::text AS c FROM reactions WHERE event_id = $1 AND type = 'going'",
      [params.eventId]
    );
    return {
      active,
      like_count: Number(likeRow.rows[0]?.c || 0),
      going_count: Number(goingRow.rows[0]?.c || 0),
    };
  });
}

export async function pgCreateComment(params: {
  userId: string;
  userFullName: string;
  userRole: string;
  eventId: string;
  text: string;
}): Promise<Record<string, unknown>> {
  return withPgTransaction(async (tx) => {
    const evRes = await tx.query<{ id: string; host_id: string; title: string }>(
      "SELECT id, host_id, title FROM events WHERE id = $1 AND status = 'live'",
      [params.eventId]
    );
    const ev = evRes.rows[0];
    if (!ev) throw new StoreError(404, 'Event not found.');

    const id = generateId('cmt');
    const nowIso = new Date().toISOString();
    await tx.query(
      "INSERT INTO comments (id, user_id, event_id, text, status, created_at) VALUES ($1, $2, $3, $4, 'visible', $5)",
      [id, params.userId, params.eventId, params.text, nowIso]
    );

    if (ev.host_id !== params.userId) {
      await pgCreateNotification(
        tx,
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
  });
}

export async function pgHideCommentByActor(params: {
  commentId: string;
  actorId: string;
  actorRole: string;
}): Promise<void> {
  const comment = await pgQueryOne<{ id: string; user_id: string; host_id: string }>(
    'SELECT c.id, c.user_id, e.host_id FROM comments c JOIN events e ON e.id = c.event_id WHERE c.id = $1',
    [params.commentId]
  );
  if (!comment) throw new StoreError(404, 'Comment not found.');
  if (params.actorRole !== 'admin' && params.actorId !== comment.host_id && params.actorId !== comment.user_id) {
    throw new StoreError(403, 'You cannot delete this comment.');
  }
  await pgQuery("UPDATE comments SET status = 'hidden' WHERE id = $1", [comment.id]);
}

export async function pgCreateReport(params: {
  reporterId: string;
  targetType: 'event' | 'comment';
  targetId: string;
  reason: string;
}): Promise<void> {
  await pgQuery(
    "INSERT INTO reports (id, reporter_id, target_type, target_id, reason, status, created_at) VALUES ($1, $2, $3, $4, $5, 'open', $6)",
    [
      generateId('rpt'),
      params.reporterId,
      params.targetType,
      params.targetId,
      params.reason.slice(0, 300),
      new Date().toISOString(),
    ]
  );
}

// ---------------- ORDERS, TICKETS WALLET & NOTIFICATIONS ----------------

export async function pgGetOrderById(orderId: string): Promise<Record<string, unknown> | undefined> {
  return pgQueryOne<Record<string, unknown>>('SELECT * FROM orders WHERE id = $1', [orderId]);
}

export async function pgGetOrderByProviderRef(
  providerReference: string
): Promise<{ total: number; status: string; created_at: string } | undefined> {
  const row = await pgQueryOne<{ total: number; status: string; created_at: unknown }>(
    'SELECT total, status, created_at FROM orders WHERE provider_reference = $1',
    [providerReference]
  );
  if (!row) return undefined;
  return {
    total: Number(row.total),
    status: String(row.status),
    created_at: asIso(row.created_at),
  };
}

export async function pgGetTicketsByOrderId(orderId: string): Promise<Array<Record<string, unknown>>> {
  const res = await pgQuery<Record<string, unknown>>('SELECT * FROM tickets WHERE order_id = $1', [
    orderId,
  ]);
  return res.rows;
}

export async function pgLogPaymentEvent(orderId: string, payload: unknown): Promise<void> {
  await pgQuery(
    'INSERT INTO payment_events (id, order_id, raw_provider_payload, received_at) VALUES ($1, $2, $3, $4)',
    [generateId('pevt'), orderId, JSON.stringify(payload), new Date().toISOString()]
  );
}

export async function pgSetOrderPendingManual(
  orderId: string,
  payload: unknown
): Promise<Record<string, unknown> | undefined> {
  return withPgTransaction(async (tx) => {
    await tx.query("UPDATE orders SET status = 'pending_manual' WHERE id = $1", [orderId]);
    await tx.query(
      'INSERT INTO payment_events (id, order_id, raw_provider_payload, received_at) VALUES ($1, $2, $3, $4)',
      [generateId('pevt'), orderId, JSON.stringify(payload), new Date().toISOString()]
    );
    const res = await tx.query<Record<string, unknown>>('SELECT * FROM orders WHERE id = $1', [
      orderId,
    ]);
    return res.rows[0];
  });
}

export async function pgSetOrderProviderRefAndLog(
  orderId: string,
  providerReference: string,
  rawPayload: unknown
): Promise<void> {
  await withPgTransaction(async (tx) => {
    await tx.query('UPDATE orders SET provider_reference = $1 WHERE id = $2', [
      providerReference,
      orderId,
    ]);
    await tx.query(
      'INSERT INTO payment_events (id, order_id, raw_provider_payload, received_at) VALUES ($1, $2, $3, $4)',
      [generateId('pevt'), orderId, JSON.stringify(rawPayload), new Date().toISOString()]
    );
  });
}

export async function pgListMyTickets(userId: string): Promise<Array<Record<string, unknown>>> {
  const res = await pgQuery<Record<string, unknown>>(
    `SELECT t.*, tt.name AS ticket_type_name, tt.price_lsl,
            e.id AS event_id, e.title AS event_title, e.starts_at, e.ends_at,
            e.venue_name, e.town, e.poster_url, e.reentry_allowed, e.status AS event_status
     FROM tickets t
     JOIN orders o ON o.id = t.order_id
     JOIN ticket_types tt ON tt.id = t.ticket_type_id
     JOIN events e ON e.id = t.event_id
     WHERE o.buyer_id = $1
     ORDER BY e.starts_at ASC, t.created_at DESC`,
    [userId]
  );
  return res.rows.map((r) => ({
    ...r,
    price_lsl: Number(r.price_lsl),
    reentry_allowed: Boolean(r.reentry_allowed),
    starts_at: asIso(r.starts_at),
    ends_at: asIso(r.ends_at),
    checked_in_at: asIsoOrNull(r.checked_in_at),
    created_at: asIso(r.created_at),
  }));
}

export async function pgListMyOrders(userId: string): Promise<Array<Record<string, unknown>>> {
  const res = await pgQuery<Record<string, unknown>>(
    `SELECT o.*, e.title AS event_title, e.starts_at AS event_starts_at, e.venue_name AS event_venue
     FROM orders o
     JOIN events e ON e.id = o.event_id
     WHERE o.buyer_id = $1
     ORDER BY o.created_at DESC`,
    [userId]
  );
  return res.rows.map((r) => ({
    ...r,
    subtotal: Number(r.subtotal),
    service_fee: Number(r.service_fee),
    total: Number(r.total),
    created_at: asIso(r.created_at),
    paid_at: asIsoOrNull(r.paid_at),
    event_starts_at: asIso(r.event_starts_at),
  }));
}

export async function pgGetNotificationsAndEmails(params: {
  userId: string;
  userEmail: string;
}): Promise<{ notifications: Array<Record<string, unknown>>; emails: Array<Record<string, unknown>> }> {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const in24h = new Date(now + 24 * 3600 * 1000).toISOString();

  await withPgTransaction(async (tx) => {
    const upcoming = await tx.query<{
      id: string;
      title: string;
      starts_at: string;
      venue_name: string;
    }>(
      `SELECT DISTINCT e.id, e.title, e.starts_at, e.venue_name
       FROM tickets t
       JOIN orders o ON o.id = t.order_id
       JOIN events e ON e.id = t.event_id
       WHERE o.buyer_id = $1 AND t.status = 'valid' AND e.status = 'live'
         AND e.starts_at > $2 AND e.starts_at <= $3`,
      [params.userId, nowIso, in24h]
    );

    for (const ev of upcoming.rows) {
      const exists = await tx.query(
        "SELECT 1 FROM notifications WHERE user_id = $1 AND type = 'event_reminder' AND link = $2",
        [params.userId, `/event/${ev.id}`]
      );
      if (exists.rows.length === 0) {
        await pgCreateNotification(
          tx,
          params.userId,
          'event_reminder',
          `Reminder: ${ev.title} starts within 24 hours at ${ev.venue_name}. Have your QR ticket ready!`,
          `/event/${ev.id}`,
          `Reminder: ${ev.title} is coming up`
        );
      }
    }
  });

  const ntfRes = await pgQuery<Record<string, unknown>>(
    'SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
    [params.userId]
  );
  const emlRes = await pgQuery<Record<string, unknown>>(
    'SELECT * FROM email_outbox WHERE recipient_email = $1 ORDER BY created_at DESC LIMIT 20',
    [params.userEmail]
  );

  return {
    notifications: ntfRes.rows,
    emails: emlRes.rows,
  };
}

export async function pgMarkAllNotificationsRead(userId: string): Promise<void> {
  await pgQuery(
    'UPDATE notifications SET read_at = $1 WHERE user_id = $2 AND read_at IS NULL',
    [new Date().toISOString(), userId]
  );
}

// ---------------- HOST EVENTS & HOST QR INSPECTION ----------------

export async function pgListHostEventsAndPayouts(hostId: string): Promise<{
  events: Array<Record<string, unknown>>;
  payouts: Array<Record<string, unknown>>;
}> {
  const evRes = await pgQuery<Record<string, unknown>>(
    'SELECT * FROM events WHERE host_id = $1 ORDER BY created_at DESC',
    [hostId]
  );
  const settings = await pgGetSettingsMap();
  const enriched: Array<Record<string, unknown>> = [];

  for (const ev of evRes.rows) {
    const eventId = String(ev.id);
    const ticketTypes = await pgGetComputedTicketTypes({ query: pgQuery }, eventId);
    const totals = await pgQueryOne<{ gross: string; fees: string }>(
      "SELECT COALESCE(SUM(subtotal), 0)::text AS gross, COALESCE(SUM(service_fee), 0)::text AS fees FROM orders WHERE event_id = $1 AND order_kind = 'ticket' AND status = 'paid'",
      [eventId]
    );
    const checkins = await pgQueryOne<{ c: string }>(
      "SELECT COUNT(*)::text AS c FROM tickets WHERE event_id = $1 AND status = 'checked_in'",
      [eventId]
    );
    const payout = await pgQueryOne<Record<string, unknown>>(
      'SELECT * FROM payouts WHERE event_id = $1',
      [eventId]
    );

    const gross = Number(totals?.gross || 0);
    const fees = Number(totals?.fees || 0);
    const listingFee =
      ev.listing_fee_waived || ev.listing_fee_paid ? 0 : (settings.listing_fee ?? 10000);
    const hasGatePin = Boolean(ev.gate_pin_hash);
    const safeEv = sanitizeEventRecord(ev);

    enriched.push({
      ...safeEv,
      has_gate_pin: hasGatePin,
      ticket_types: ticketTypes,
      gross_sales: gross,
      service_fees: fees,
      listing_fee: listingFee,
      estimated_net: Math.max(0, gross - listingFee),
      checked_in_count: Number(checkins?.c || 0),
      payout: payout || null,
    });
  }

  const payoutsRes = await pgQuery<Record<string, unknown>>(
    `SELECT p.*, e.title AS event_title
     FROM payouts p
     JOIN events e ON e.id = p.event_id
     WHERE p.host_id = $1
     ORDER BY p.status ASC, e.ends_at DESC`,
    [hostId]
  );

  return { events: enriched, payouts: payoutsRes.rows };
}

export async function pgCreateHostEvent(params: {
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
  const isFreeOnly = params.ticketTypes.every((t) => Number(t.priceLsl ?? 0) === 0);
  const eventId = generateId('evt');
  const eventCode = `LS${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const nowIso = new Date().toISOString();
  const status = params.submitForReview && !isFreeOnly ? 'pending_review' : 'draft';

  const created = await withPgTransaction(async (tx) => {
    await tx.query(
      `INSERT INTO events (
        id, event_code, host_id, title, description, category, venue_name, town, maps_url, poster_url,
        starts_at, ends_at, status, reentry_allowed, refund_policy, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [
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
        params.reentryAllowed,
        params.refundPolicy,
        nowIso,
      ]
    );

    for (const tt of params.ticketTypes) {
      const priceCents = Math.max(0, Math.round(Number(tt.priceLsl ?? 0)));
      const qty = Math.max(1, Math.round(Number(tt.quantity ?? 1)));
      const salesEnd = tt.salesEndAt
        ? new Date(String(tt.salesEndAt)).toISOString()
        : new Date(params.endsAt).toISOString();
      await tx.query(
        `INSERT INTO ticket_types (id, event_id, name, price_lsl, quantity_total, sales_end_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          generateId('tt'),
          eventId,
          String(tt.name || 'General Admission').trim(),
          priceCents,
          qty,
          salesEnd,
        ]
      );
    }

    const res = await tx.query<Record<string, unknown>>('SELECT * FROM events WHERE id = $1', [
      eventId,
    ]);
    return res.rows[0];
  });

  return {
    event: sanitizeEventRecord(created),
    requiresUpfrontListingFee: params.submitForReview && isFreeOnly,
  };
}

export async function pgGetEventById(eventId: string): Promise<Record<string, unknown> | undefined> {
  return pgQueryOne<Record<string, unknown>>('SELECT * FROM events WHERE id = $1', [eventId]);
}

export async function pgGetTicketTypesForEvent(
  eventId: string
): Promise<Array<{ id: string; price_lsl: number; quantity_total: number }>> {
  const res = await pgQuery<{ id: string; price_lsl: number; quantity_total: number }>(
    'SELECT id, price_lsl, quantity_total FROM ticket_types WHERE event_id = $1',
    [eventId]
  );
  return res.rows;
}

export async function pgCreateFeeOrder(params: {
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
  const res = await pgQueryOne<Record<string, unknown>>(
    `INSERT INTO orders (
      id, order_ref, buyer_id, event_id, order_kind, subtotal, service_fee, total,
      provider, provider_reference, status, mobile_number, items_json, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, 0, $7, $8, $9, 'pending', $10, '[]', $11)
    RETURNING *`,
    [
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
      new Date().toISOString(),
    ]
  );
  return res!;
}

export async function pgSetEventPendingReview(eventId: string): Promise<void> {
  await pgQuery("UPDATE events SET status = 'pending_review' WHERE id = $1", [eventId]);
}

export async function pgUpdateHostTicketType(params: {
  eventId: string;
  ticketTypeId: string;
  actorId: string;
  actorRole: string;
  priceLsl?: number;
  quantityTotal?: number;
}): Promise<void> {
  await withPgTransaction(async (tx) => {
    const evRes = await tx.query<{ id: string; host_id: string }>(
      'SELECT id, host_id FROM events WHERE id = $1 FOR UPDATE',
      [params.eventId]
    );
    const ev = evRes.rows[0];
    if (!ev || (ev.host_id !== params.actorId && params.actorRole !== 'admin')) {
      throw new StoreError(404, 'Event not found.');
    }
    const ttRes = await tx.query<{ id: string; price_lsl: number; quantity_total: number }>(
      'SELECT id, price_lsl, quantity_total FROM ticket_types WHERE id = $1 AND event_id = $2 FOR UPDATE',
      [params.ticketTypeId, params.eventId]
    );
    const tt = ttRes.rows[0];
    if (!tt) throw new StoreError(404, 'Ticket type not found.');

    const soldRes = await tx.query<{ c: string }>(
      "SELECT COUNT(*)::text AS c FROM tickets WHERE event_id = $1 AND status IN ('valid', 'checked_in')",
      [params.eventId]
    );
    const soldAny = Number(soldRes.rows[0]?.c || 0) > 0;
    const newPrice = params.priceLsl !== undefined ? Math.round(Number(params.priceLsl)) : Number(tt.price_lsl);
    const newQty =
      params.quantityTotal !== undefined ? Math.round(Number(params.quantityTotal)) : Number(tt.quantity_total);

    if (soldAny) {
      if (newPrice !== Number(tt.price_lsl)) {
        throw new StoreError(400, 'Ticket price cannot be edited after sales start.');
      }
      if (newQty < Number(tt.quantity_total)) {
        throw new StoreError(400, 'Ticket quantity can only be increased after sales start.');
      }
    }

    await tx.query('UPDATE ticket_types SET price_lsl = $1, quantity_total = $2 WHERE id = $3', [
      newPrice,
      newQty,
      tt.id,
    ]);
  });
}

export async function pgSetEventGateAccess(params: {
  eventId: string;
  actorId: string;
  actorRole: string;
}): Promise<{ eventCode: string; gatePath: string; pin: string; validFrom: string; validUntil: string }> {
  const ev = await pgQueryOne<{
    id: string;
    host_id: string;
    event_code: string;
    starts_at: string;
    ends_at: string;
  }>('SELECT id, host_id, event_code, starts_at, ends_at FROM events WHERE id = $1', [
    params.eventId,
  ]);
  if (!ev || (ev.host_id !== params.actorId && params.actorRole !== 'admin')) {
    throw new StoreError(404, 'Event not found.');
  }

  const pin = generateGatePin();
  const startsMs = new Date(asIso(ev.starts_at)).getTime();
  const endsMs = new Date(asIso(ev.ends_at)).getTime();
  const validFrom = new Date(startsMs - 6 * 3600 * 1000).toISOString();
  const validUntil = new Date(endsMs + 6 * 3600 * 1000).toISOString();

  await pgQuery(
    'UPDATE events SET gate_pin_hash = $1, gate_valid_from = $2, gate_valid_until = $3 WHERE id = $4',
    [hashGatePin(pin, ev.id), validFrom, validUntil, ev.id]
  );

  return {
    eventCode: ev.event_code,
    gatePath: `/gate/${ev.event_code}`,
    pin,
    validFrom,
    validUntil,
  };
}

export async function pgCancelHostEvent(params: {
  eventId: string;
  actorId: string;
  actorRole: string;
}): Promise<void> {
  await withPgTransaction(async (tx) => {
    const evRes = await tx.query<{ id: string; host_id: string; title: string }>(
      'SELECT id, host_id, title FROM events WHERE id = $1 FOR UPDATE',
      [params.eventId]
    );
    const ev = evRes.rows[0];
    if (!ev || (ev.host_id !== params.actorId && params.actorRole !== 'admin')) {
      throw new StoreError(404, 'Event not found.');
    }

    await tx.query("UPDATE events SET status = 'cancelled' WHERE id = $1", [ev.id]);
    const buyersRes = await tx.query<{ buyer_id: string }>(
      "SELECT DISTINCT buyer_id FROM orders WHERE event_id = $1 AND status = 'paid'",
      [ev.id]
    );
    for (const b of buyersRes.rows) {
      await pgCreateNotification(
        tx,
        b.buyer_id,
        'event_cancelled',
        `${ev.title} was cancelled by the host. Your order (ticket price + service fee) is queued for automatic refund.`,
        '/payments',
        `Event Cancelled: ${ev.title}`
      );
    }
  });
}

export async function pgGetHostEventDashboard(params: {
  eventId: string;
  actorId: string;
  actorRole: string;
}): Promise<{ attendees: Array<Record<string, unknown>>; logs: Array<Record<string, unknown>> }> {
  const ev = await pgQueryOne<{ id: string; host_id: string }>(
    'SELECT id, host_id FROM events WHERE id = $1',
    [params.eventId]
  );
  if (!ev || (ev.host_id !== params.actorId && params.actorRole !== 'admin')) {
    throw new StoreError(404, 'Event not found.');
  }

  const attendees = await pgQuery<Record<string, unknown>>(
    `SELECT t.id, t.holder_name, t.reference_code, t.status, t.checked_in_at, t.checked_in_gate, tt.name AS ticket_type_name
     FROM tickets t
     JOIN ticket_types tt ON tt.id = t.ticket_type_id
     WHERE t.event_id = $1
     ORDER BY t.created_at DESC`,
    [ev.id]
  );
  const logs = await pgQuery<Record<string, unknown>>(
    `SELECT cl.*, t.holder_name, t.reference_code
     FROM checkin_log cl
     LEFT JOIN tickets t ON t.id = cl.ticket_id
     WHERE cl.event_id = $1
     ORDER BY cl.at DESC LIMIT 100`,
    [ev.id]
  );
  return { attendees: attendees.rows, logs: logs.rows };
}

export async function pgGetHostAttendeesCsv(params: {
  eventId: string;
  actorId: string;
  actorRole: string;
}): Promise<{ eventCode: string; rows: Array<Record<string, unknown>> }> {
  const ev = await pgQueryOne<{ id: string; host_id: string; event_code: string }>(
    'SELECT id, host_id, event_code FROM events WHERE id = $1',
    [params.eventId]
  );
  if (!ev || (ev.host_id !== params.actorId && params.actorRole !== 'admin')) {
    throw new StoreError(404, 'Not found');
  }

  const rowsRes = await pgQuery<Record<string, unknown>>(
    `SELECT t.holder_name, tt.name AS ticket_type, t.reference_code, t.status, t.checked_in_at, t.checked_in_gate
     FROM tickets t
     JOIN ticket_types tt ON tt.id = t.ticket_type_id
     WHERE t.event_id = $1
     ORDER BY t.holder_name ASC`,
    [ev.id]
  );
  return { eventCode: ev.event_code, rows: rowsRes.rows };
}

export async function pgInspectHostQr(params: {
  actorId: string;
  actorRole: string;
  actorHostStatus: string;
  rawInput: string;
  filterEventId?: string;
}): Promise<Record<string, unknown>> {
  if (params.actorHostStatus !== 'approved' && params.actorRole !== 'admin') {
    throw new StoreError(403, 'Verified host access is required.');
  }

  const tokenPart = params.rawInput.includes('/t/')
    ? params.rawInput.split('/t/').pop()!.split('?')[0].split('#')[0].trim()
    : params.rawInput;

  const baseQuery = `
    SELECT
      t.id AS ticket_id, t.order_id, t.event_id, t.ticket_type_id, t.holder_name, t.reference_code,
      t.status AS ticket_status, t.checked_in_at, t.checked_in_gate, t.created_at AS ticket_created_at,
      tt.name AS ticket_type_name, tt.price_lsl,
      e.event_code, e.host_id, e.title AS event_title, e.venue_name, e.town, e.starts_at, e.ends_at,
      e.reentry_allowed, e.status AS event_status,
      o.order_ref, o.buyer_id, o.subtotal, o.service_fee, o.total, o.provider, o.provider_reference,
      o.status AS order_status, o.mobile_number AS payer_mobile, o.manual_tx_ref,
      o.created_at AS order_created_at, o.paid_at,
      p.full_name AS buyer_name, p.email AS buyer_email, p.mobile_number AS buyer_mobile
    FROM tickets t
    JOIN orders o ON o.id = t.order_id
    JOIN profiles p ON p.id = o.buyer_id
    JOIN ticket_types tt ON tt.id = t.ticket_type_id
    JOIN events e ON e.id = t.event_id
  `;

  let row = await pgQueryOne<Record<string, unknown>>(`${baseQuery} WHERE t.token_hash = $1`, [
    sha256(tokenPart),
  ]);
  if (!row && /^(?:VR|EL)-[A-Z0-9-]+$/i.test(tokenPart)) {
    row = await pgQueryOne<Record<string, unknown>>(
      `${baseQuery} WHERE UPPER(t.reference_code) = $1`,
      [tokenPart.toUpperCase()]
    );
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
  const ticketCountRow = await pgQueryOne<{ c: string }>(
    'SELECT COUNT(*)::text AS c FROM tickets WHERE order_id = $1',
    [orderId]
  );
  const latestPaymentEvent = await pgQueryOne<{ received_at: string; raw_provider_payload: string }>(
    'SELECT received_at, raw_provider_payload FROM payment_events WHERE order_id = $1 ORDER BY received_at DESC LIMIT 1',
    [orderId]
  );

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
      checkedInAt: asIsoOrNull(row.checked_in_at),
      checkedInGate: row.checked_in_gate ? String(row.checked_in_gate) : null,
      createdAt: asIso(row.ticket_created_at),
    },
    event: {
      id: String(row.event_id),
      eventCode: String(row.event_code),
      title: String(row.event_title),
      venueName: String(row.venue_name),
      town: String(row.town),
      startsAt: asIso(row.starts_at),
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
      ticketCountInOrder: Number(ticketCountRow?.c || 0),
      paidAt: asIsoOrNull(row.paid_at),
      createdAt: asIso(row.order_created_at),
      lastProviderEventAt: latestPaymentEvent ? asIsoOrNull(latestPaymentEvent.received_at) : null,
    },
  };
}

// ---------------- GATE STAFF SCANNER HELPERS ----------------

export async function pgFindEventByCode(
  eventCode: string
): Promise<Record<string, unknown> | undefined> {
  return pgQueryOne<Record<string, unknown>>(
    'SELECT * FROM events WHERE UPPER(event_code) = $1',
    [eventCode]
  );
}

export async function pgGetGateStats(
  eventId: string
): Promise<{ checkedIn: number; total: number }> {
  const totalRow = await pgQueryOne<{ c: string }>(
    "SELECT COUNT(*)::text AS c FROM tickets WHERE event_id = $1 AND status IN ('valid', 'checked_in')",
    [eventId]
  );
  const checkedRow = await pgQueryOne<{ c: string }>(
    "SELECT COUNT(*)::text AS c FROM tickets WHERE event_id = $1 AND status = 'checked_in'",
    [eventId]
  );
  return {
    checkedIn: Number(checkedRow?.c || 0),
    total: Number(totalRow?.c || 0),
  };
}

export async function pgLogGateReentry(params: {
  assignedEventId: string;
  ticketId: string;
  gateLabel: string;
}): Promise<{ ok: true; checkedInAt: string }> {
  return withPgTransaction(async (tx) => {
    const evRes = await tx.query<{ reentry_allowed: boolean }>(
      'SELECT reentry_allowed FROM events WHERE id = $1',
      [params.assignedEventId]
    );
    const ev = evRes.rows[0];
    if (!ev || !ev.reentry_allowed) {
      throw new StoreError(403, 'Re-entry is disabled for this event.');
    }
    const ticketRes = await tx.query<{ id: string }>(
      'SELECT id FROM tickets WHERE id = $1 AND event_id = $2 FOR UPDATE',
      [params.ticketId, params.assignedEventId]
    );
    if (ticketRes.rows.length === 0) {
      throw new StoreError(404, 'Ticket not found for this event.');
    }
    const nowIso = new Date().toISOString();
    await tx.query(
      "INSERT INTO checkin_log (id, ticket_id, event_id, action, gate_label, at) VALUES ($1, $2, $3, 'reentry', $4, $5)",
      [generateId('chk'), params.ticketId, params.assignedEventId, params.gateLabel, nowIso]
    );
    return { ok: true, checkedInAt: nowIso };
  });
}

export async function pgGetGateOfflineBundle(
  assignedEventId: string
): Promise<Array<Record<string, unknown>>> {
  const res = await pgQuery<Record<string, unknown>>(
    `SELECT t.id, t.token_hash, t.holder_name, t.reference_code, t.status, t.checked_in_at,
            tt.name AS ticket_type_name
     FROM tickets t
     JOIN ticket_types tt ON tt.id = t.ticket_type_id
     WHERE t.event_id = $1 AND t.status IN ('valid', 'checked_in')`,
    [assignedEventId]
  );
  return res.rows;
}

// ---------------- ADMIN OPERATIONS ----------------

export async function pgGetAdminOverview(): Promise<Record<string, unknown>> {
  const verifications = await pgQuery<Record<string, unknown>>(
    "SELECT id, full_name, email, mobile_number, business_name, host_status, created_at FROM profiles WHERE host_status = 'pending' ORDER BY created_at DESC"
  );
  const eventsRes = await pgQuery<Record<string, unknown>>(
    `SELECT e.*, p.full_name AS host_name, p.business_name AS host_business_name
     FROM events e
     JOIN profiles p ON p.id = e.host_id
     WHERE e.status IN ('pending_review', 'live', 'cancelled', 'ended')
     ORDER BY CASE WHEN e.status = 'pending_review' THEN 0 ELSE 1 END, e.created_at DESC`
  );
  const paymentsAttention = await pgQuery<Record<string, unknown>>(
    `SELECT o.*, p.full_name AS buyer_name, p.email AS buyer_email,
            e.title AS event_title, e.status AS event_status
     FROM orders o
     JOIN profiles p ON p.id = o.buyer_id
     JOIN events e ON e.id = o.event_id
     WHERE o.status IN ('needs_review', 'pending_manual', 'pending')
        OR (o.status = 'paid' AND e.status = 'cancelled')
     ORDER BY o.created_at DESC`
  );
  const payouts = await pgQuery<Record<string, unknown>>(
    `SELECT pay.*, p.full_name AS host_name, p.mobile_number AS host_mobile, p.business_name,
            e.title AS event_title, e.ends_at
     FROM payouts pay
     JOIN profiles p ON p.id = pay.host_id
     JOIN events e ON e.id = pay.event_id
     ORDER BY CASE WHEN pay.status = 'due' THEN 0 ELSE 1 END, e.ends_at DESC`
  );
  const reports = await pgQuery<Record<string, unknown>>(
    `SELECT r.*, p.full_name AS reporter_name
     FROM reports r
     JOIN profiles p ON p.id = r.reporter_id
     ORDER BY CASE WHEN r.status = 'open' THEN 0 ELSE 1 END, r.created_at DESC`
  );
  const revenueRow = await pgQueryOne<{
    paid_orders: string;
    total_gross: string;
    total_service_fees: string;
  }>(
    `SELECT COUNT(*)::text AS paid_orders,
            COALESCE(SUM(subtotal), 0)::text AS total_gross,
            COALESCE(SUM(service_fee), 0)::text AS total_service_fees
     FROM orders WHERE status = 'paid' AND order_kind = 'ticket'`
  );
  const recentOrders = await pgQuery<Record<string, unknown>>(
    `SELECT o.id, o.order_ref, o.subtotal, o.service_fee, o.total, o.provider, o.status, o.created_at,
            p.full_name AS buyer_name, e.title AS event_title
     FROM orders o
     JOIN profiles p ON p.id = o.buyer_id
     JOIN events e ON e.id = o.event_id
     ORDER BY o.created_at DESC LIMIT 30`
  );
  const users = await pgQuery<Record<string, unknown>>(
    'SELECT id, full_name, email, mobile_number, role, host_status, is_suspended, created_at FROM profiles ORDER BY created_at DESC LIMIT 50'
  );
  const auditLogs = await pgQuery<Record<string, unknown>>(
    `SELECT l.id, l.admin_id, l.action, l.target_type, l.target_id, l.metadata_json, l.ip_address, l.created_at,
            p.email AS admin_email
     FROM admin_audit_log l
     LEFT JOIN profiles p ON p.id = l.admin_id
     ORDER BY l.created_at DESC LIMIT 50`
  );

  return {
    verifications: verifications.rows,
    events: eventsRes.rows.map(sanitizeEventRecord),
    paymentsAttention: paymentsAttention.rows,
    payouts: payouts.rows,
    reports: reports.rows,
    revenueStats: {
      paid_orders: Number(revenueRow?.paid_orders || 0),
      total_gross: Number(revenueRow?.total_gross || 0),
      total_service_fees: Number(revenueRow?.total_service_fees || 0),
    },
    recentOrders: recentOrders.rows,
    users: users.rows,
    auditLogs: auditLogs.rows,
    settings: await pgGetSettingsMap(),
  };
}

export async function pgGetAdminVerificationDoc(
  userId: string
): Promise<{ id_document_data: string; full_name: string; business_name: string } | undefined> {
  return pgQueryOne<{ id_document_data: string; full_name: string; business_name: string }>(
    'SELECT id_document_data, full_name, business_name FROM profiles WHERE id = $1',
    [userId]
  );
}

export async function pgDecideHostVerification(params: {
  adminId: string;
  userId: string;
  decision: 'approved' | 'rejected';
  ipAddress: string;
}): Promise<void> {
  const role = params.decision === 'approved' ? 'host' : 'attendee';
  await withPgTransaction(async (tx) => {
    await tx.query(
      "UPDATE profiles SET host_status = $1, role = CASE WHEN role = 'admin' THEN role ELSE $2 END WHERE id = $3",
      [params.decision, role, params.userId]
    );
    await pgCreateNotification(
      tx,
      params.userId,
      'host_decision',
      params.decision === 'approved'
        ? 'Your host verification is approved! You can now create and publish events.'
        : 'Your host verification needs attention. Please check your ID photo and mobile money number and resubmit.',
      '/profile',
      `Host Verification ${params.decision === 'approved' ? 'Approved' : 'Update'}`
    );
    await pgRecordAdminAudit(tx, {
      adminId: params.adminId,
      action: `verification_${params.decision}`,
      targetType: 'profile',
      targetId: params.userId,
      ipAddress: params.ipAddress,
    });
  });
}

export async function pgDecideAdminEvent(params: {
  adminId: string;
  eventId: string;
  decision: 'live' | 'rejected';
  reason: string;
  ipAddress: string;
}): Promise<void> {
  await withPgTransaction(async (tx) => {
    const evRes = await tx.query<{ id: string; host_id: string; title: string }>(
      'SELECT id, host_id, title FROM events WHERE id = $1 FOR UPDATE',
      [params.eventId]
    );
    const ev = evRes.rows[0];
    if (!ev) throw new StoreError(404, 'Event not found.');

    await tx.query('UPDATE events SET status = $1, rejection_reason = $2 WHERE id = $3', [
      params.decision,
      params.decision === 'rejected'
        ? params.reason || 'Please review event details and resubmit.'
        : '',
      ev.id,
    ]);
    await pgCreateNotification(
      tx,
      ev.host_id,
      'event_decision',
      params.decision === 'live'
        ? `Your event "${ev.title}" is now LIVE on the VibesRidge feed!`
        : `Your event "${ev.title}" was not approved: ${params.reason || 'Please check details.'}`,
      '/host',
      `Event ${params.decision === 'live' ? 'Approved' : 'Rejected'}: ${ev.title}`
    );
    await pgRecordAdminAudit(tx, {
      adminId: params.adminId,
      action: `event_${params.decision}`,
      targetType: 'event',
      targetId: ev.id,
      metadata: params.decision === 'rejected' ? { reason: params.reason } : {},
      ipAddress: params.ipAddress,
    });
  });
}

export async function pgUpdateAdminEventFlags(params: {
  adminId: string;
  eventId: string;
  manualPaymentEnabled?: boolean;
  listingFeeWaived?: boolean;
  ipAddress: string;
}): Promise<void> {
  await withPgTransaction(async (tx) => {
    if (typeof params.manualPaymentEnabled === 'boolean') {
      await tx.query('UPDATE events SET manual_payment_enabled = $1 WHERE id = $2', [
        params.manualPaymentEnabled,
        params.eventId,
      ]);
    }
    if (typeof params.listingFeeWaived === 'boolean') {
      await tx.query('UPDATE events SET listing_fee_waived = $1 WHERE id = $2', [
        params.listingFeeWaived,
        params.eventId,
      ]);
    }
    await pgRecordAdminAudit(tx, {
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
  });
}

export async function pgRefundOrderByAdmin(params: {
  adminId: string;
  orderId: string;
  buyerId: string;
  orderRef: string;
  refundRes: { refundReference: string; status: string };
  ipAddress: string;
}): Promise<void> {
  await withPgTransaction(async (tx) => {
    await tx.query("UPDATE orders SET status = 'refunded' WHERE id = $1", [params.orderId]);
    await tx.query("UPDATE tickets SET status = 'refunded' WHERE order_id = $1", [params.orderId]);
    await tx.query(
      'INSERT INTO payment_events (id, order_id, raw_provider_payload, received_at) VALUES ($1, $2, $3, $4)',
      [generateId('pevt'), params.orderId, JSON.stringify(params.refundRes), new Date().toISOString()]
    );
    await pgCreateNotification(
      tx,
      params.buyerId,
      'refund',
      `Your order ${params.orderRef} has been refunded (${params.refundRes.refundReference}).`,
      '/payments',
      `Refund processed: ${params.orderRef}`
    );
    await pgRecordAdminAudit(tx, {
      adminId: params.adminId,
      action: 'payment_refunded',
      targetType: 'order',
      targetId: params.orderId,
      metadata: { refundReference: params.refundRes.refundReference },
      ipAddress: params.ipAddress,
    });
  });
}

export async function pgGetPayoutWithHostMobile(
  payoutId: string
): Promise<Record<string, unknown> | undefined> {
  return pgQueryOne<Record<string, unknown>>(
    'SELECT p.*, u.mobile_number FROM payouts p JOIN profiles u ON u.id = p.host_id WHERE p.id = $1',
    [payoutId]
  );
}

export async function pgMarkPayoutPaid(params: {
  adminId: string;
  payoutId: string;
  hostId: string;
  hostMobile: string;
  netCents: number;
  paidRef: string;
  ipAddress: string;
}): Promise<void> {
  const nowIso = new Date().toISOString();
  await withPgTransaction(async (tx) => {
    await tx.query(
      "UPDATE payouts SET status = 'paid', paid_reference = $1, paid_at = $2, paid_by = $3 WHERE id = $4",
      [params.paidRef, nowIso, params.adminId, params.payoutId]
    );
    await pgCreateNotification(
      tx,
      params.hostId,
      'payout_paid',
      `Payout of M${(params.netCents / 100).toFixed(2)} sent to ${params.hostMobile}. Ref: ${params.paidRef}.`,
      '/host',
      'VibesRidge Host Payout Sent'
    );
    await pgRecordAdminAudit(tx, {
      adminId: params.adminId,
      action: 'payout_marked_paid',
      targetType: 'payout',
      targetId: params.payoutId,
      metadata: { paidRef: params.paidRef },
      ipAddress: params.ipAddress,
    });
  });
}

export async function pgAdminHideComment(params: {
  adminId: string;
  commentId: string;
  ipAddress: string;
}): Promise<void> {
  await withPgTransaction(async (tx) => {
    await tx.query("UPDATE comments SET status = 'hidden' WHERE id = $1", [params.commentId]);
    await tx.query(
      "UPDATE reports SET status = 'resolved' WHERE target_type = 'comment' AND target_id = $1",
      [params.commentId]
    );
    await pgRecordAdminAudit(tx, {
      adminId: params.adminId,
      action: 'comment_hidden',
      targetType: 'comment',
      targetId: params.commentId,
      ipAddress: params.ipAddress,
    });
  });
}

export async function pgAdminResolveReport(params: {
  adminId: string;
  reportId: string;
  ipAddress: string;
}): Promise<void> {
  await withPgTransaction(async (tx) => {
    await tx.query("UPDATE reports SET status = 'resolved' WHERE id = $1", [params.reportId]);
    await pgRecordAdminAudit(tx, {
      adminId: params.adminId,
      action: 'report_resolved',
      targetType: 'report',
      targetId: params.reportId,
      ipAddress: params.ipAddress,
    });
  });
}

export async function pgAdminSuspendUser(params: {
  adminId: string;
  targetId: string;
  suspend: boolean;
  ipAddress: string;
}): Promise<void> {
  await withPgTransaction(async (tx) => {
    await tx.query('UPDATE profiles SET is_suspended = $1 WHERE id = $2', [
      params.suspend,
      params.targetId,
    ]);
    if (params.suspend) {
      await tx.query('DELETE FROM sessions WHERE user_id = $1', [params.targetId]);
    }
    await pgRecordAdminAudit(tx, {
      adminId: params.adminId,
      action: params.suspend ? 'user_suspended' : 'user_unsuspended',
      targetType: 'profile',
      targetId: params.targetId,
      ipAddress: params.ipAddress,
    });
  });
}

export async function pgAdminUpdateSettings(params: {
  adminId: string;
  updates: Record<string, number>;
  ipAddress: string;
}): Promise<Record<string, number>> {
  return withPgTransaction(async (tx) => {
    for (const [k, v] of Object.entries(params.updates)) {
      await tx.query(
        `INSERT INTO app_settings (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [k, String(v)]
      );
    }
    await pgRecordAdminAudit(tx, {
      adminId: params.adminId,
      action: 'settings_updated',
      targetType: 'app_settings',
      metadata: params.updates,
      ipAddress: params.ipAddress,
    });
    return pgGetSettingsMap(tx);
  });
}

export async function pgGetStuckPaidOrders(
  cutoffIso: string
): Promise<Array<{ id: string; provider: string; provider_reference: string }>> {
  const res = await pgQuery<{ id: string; provider: string; provider_reference: string }>(
    `SELECT id, provider, provider_reference
     FROM orders
     WHERE status IN ('pending', 'needs_review') AND created_at > $1 AND provider <> 'manual'`,
    [cutoffIso]
  );
  return res.rows;
}

