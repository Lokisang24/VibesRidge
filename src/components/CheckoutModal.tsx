import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, CheckCircle2, Clock, Minus, Plus, Smartphone, AlertTriangle, XCircle } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { formatLsl, formatMoneyExact, t } from '../i18n/en';
import type { EventItem, OrderItem, TicketItem, UserProfile } from '../types';

interface CheckoutModalProps {
  event: EventItem | null;
  user: UserProfile | null;
  settings: Record<string, number>;
  paidPaymentsEnabled?: boolean;
  mockSimulationEnabled?: boolean;
  onClose: () => void;
  onSuccessGoToTickets: () => void;
  onRequireAuth: () => void;
}

export const CheckoutModal: React.FC<CheckoutModalProps> = ({
  event,
  user,
  settings,
  paidPaymentsEnabled = false,
  mockSimulationEnabled = false,
  onClose,
  onSuccessGoToTickets,
  onRequireAuth,
}) => {
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [holderNames, setHolderNames] = useState<Record<string, string[]>>({});
  const [provider, setProvider] = useState<'mpesa' | 'ecocash' | 'manual'>('mpesa');
  const [mobileNumber, setMobileNumber] = useState('');
  const [manualTxRef, setManualTxRef] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const [waitingOrder, setWaitingOrder] = useState<OrderItem | null>(null);
  const [issuedTickets, setIssuedTickets] = useState<TicketItem[]>([]);
  const [secondsLeft, setSecondsLeft] = useState(180);

  useEffect(() => {
    if (event) {
      const initQty: Record<string, number> = {};
      const initHolders: Record<string, string[]> = {};
      const firstAvail = event.ticket_types.find((tt) => tt.remaining > 0);
      for (const tt of event.ticket_types) {
        if (firstAvail && tt.id === firstAvail.id) {
          initQty[tt.id] = 1;
          initHolders[tt.id] = [user?.full_name || ''];
        } else {
          initQty[tt.id] = 0;
          initHolders[tt.id] = [];
        }
      }
      setQuantities(initQty);
      setHolderNames(initHolders);
      setMobileNumber(user?.mobile_number || '');
      setProvider('mpesa');
      setManualTxRef('');
      setError('');
      setWaitingOrder(null);
      setIssuedTickets([]);
      setSecondsLeft(180);
    }
  }, [event?.id, user?.id]);

  // Countdown + 5-second server polling while waiting for payment
  useEffect(() => {
    if (!waitingOrder || waitingOrder.status !== 'pending') return;

    const timer = setInterval(() => {
      setSecondsLeft((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);

    const poller = setInterval(() => {
      void apiFetch<{ order: OrderItem; tickets: TicketItem[] }>(`/api/orders/${waitingOrder.id}/status`)
        .then((res) => {
          setWaitingOrder(res.order);
          if (res.tickets?.length) setIssuedTickets(res.tickets);
        })
        .catch(() => {});
    }, 5000);

    return () => {
      clearInterval(timer);
      clearInterval(poller);
    };
  }, [waitingOrder?.id, waitingOrder?.status]);

  const totalSelected = useMemo(
    () => Object.values(quantities).reduce((sum, q) => sum + q, 0),
    [quantities]
  );

  const pricing = useMemo(() => {
    if (!event) return { subtotal: 0, serviceFee: 0, total: 0 };
    let subtotal = 0;
    let serviceFee = 0;
    const pct = settings.service_fee_percent ?? 8;
    const minFee = settings.service_fee_min ?? 500;
    for (const tt of event.ticket_types) {
      const q = quantities[tt.id] || 0;
      if (q > 0) {
        subtotal += tt.price_lsl * q;
        if (tt.price_lsl > 0) {
          const perTicketFee = Math.max(Math.round((tt.price_lsl * pct) / 100), minFee);
          serviceFee += perTicketFee * q;
        }
      }
    }
    return { subtotal, serviceFee, total: subtotal + serviceFee };
  }, [event, quantities, settings]);

  if (!event) return null;

  const updateQty = (ttId: string, maxAvail: number, delta: number) => {
    const current = quantities[ttId] || 0;
    const otherTotal = totalSelected - current;
    const next = Math.max(0, Math.min(maxAvail, 10 - otherTotal, current + delta));
    setQuantities((prev) => ({ ...prev, [ttId]: next }));
    setHolderNames((prev) => {
      const existing = prev[ttId] || [];
      if (next > existing.length) {
        return {
          ...prev,
          [ttId]: [...existing, ...Array(next - existing.length).fill(user?.full_name || '')],
        };
      }
      return { ...prev, [ttId]: existing.slice(0, next) };
    });
  };

  const handleCheckout = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) {
      onRequireAuth();
      return;
    }
    if (totalSelected < 1) {
      setError('Select at least 1 ticket.');
      return;
    }
    if (pricing.total > 0 && !paidPaymentsEnabled) {
      setError('Paid ticket checkout is paused until a verified payment provider is configured.');
      return;
    }

    setError('');
    setSubmitting(true);
    try {
      const items = event.ticket_types
        .filter((tt) => (quantities[tt.id] || 0) > 0)
        .map((tt) => ({
          ticketTypeId: tt.id,
          holderNames: (holderNames[tt.id] || []).map((n) => n.trim() || user.full_name),
        }));

      const res = await apiFetch<{ order: OrderItem; tickets: TicketItem[] }>('/api/orders/checkout', {
        method: 'POST',
        body: JSON.stringify({
          eventId: event.id,
          provider,
          mobileNumber: pricing.total === 0 ? user.mobile_number || '26650000000' : mobileNumber,
          manualTxRef,
          items,
        }),
      });
      setWaitingOrder(res.order);
      setIssuedTickets(res.tickets || []);
      setSecondsLeft(180);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Checkout failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const simulateOutcome = async (outcome: 'paid' | 'failed' | 'needs_review') => {
    if (!waitingOrder) return;
    try {
      const res = await apiFetch<{ order: OrderItem; tickets: TicketItem[] }>('/api/payments/mock/simulate', {
        method: 'POST',
        body: JSON.stringify({ orderId: waitingOrder.id, outcome }),
      });
      setWaitingOrder(res.order);
      setIssuedTickets(res.tickets || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Simulation failed.');
    }
  };

  const mm = String(Math.floor(secondsLeft / 60)).padStart(2, '0');
  const ss = String(secondsLeft % 60).padStart(2, '0');

  return (
    <div className="vr-color-transition fixed inset-0 z-50 overflow-y-auto bg-[var(--vr-page-bg)]">
      <div className="vr-color-transition sticky top-0 z-20 flex items-center justify-between gap-2 bg-[var(--vr-nav-bg)]/90 backdrop-blur-md text-[var(--vr-text-primary)] border-b border-[var(--vr-border)] px-3 sm:px-6 py-2">
        <button
          type="button"
          onClick={onClose}
          className="vr-control-transition inline-flex min-h-[40px] items-center gap-2 rounded-lg px-2 text-sm font-semibold text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-secondary)] shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)]"
        >
          <ArrowLeft className="h-4 w-4" />
          <span>{t.checkout.title}</span>
        </button>
        <span className="text-xs font-medium text-[var(--vr-text-secondary)] truncate max-w-[55%]">
          {event.title}
        </span>
      </div>

      <div className="mx-auto max-w-2xl px-3 sm:px-6 py-5 sm:py-6 pb-20">
        {!waitingOrder ? (
          <form onSubmit={handleCheckout} className="space-y-5">
            {/* Ticket Selection */}
            <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-4 sm:p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-base font-semibold text-[var(--vr-text-primary)]">Select Tickets</h2>
                <span className="text-xs font-mono-tabular text-[var(--vr-text-secondary)]">
                  {totalSelected} / 10 max
                </span>
              </div>

              <div className="divide-y divide-[var(--vr-divider)]">
                {event.ticket_types.map((tt) => {
                  const qty = quantities[tt.id] || 0;
                  return (
                    <div key={tt.id} className="py-3.5 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-[var(--vr-text-primary)]">{tt.name}</p>
                          <p className="text-xs text-[var(--vr-text-secondary)] font-mono-tabular">
                            {formatLsl(tt.price_lsl)} · {tt.remaining > 0 ? `${tt.remaining} left` : 'Sold out'}
                          </p>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => updateQty(tt.id, tt.remaining, -1)}
                            disabled={qty <= 0}
                            aria-label={`Decrease ${tt.name}`}
                            className="vr-control-transition min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] text-[var(--vr-text-primary)] hover:border-[var(--vr-focus-ring)] disabled:opacity-40"
                          >
                            <Minus className="h-4 w-4" />
                          </button>
                          <span className="w-7 text-center font-mono-tabular text-sm font-semibold text-[var(--vr-text-primary)]">
                            {qty}
                          </span>
                          <button
                            type="button"
                            onClick={() => updateQty(tt.id, tt.remaining, 1)}
                            disabled={qty >= tt.remaining || totalSelected >= 10}
                            aria-label={`Increase ${tt.name}`}
                            className="vr-control-transition min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] text-[var(--vr-text-primary)] hover:border-[var(--vr-focus-ring)] disabled:opacity-40"
                          >
                            <Plus className="h-4 w-4" />
                          </button>
                        </div>
                      </div>

                      {qty > 0 && (
                        <div className="space-y-2 pl-3 border-l border-[var(--vr-border)]">
                          {Array.from({ length: qty }).map((_, idx) => (
                            <div key={idx}>
                              <label className="block text-[11px] font-medium text-[var(--vr-text-secondary)] mb-1">
                                {t.checkout.holderName} #{idx + 1} ({tt.name})
                              </label>
                              <input
                                type="text"
                                required
                                value={holderNames[tt.id]?.[idx] ?? ''}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setHolderNames((prev) => {
                                    const arr = [...(prev[tt.id] || [])];
                                    arr[idx] = val;
                                    return { ...prev, [tt.id]: arr };
                                  });
                                }}
                                placeholder="Full name shown on ticket & checked at gate"
                                className="vr-control-transition w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3 text-sm text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
                              />
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Mobile Money Payment Details */}
            {pricing.total > 0 && (
              <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-4 sm:p-5 space-y-4">
                <h2 className="text-base font-semibold text-[var(--vr-text-primary)]">
                  {t.checkout.providerLabel}
                </h2>

                <div className={`grid gap-2.5 ${event.manual_payment_enabled ? 'grid-cols-1 sm:grid-cols-3' : 'grid-cols-1 sm:grid-cols-2'}`}>
                  <button
                    type="button"
                    aria-pressed={provider === 'mpesa'}
                    onClick={() => setProvider('mpesa')}
                    className={`vr-control-transition min-h-[44px] rounded-lg border px-3 text-xs font-semibold ${
                      provider === 'mpesa'
                        ? 'border-[var(--vr-accessible-accent-text)] bg-[var(--vr-accent-surface)] text-[var(--vr-accent-surface-text)]'
                        : 'border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] text-[var(--vr-text-primary)] hover:border-[var(--vr-focus-ring)]'
                    }`}
                  >
                    {t.checkout.mpesa}
                  </button>
                  <button
                    type="button"
                    aria-pressed={provider === 'ecocash'}
                    onClick={() => setProvider('ecocash')}
                    className={`vr-control-transition min-h-[44px] rounded-lg border px-3 text-xs font-semibold ${
                      provider === 'ecocash'
                        ? 'border-[var(--vr-accessible-accent-text)] bg-[var(--vr-accent-surface)] text-[var(--vr-accent-surface-text)]'
                        : 'border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] text-[var(--vr-text-primary)] hover:border-[var(--vr-focus-ring)]'
                    }`}
                  >
                    {t.checkout.ecocash}
                  </button>
                  {event.manual_payment_enabled && (
                    <button
                      type="button"
                      aria-pressed={provider === 'manual'}
                      onClick={() => setProvider('manual')}
                      className={`vr-control-transition min-h-[44px] rounded-lg border px-3 text-xs font-semibold ${
                        provider === 'manual'
                          ? 'border-[var(--vr-accessible-accent-text)] bg-[var(--vr-accent-surface)] text-[var(--vr-accent-surface-text)]'
                          : 'border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] text-[var(--vr-text-primary)] hover:border-[var(--vr-focus-ring)]'
                      }`}
                    >
                      {t.checkout.manual}
                    </button>
                  )}
                </div>

                <div>
                  <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">
                    {t.checkout.mobileLabel}
                  </label>
                  <input
                    type="tel"
                    required
                    value={mobileNumber}
                    onChange={(e) => setMobileNumber(e.target.value)}
                    placeholder="e.g. 5812 3456 or 26658123456"
                    className="vr-control-transition w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 text-sm font-mono-tabular text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
                  />
                </div>

                {provider === 'manual' && (
                  <div className="space-y-2 rounded-lg border border-[var(--vr-border)] bg-[var(--vr-surface-secondary)] p-3.5 text-xs text-[var(--vr-text-secondary)]">
                    <p className="font-semibold text-[var(--vr-text-primary)]">Temporary Manual Mobile Money Mode</p>
                    <p>
                      Send <strong className="text-[var(--vr-text-primary)]">{formatMoneyExact(pricing.total)}</strong> to VibesRidge merchant wallet, then enter your SMS transaction reference below. Admin verifies before issuing tickets.
                    </p>
                    <input
                      type="text"
                      required
                      value={manualTxRef}
                      onChange={(e) => setManualTxRef(e.target.value)}
                      placeholder="e.g. MP261129.1422.A9182"
                      className="w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-primary)] px-3 text-sm font-mono-tabular text-[var(--vr-text-primary)]"
                    />
                  </div>
                )}
              </div>
            )}

            {/* Price Breakdown */}
            <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-4 sm:p-5 space-y-3">
              <div className="flex justify-between text-sm text-[var(--vr-text-secondary)]">
                <span>Tickets subtotal ({totalSelected})</span>
                <span className="font-mono-tabular">{formatMoneyExact(pricing.subtotal)}</span>
              </div>
              <div className="flex justify-between text-sm text-[var(--vr-text-secondary)]">
                <span>Service fee</span>
                <span className="font-mono-tabular">{formatMoneyExact(pricing.serviceFee)}</span>
              </div>
              <div className="flex justify-between pt-2 border-t border-[var(--vr-divider)] text-base font-bold text-[var(--vr-text-primary)]">
                <span>Total (LSL)</span>
                <span className="font-mono-tabular">{formatMoneyExact(pricing.total)}</span>
              </div>
              <p className="text-xs text-[var(--vr-text-secondary)]">{t.checkout.serviceFeeNote}</p>
              <p className="text-xs font-medium text-[var(--vr-text-secondary)]">{t.checkout.nonRefundable}</p>
            </div>

            {pricing.total > 0 && !paidPaymentsEnabled && (
              <p className="rounded-lg border border-[var(--vr-warning-border)] bg-[var(--vr-warning-bg)] px-4 py-3 text-xs font-medium text-[var(--vr-warning-fg)]">
                Paid ticket checkout is disabled until a verified M-Pesa / EcoCash provider is configured. Free passes remain available.
              </p>
            )}

            {error && (
              <p className="rounded-lg border border-[var(--vr-error-border)] bg-[var(--vr-error-bg)] px-4 py-3 text-xs font-medium text-[var(--vr-error-fg)]">
                {error}
              </p>
            )}

            <button
              type="submit"
              disabled={submitting || totalSelected === 0 || (pricing.total > 0 && !paidPaymentsEnabled)}
              className="vr-control-transition w-full min-h-[46px] rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] active:bg-[var(--vr-btn-primary-pressed)] disabled:bg-[var(--vr-btn-disabled-bg)] disabled:text-[var(--vr-btn-disabled-fg)]"
            >
              {submitting
                ? 'Reserving tickets (5 min hold)...'
                : pricing.total === 0
                  ? t.checkout.confirmFree
                  : paidPaymentsEnabled
                    ? `${t.checkout.payNow} · ${formatMoneyExact(pricing.total)}`
                    : t.feed.paymentsPaused}
            </button>
          </form>
        ) : (
          /* Waiting / Outcome Screen */
          <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 sm:p-6 space-y-5 text-center">
            {waitingOrder.status === 'pending' && (
              <>
                <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-xl border border-[var(--vr-border)] bg-[var(--vr-surface-secondary)] text-[var(--vr-text-primary)]">
                  <Smartphone className="h-7 w-7" />
                </div>
                <div className="space-y-1.5">
                  <h2 className="text-xl font-semibold text-[var(--vr-text-primary)]">{t.checkout.waitingTitle}</h2>
                  <p className="text-sm text-[var(--vr-text-secondary)]">{t.checkout.waitingDesc}</p>
                </div>

                <div className="inline-flex items-center gap-2 rounded-lg border border-[var(--vr-border)] bg-[var(--vr-surface-secondary)] px-4 py-2 font-mono-tabular text-lg font-semibold text-[var(--vr-text-primary)]">
                  <Clock className="h-4 w-4" />
                  <span>{mm}:{ss}</span>
                </div>

                <p className="text-xs text-[var(--vr-text-secondary)]">
                  Order {waitingOrder.order_ref} · {formatMoneyExact(waitingOrder.total)} · {waitingOrder.mobile_number}
                </p>

                <p className="rounded-lg border border-[var(--vr-border)] bg-[var(--vr-surface-secondary)] p-3 text-xs text-[var(--vr-text-secondary)]">
                  {t.checkout.waitingSafeNote}
                </p>

                {/* Sandbox MockProvider Simulation Controls (local opt-in only) */}
                {mockSimulationEnabled && (
                  <div className="pt-3 border-t border-[var(--vr-divider)] space-y-2.5">
                    <p className="text-xs font-semibold text-[var(--vr-text-secondary)]">
                      Sandbox MockProvider Controls (Test M-Pesa / EcoCash Callback)
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <button
                        type="button"
                        onClick={() => simulateOutcome('paid')}
                        className="min-h-[42px] rounded-lg bg-[var(--vr-success-solid-bg)] px-3 text-xs font-semibold text-[var(--vr-success-solid-fg)] hover:opacity-90"
                      >
                        Approve PIN
                      </button>
                      <button
                        type="button"
                        onClick={() => simulateOutcome('failed')}
                        className="min-h-[42px] rounded-lg bg-[var(--vr-error-solid-bg)] px-3 text-xs font-semibold text-[var(--vr-error-solid-fg)] hover:opacity-90"
                      >
                        Decline / Fail
                      </button>
                      <button
                        type="button"
                        onClick={() => simulateOutcome('needs_review')}
                        className="min-h-[42px] rounded-lg bg-[var(--vr-warning-solid-bg)] px-3 text-xs font-semibold text-[var(--vr-warning-solid-fg)] hover:opacity-90"
                      >
                        Unknown Timeout
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}

            {waitingOrder.status === 'paid' && (
              <>
                <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-xl border border-[var(--vr-success-border)] bg-[var(--vr-success-bg)] text-[var(--vr-success-fg)]">
                  <CheckCircle2 className="h-8 w-8" />
                </div>
                <h2 className="text-xl font-semibold text-[var(--vr-text-primary)]">Payment Confirmed</h2>
                <p className="text-sm text-[var(--vr-text-secondary)]">
                  {issuedTickets.length} ticket(s) issued for {event.title}. Cached for offline gate access.
                </p>
                <div className="space-y-1.5 text-xs font-mono-tabular text-[var(--vr-text-secondary)]">
                  {issuedTickets.map((tk) => (
                    <div key={tk.id}>
                      {tk.reference_code} · {tk.holder_name}
                    </div>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={onSuccessGoToTickets}
                  className="vr-control-transition w-full min-h-[46px] rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)]"
                >
                  Open My Tickets
                </button>
              </>
            )}

            {waitingOrder.status === 'pending_manual' && (
              <>
                <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-xl border border-[var(--vr-warning-border)] bg-[var(--vr-warning-bg)] text-[var(--vr-warning-fg)]">
                  <Clock className="h-7 w-7" />
                </div>
                <h2 className="text-xl font-semibold text-[var(--vr-text-primary)]">Manual Verification Pending</h2>
                <p className="text-sm text-[var(--vr-text-secondary)]">
                  Reference <span className="font-mono-tabular font-semibold text-[var(--vr-text-primary)]">{waitingOrder.manual_tx_ref}</span> is queued for admin confirmation. Your tickets will appear in My Tickets once verified.
                </p>
                <button
                  type="button"
                  onClick={onClose}
                  className="vr-control-transition w-full min-h-[46px] rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)]"
                >
                  Done
                </button>
              </>
            )}

            {waitingOrder.status === 'needs_review' && (
              <>
                <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-xl border border-[var(--vr-warning-border)] bg-[var(--vr-warning-bg)] text-[var(--vr-warning-fg)]">
                  <AlertTriangle className="h-7 w-7" />
                </div>
                <h2 className="text-xl font-semibold text-[var(--vr-text-primary)]">Payment Checking in Progress</h2>
                <p className="text-sm text-[var(--vr-text-secondary)]">{t.checkout.waitingSafeNote}</p>
                <p className="text-xs text-[var(--vr-text-secondary)]">{t.checkout.needsReviewNote}</p>
                <button
                  type="button"
                  onClick={onClose}
                  className="vr-control-transition w-full min-h-[46px] rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)]"
                >
                  Back to Events
                </button>
              </>
            )}

            {waitingOrder.status === 'failed' && (
              <>
                <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-xl border border-[var(--vr-error-border)] bg-[var(--vr-error-bg)] text-[var(--vr-error-fg)]">
                  <XCircle className="h-7 w-7" />
                </div>
                <h2 className="text-xl font-semibold text-[var(--vr-text-primary)]">Payment Not Completed</h2>
                <p className="text-sm text-[var(--vr-text-secondary)]">
                  Your ticket hold has been released. No money was captured by VibesRidge.
                </p>
                <button
                  type="button"
                  onClick={() => setWaitingOrder(null)}
                  className="vr-control-transition w-full min-h-[46px] rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)]"
                >
                  Try Again
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
