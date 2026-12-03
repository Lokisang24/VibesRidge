import {
  getDatabaseDriver,
  isMockSimulationEnabled,
  isPaidPaymentsEnabled,
  isProduction,
} from './config.ts';
import {
  createNotification,
  db,
  getSettingsMap,
  withTransaction,
} from './db.ts';
import {
  generateId,
  generateQrToken,
  generateReferenceCode,
  sha256,
} from './crypto.ts';
import {
  pgFinalizeOrderFromProvider,
  pgGetOrderByProviderRef,
  pgGetStuckPaidOrders,
  pgLogPaymentEvent,
  pgRunReconciliationTick,
} from './pg-store.ts';
export { calculateTicketServiceFee } from './pricing.ts';

export type MobileMoneyProvider = 'mpesa' | 'ecocash' | 'manual';

export interface CreateChargeInput {
  orderId: string;
  orderRef: string;
  amountCents: number;
  currency: 'LSL';
  mobileNumber: string;
  provider: 'mpesa' | 'ecocash';
  description: string;
}

export interface CreateChargeResult {
  providerReference: string;
  status: 'pending' | 'paid' | 'failed';
  rawPayload: Record<string, unknown>;
}

export interface ProviderStatusResult {
  status: 'pending' | 'paid' | 'failed' | 'needs_review';
  amountCents?: number;
  currency?: string;
  rawPayload: Record<string, unknown>;
}

export interface ParsedCallback {
  providerReference: string;
  status: 'paid' | 'failed' | 'needs_review';
  amountCents: number;
  currency: string;
  rawPayload: Record<string, unknown>;
}

export interface PaymentProviderAdapter {
  readonly name: string;
  createCharge(input: CreateChargeInput): Promise<CreateChargeResult>;
  getStatus(providerReference: string): Promise<ProviderStatusResult>;
  handleCallback(payload: Record<string, unknown>): ParsedCallback;
  createPayout(input: { hostMobile: string; amountCents: number; reference: string }): Promise<{ payoutReference: string; status: 'paid' | 'failed' }>;
  refund(input: { providerReference: string; amountCents: number; reason: string }): Promise<{ refundReference: string; status: 'refunded' | 'failed' }>;
}

interface MockChargeRecord {
  providerReference: string;
  amountCents: number;
  currency: string;
  status: 'pending' | 'paid' | 'failed' | 'needs_review';
  createdAt: number;
}

const mockLedger = new Map<string, MockChargeRecord>();

export class MockProvider implements PaymentProviderAdapter {
  readonly name = 'mock';

  async createCharge(input: CreateChargeInput): Promise<CreateChargeResult> {
    if (isProduction() || !isPaidPaymentsEnabled()) {
      throw new Error('Paid payment providers are disabled.');
    }
    const prefix = input.provider === 'mpesa' ? 'MPESA' : 'ECOCASH';
    const providerReference = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;

    // Deterministic sandbox test phone suffixes (or manual trigger from waiting screen)
    // Ending in 9999 -> immediate fail; ending in 8888 -> needs_review; otherwise pending until user confirms/polls
    let initialStatus: 'pending' | 'paid' | 'failed' = 'pending';
    if (input.mobileNumber.endsWith('9999')) {
      initialStatus = 'failed';
    }

    mockLedger.set(providerReference, {
      providerReference,
      amountCents: input.amountCents,
      currency: input.currency,
      status: initialStatus,
      createdAt: Date.now(),
    });

    return {
      providerReference,
      status: initialStatus,
      rawPayload: {
        adapter: 'MockProvider',
        provider: input.provider,
        providerReference,
        orderRef: input.orderRef,
        amountCents: input.amountCents,
        currency: input.currency,
        mobileNumber: input.mobileNumber,
        description: input.description,
        status: initialStatus,
      },
    };
  }

  async getStatus(providerReference: string): Promise<ProviderStatusResult> {
    const rec = mockLedger.get(providerReference);
    if (!rec) {
      // Check DB order in case server restarted
      const order =
        getDatabaseDriver() === 'postgres'
          ? await pgGetOrderByProviderRef(providerReference)
          : (db
              .prepare('SELECT total, status, created_at FROM orders WHERE provider_reference = ?')
              .get(providerReference) as { total: number; status: string; created_at: string } | undefined);
      if (!order) {
        return {
          status: 'needs_review',
          rawPayload: { adapter: 'MockProvider', providerReference, reason: 'reference_not_found' },
        };
      }
      const mapped =
        order.status === 'paid'
          ? 'paid'
          : order.status === 'failed'
            ? 'failed'
            : order.status === 'needs_review'
              ? 'needs_review'
              : 'pending';
      return {
        status: mapped,
        amountCents: order.total,
        currency: 'LSL',
        rawPayload: { adapter: 'MockProvider', providerReference, status: mapped, source: 'db_recovery' },
      };
    }

    // If pending for > 180s in sandbox, mark needs_review
    if (rec.status === 'pending' && Date.now() - rec.createdAt > 180_000) {
      rec.status = 'needs_review';
    }

    return {
      status: rec.status,
      amountCents: rec.amountCents,
      currency: rec.currency,
      rawPayload: {
        adapter: 'MockProvider',
        providerReference,
        status: rec.status,
        amountCents: rec.amountCents,
        currency: rec.currency,
      },
    };
  }

  handleCallback(payload: Record<string, unknown>): ParsedCallback {
    const providerReference = String(payload.providerReference ?? payload.provider_reference ?? '');
    const statusRaw = String(payload.status ?? 'needs_review');
    const status: 'paid' | 'failed' | 'needs_review' =
      statusRaw === 'paid' ? 'paid' : statusRaw === 'failed' ? 'failed' : 'needs_review';
    const amountCents = Number(payload.amountCents ?? 0);
    const currency = String(payload.currency ?? 'LSL');

    const existing = mockLedger.get(providerReference);
    if (existing) {
      existing.status = status;
    }

    return {
      providerReference,
      status,
      amountCents,
      currency,
      rawPayload: payload,
    };
  }

  async createPayout(input: { hostMobile: string; amountCents: number; reference: string }) {
    if (isProduction() || !isPaidPaymentsEnabled()) {
      throw new Error('Automated payouts are disabled until a verified payment provider is configured.');
    }
    return {
      payoutReference: `PAYOUT-${Date.now()}-${input.reference}`,
      status: 'paid' as const,
    };
  }

  async refund(input: { providerReference: string; amountCents: number; reason: string }) {
    if (isProduction() || !isPaidPaymentsEnabled()) {
      throw new Error('Automated refunds are disabled until a verified payment provider is configured.');
    }
    return {
      refundReference: `REF-${Date.now()}-${input.providerReference.slice(-6)}`,
      status: 'refunded' as const,
    };
  }
}

export const paymentAdapter: PaymentProviderAdapter = new MockProvider();

export function setMockChargeOutcome(
  providerReference: string,
  outcome: 'paid' | 'failed' | 'needs_review',
  amountCents: number
) {
  if (!isMockSimulationEnabled()) {
    throw new Error('Mock payment simulation is disabled.');
  }
  mockLedger.set(providerReference, {
    providerReference,
    amountCents,
    currency: 'LSL',
    status: outcome,
    createdAt: Date.now(),
  });
}

export function logPaymentEvent(orderId: string, payload: unknown) {
  db.prepare(
    'INSERT INTO payment_events (id, order_id, raw_provider_payload, received_at) VALUES (?, ?, ?, ?)'
  ).run(generateId('pevt'), orderId, JSON.stringify(payload), new Date().toISOString());
}

export async function logPaymentEventAsync(orderId: string, payload: unknown): Promise<void> {
  if (getDatabaseDriver() === 'postgres') {
    await pgLogPaymentEvent(orderId, payload);
    return;
  }
  logPaymentEvent(orderId, payload);
}

/**
 * Idempotent server-side confirmation & atomic ticket issuance.
 * Checks amount, currency, and reference before creating tickets inside ONE transaction.
 */
export function finalizeOrderFromProviderResult(params: {
  providerReference: string;
  status: 'paid' | 'failed' | 'needs_review';
  amountCents?: number;
  currency?: string;
  rawPayload: unknown;
}): { orderId: string; status: string; alreadyProcessed: boolean } {
  const orderRow = db
    .prepare('SELECT * FROM orders WHERE provider_reference = ?')
    .get(params.providerReference) as Record<string, unknown> | undefined;

  if (!orderRow) {
    throw new Error('Order not found for provider reference');
  }

  const orderId = String(orderRow.id);
  logPaymentEvent(orderId, params.rawPayload);

  // Idempotency guard: if already paid or refunded, never create duplicate tickets!
  if (orderRow.status === 'paid' || orderRow.status === 'refunded') {
    return { orderId, status: String(orderRow.status), alreadyProcessed: true };
  }

  if (params.status === 'paid') {
    // Verify amount and currency match the server-calculated order
    if (
      typeof params.amountCents === 'number' &&
      params.amountCents !== Number(orderRow.total)
    ) {
      db.prepare("UPDATE orders SET status = 'needs_review' WHERE id = ?").run(orderId);
      return { orderId, status: 'needs_review', alreadyProcessed: false };
    }
    if (params.currency && params.currency !== 'LSL') {
      db.prepare("UPDATE orders SET status = 'needs_review' WHERE id = ?").run(orderId);
      return { orderId, status: 'needs_review', alreadyProcessed: false };
    }

    const result = withTransaction(() => {
      const freshOrder = db
        .prepare('SELECT * FROM orders WHERE id = ?')
        .get(orderId) as Record<string, unknown>;
      if (freshOrder.status === 'paid') {
        return { orderId, status: 'paid', alreadyProcessed: true };
      }

      const nowIso = new Date().toISOString();
      db.prepare("UPDATE orders SET status = 'paid', paid_at = ? WHERE id = ?").run(nowIso, orderId);

      const orderKind = String(freshOrder.order_kind);
      const eventId = String(freshOrder.event_id);
      const buyerId = String(freshOrder.buyer_id);

      if (orderKind === 'ticket') {
        const items = JSON.parse(String(freshOrder.items_json)) as Array<{
          ticketTypeId: string;
          name: string;
          priceLsl: number;
          quantity: number;
          holderNames: string[];
        }>;

        const insertTicket = db.prepare(`
          INSERT INTO tickets (id, order_id, event_id, ticket_type_id, holder_name, reference_code, token_hash, qr_token, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'valid', ?)
        `);

        for (const item of items) {
          for (let i = 0; i < item.quantity; i++) {
            const holderName = (item.holderNames?.[i] || 'Guest').trim();
            const qrToken = generateQrToken();
            const tokenHash = sha256(qrToken);
            let refCode = generateReferenceCode();
            // Ensure reference code uniqueness
            while (db.prepare('SELECT 1 FROM tickets WHERE reference_code = ?').get(refCode)) {
              refCode = generateReferenceCode();
            }
            insertTicket.run(
              generateId('tkt'),
              orderId,
              eventId,
              item.ticketTypeId,
              holderName,
              refCode,
              tokenHash,
              qrToken,
              nowIso
            );
          }
        }

        // Convert reservation (remove hold since tickets are now issued)
        db.prepare('DELETE FROM reservations WHERE order_id = ?').run(orderId);

        const ev = db.prepare('SELECT title FROM events WHERE id = ?').get(eventId) as { title: string } | undefined;
        createNotification(
          buyerId,
          'ticket_issued',
          `Payment confirmed (${String(freshOrder.order_ref)}). Your tickets for ${ev?.title ?? 'the event'} are in My Tickets.`,
          '/tickets',
          `Tickets confirmed for ${ev?.title ?? 'VibesRidge'}`
        );
      } else if (orderKind === 'listing_fee') {
        db.prepare('UPDATE events SET listing_fee_paid = 1, status = ? WHERE id = ?').run('pending_review', eventId);
        createNotification(
          buyerId,
          'payment_confirmed',
          'Listing fee paid. Your free event has been submitted for admin review.',
          '/host',
          'Listing fee received'
        );
      } else if (orderKind === 'boost_fee') {
        const until = new Date(Date.now() + 7 * 86400 * 1000).toISOString();
        db.prepare('UPDATE events SET is_boosted_until = ? WHERE id = ?').run(until, eventId);
        createNotification(
          buyerId,
          'payment_confirmed',
          'Your 7-day feed boost is now active!',
          '/host',
          'Event boost activated'
        );
      }

      return { orderId, status: 'paid', alreadyProcessed: false };
    });

    return result;
  }

  if (params.status === 'failed') {
    withTransaction(() => {
      db.prepare("UPDATE orders SET status = 'failed' WHERE id = ? AND status IN ('pending', 'needs_review')").run(orderId);
      db.prepare('DELETE FROM reservations WHERE order_id = ?').run(orderId);
    });
    return { orderId, status: 'failed', alreadyProcessed: false };
  }

  // Unknown -> needs_review
  db.prepare("UPDATE orders SET status = 'needs_review' WHERE id = ? AND status = 'pending'").run(orderId);
  return { orderId, status: 'needs_review', alreadyProcessed: false };
}

/**
 * Reconciles stale pending / needs_review orders every 5 minutes for up to 24 hours,
 * and cleans up expired reservations (> reservation_minutes).
 */
export function runReconciliationTick() {
  try {
    const nowIso = new Date().toISOString();
    // Release expired reservations for unpaid pending orders
    const expiredRes = db
      .prepare('SELECT DISTINCT order_id FROM reservations WHERE expires_at < ?')
      .all(nowIso) as Array<{ order_id: string }>;

    for (const r of expiredRes) {
      const ord = db.prepare('SELECT id, status FROM orders WHERE id = ?').get(r.order_id) as { id: string; status: string } | undefined;
      if (ord && ord.status === 'pending') {
        withTransaction(() => {
          db.prepare("UPDATE orders SET status = 'failed' WHERE id = ? AND status = 'pending'").run(ord.id);
          db.prepare('DELETE FROM reservations WHERE order_id = ?').run(ord.id);
        });
      } else {
        db.prepare('DELETE FROM reservations WHERE order_id = ?').run(r.order_id);
      }
    }

    // Re-check orders in pending / needs_review created within the last 24h when a live provider is enabled
    if (isPaidPaymentsEnabled()) {
      const cutoff = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
      const stuckOrders = db
        .prepare("SELECT * FROM orders WHERE status IN ('pending', 'needs_review') AND created_at > ?")
        .all(cutoff) as Array<Record<string, unknown>>;

      for (const ord of stuckOrders) {
        if (ord.provider === 'manual') continue;
        void paymentAdapter.getStatus(String(ord.provider_reference)).then((st) => {
          if (st.status === 'paid' || st.status === 'failed') {
            finalizeOrderFromProviderResult({
              providerReference: String(ord.provider_reference),
              status: st.status,
              amountCents: st.amountCents,
              currency: st.currency,
              rawPayload: st.rawPayload,
            });
          }
        });
      }
    }

    // Auto-create due payouts 48h after event ends
    const settings = getSettingsMap();
    const holdHours = settings.payout_hold_hours ?? 48;
    const payoutCutoff = new Date(Date.now() - holdHours * 3600 * 1000).toISOString();
    const endedEvents = db
      .prepare("SELECT * FROM events WHERE status IN ('live', 'ended') AND ends_at < ?")
      .all(payoutCutoff) as Array<Record<string, unknown>>;

    for (const ev of endedEvents) {
      if (ev.status === 'live') {
        db.prepare("UPDATE events SET status = 'ended' WHERE id = ?").run(String(ev.id));
      }
      const existingPayout = db.prepare('SELECT 1 FROM payouts WHERE event_id = ?').get(String(ev.id));
      if (!existingPayout) {
        const totals = db
          .prepare("SELECT COALESCE(SUM(subtotal), 0) as gross, COALESCE(SUM(service_fee), 0) as fees FROM orders WHERE event_id = ? AND order_kind = 'ticket' AND status = 'paid'")
          .get(String(ev.id)) as { gross: number; fees: number };
        if (totals.gross > 0) {
          const listingFee = ev.listing_fee_waived || ev.listing_fee_paid ? 0 : (settings.listing_fee ?? 10000);
          const net = Math.max(0, totals.gross - listingFee);
          db.prepare(
            'INSERT INTO payouts (id, host_id, event_id, gross, service_fees_excluded, listing_fee, net, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
          ).run(generateId('pay'), String(ev.host_id), String(ev.id), totals.gross, totals.fees, listingFee, net, 'due');
        }
      }
    }
  } catch (err) {
    console.error('Reconciliation error:', err);
  }
}

export async function finalizeOrderFromProviderResultAsync(params: {
  providerReference: string;
  status: 'paid' | 'failed' | 'needs_review';
  amountCents?: number;
  currency?: string;
  rawPayload: unknown;
}): Promise<{ orderId: string; status: string; alreadyProcessed: boolean }> {
  if (getDatabaseDriver() === 'postgres') {
    return pgFinalizeOrderFromProvider({
      ...params,
      notify: true,
    });
  }
  return finalizeOrderFromProviderResult(params);
}

export async function runReconciliationTickAsync(): Promise<void> {
  if (getDatabaseDriver() !== 'postgres') {
    runReconciliationTick();
    return;
  }

  try {
    await pgRunReconciliationTick();
    if (isPaidPaymentsEnabled()) {
      const cutoff = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
      const stuckOrders = await pgGetStuckPaidOrders(cutoff);
      for (const ord of stuckOrders) {
        try {
          const st = await paymentAdapter.getStatus(String(ord.provider_reference));
          if (st.status === 'paid' || st.status === 'failed') {
            await finalizeOrderFromProviderResultAsync({
              providerReference: String(ord.provider_reference),
              status: st.status,
              amountCents: st.amountCents,
              currency: st.currency,
              rawPayload: st.rawPayload,
            });
          }
        } catch (err) {
          console.error('Order reconciliation poll failed:', err instanceof Error ? err.message : 'unknown');
        }
      }
    }
  } catch (err) {
    console.error('PostgreSQL reconciliation error:', err instanceof Error ? err.message : 'unknown');
  }
}
