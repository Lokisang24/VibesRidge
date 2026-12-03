import React, { useEffect, useState } from 'react';
import { Receipt } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { formatMoneyExact } from '../i18n/en';
import type { OrderItem, UserProfile } from '../types';

interface PaymentsHistoryProps {
  user: UserProfile | null;
  onRequireAuth: () => void;
}

interface HostPayoutRow {
  id: string;
  event_title: string;
  gross: number;
  service_fees_excluded: number;
  listing_fee: number;
  net: number;
  status: 'due' | 'paid';
  paid_reference: string;
  paid_at: string | null;
}

export const PaymentsHistory: React.FC<PaymentsHistoryProps> = ({ user, onRequireAuth }) => {
  const [tab, setTab] = useState<'orders' | 'host'>('orders');
  const [orders, setOrders] = useState<OrderItem[]>([]);
  const [payouts, setPayouts] = useState<HostPayoutRow[]>([]);
  const [selectedReceipt, setSelectedReceipt] = useState<OrderItem | null>(null);
  const [loading, setLoading] = useState(false);

  const isHost = user && (user.host_status === 'approved' || user.role === 'host' || user.role === 'admin');

  useEffect(() => {
    if (!user) return;
    setLoading(true);
    apiFetch<{ orders: OrderItem[] }>('/api/orders/mine')
      .then((res) => setOrders(res.orders))
      .catch(() => {})
      .finally(() => setLoading(false));

    if (isHost) {
      apiFetch<{ payouts: HostPayoutRow[] }>('/api/host/events')
        .then((res) => setPayouts(res.payouts || []))
        .catch(() => {});
    }
  }, [user?.id, isHost]);

  if (!user) {
    return (
      <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-6 sm:p-8 text-center space-y-4">
        <Receipt className="mx-auto h-10 w-10 text-[var(--vr-accessible-accent-text)]" />
        <h2 className="text-xl font-semibold text-[var(--vr-text-primary)]">Payments &amp; Receipts</h2>
        <p className="text-sm text-[var(--vr-text-secondary)] max-w-md mx-auto">
          Sign in to view your M-Pesa and EcoCash order receipts.
        </p>
        <button
          type="button"
          onClick={onRequireAuth}
          className="vr-control-transition w-full sm:w-auto min-h-[42px] px-6 rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)]"
        >
          Sign In
        </button>
      </div>
    );
  }

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold tracking-tight text-[var(--vr-text-primary)]">Payments</h1>

        {isHost && (
          <div className="vr-color-transition flex items-center gap-1 p-0.5 bg-[var(--vr-surface-secondary)] border border-[var(--vr-border)] rounded-lg">
            <button
              type="button"
              onClick={() => setTab('orders')}
              className={`vr-control-transition min-h-[36px] px-3.5 rounded-md text-xs font-semibold whitespace-nowrap ${
                tab === 'orders'
                  ? 'bg-[var(--vr-accent-surface)] text-[var(--vr-accent-surface-text)] border border-[var(--vr-accessible-accent-text)]'
                  : 'border border-transparent text-[var(--vr-text-secondary)] hover:text-[var(--vr-text-primary)]'
              }`}
            >
              My Orders
            </button>
            <button
              type="button"
              onClick={() => setTab('host')}
              className={`vr-control-transition min-h-[36px] px-3.5 rounded-md text-xs font-semibold whitespace-nowrap ${
                tab === 'host'
                  ? 'bg-[var(--vr-accent-surface)] text-[var(--vr-accent-surface-text)] border border-[var(--vr-accessible-accent-text)]'
                  : 'border border-transparent text-[var(--vr-text-secondary)] hover:text-[var(--vr-text-primary)]'
              }`}
            >
              Host Payouts
            </button>
          </div>
        )}
      </div>

      {tab === 'orders' ? (
        loading ? (
          <div className="space-y-3">
            {[1, 2, 3].map((n) => (
              <div key={n} className="h-20 rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] animate-pulse" />
            ))}
          </div>
        ) : orders.length === 0 ? (
          <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-8 text-center text-sm text-[var(--vr-text-secondary)]">
            No orders yet.
          </div>
        ) : (
          <div className="vr-color-transition divide-y divide-[var(--vr-divider)] rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] overflow-hidden">
            {orders.map((ord) => {
              const statusColor =
                ord.status === 'paid'
                  ? 'text-[var(--vr-success-fg)]'
                  : ord.status === 'failed' || ord.status === 'refunded'
                    ? 'text-[var(--vr-error-fg)]'
                    : 'text-[var(--vr-warning-fg)]';

              return (
                <button
                  key={ord.id}
                  type="button"
                  onClick={() => setSelectedReceipt(ord)}
                  className="vr-control-transition w-full text-left p-4 hover:bg-[var(--vr-surface-secondary)] flex items-center justify-between gap-4"
                >
                  <div className="min-w-0 space-y-1">
                    <p className="text-sm font-semibold text-[var(--vr-text-primary)] truncate">
                      {ord.event_title || ord.order_ref}
                    </p>
                    <p className="text-xs text-[var(--vr-text-muted)] font-mono-tabular truncate">
                      {ord.order_ref} · {ord.provider.toUpperCase()} · {new Date(ord.created_at).toLocaleDateString()}
                    </p>
                  </div>
                  <div className="text-right shrink-0">
                    <p className="font-mono-tabular text-sm font-semibold text-[var(--vr-text-primary)]">
                      {formatMoneyExact(ord.total)}
                    </p>
                    <p className={`text-xs font-semibold capitalize ${statusColor}`}>
                      {ord.status.replace('_', ' ')}
                    </p>
                  </div>
                </button>
              );
            })}
          </div>
        )
      ) : (
        <div className="space-y-4">
          {payouts.length === 0 ? (
            <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-8 text-center text-sm text-[var(--vr-text-secondary)]">
              Host payouts appear 48 hours after an event ends.
            </div>
          ) : (
            <div className="vr-color-transition divide-y divide-[var(--vr-divider)] rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)]">
              {payouts.map((p) => (
                <div key={p.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="space-y-1 min-w-0">
                    <p className="text-sm font-semibold text-[var(--vr-text-primary)]">{p.event_title}</p>
                    <p className="text-xs text-[var(--vr-text-muted)] font-mono-tabular">
                      Gross {formatMoneyExact(p.gross)} · Listing fee {formatMoneyExact(p.listing_fee)} · Buyer fees excluded {formatMoneyExact(p.service_fees_excluded)}
                    </p>
                  </div>
                  <div className="text-left sm:text-right shrink-0">
                    <p className="font-mono-tabular text-base font-bold text-[var(--vr-text-primary)]">
                      Net {formatMoneyExact(p.net)}
                    </p>
                    <p className={`text-xs font-semibold ${p.status === 'paid' ? 'text-[var(--vr-success-fg)]' : 'text-[var(--vr-warning-fg)]'}`}>
                      {p.status === 'paid' ? `Paid · ${p.paid_reference}` : 'Due (Admin payout pending)'}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Receipt Detail Modal */}
      {selectedReceipt && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--vr-overlay)] backdrop-blur-xs p-4">
          <div className="vr-color-transition w-full max-w-md rounded-xl bg-[var(--vr-surface-elevated)] border border-[var(--vr-border)] p-5 sm:p-6 space-y-4">
            <h3 className="text-lg font-semibold text-[var(--vr-text-primary)]">Payment Receipt</h3>
            <div className="space-y-2 text-sm text-[var(--vr-text-primary)]">
              <div className="flex justify-between gap-3">
                <span className="text-[var(--vr-text-muted)] shrink-0">Order Ref</span>
                <span className="font-mono-tabular font-semibold text-right break-all">{selectedReceipt.order_ref}</span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-[var(--vr-text-muted)] shrink-0">Provider Ref</span>
                <span className="font-mono-tabular text-xs text-right break-all">{selectedReceipt.provider_reference}</span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-[var(--vr-text-muted)] shrink-0">Event</span>
                <span className="font-medium text-right">{selectedReceipt.event_title}</span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-[var(--vr-text-muted)] shrink-0">Subtotal</span>
                <span className="font-mono-tabular">{formatMoneyExact(selectedReceipt.subtotal)}</span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-[var(--vr-text-muted)] shrink-0">Service Fee</span>
                <span className="font-mono-tabular">{formatMoneyExact(selectedReceipt.service_fee)}</span>
              </div>
              <div className="flex justify-between gap-3 pt-2 border-t border-[var(--vr-divider)] font-bold">
                <span>Total</span>
                <span className="font-mono-tabular">{formatMoneyExact(selectedReceipt.total)}</span>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setSelectedReceipt(null)}
              className="vr-control-transition w-full min-h-[42px] rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)]"
            >
              Close
            </button>
          </div>
        </div>
      )}
    </section>
  );
};
