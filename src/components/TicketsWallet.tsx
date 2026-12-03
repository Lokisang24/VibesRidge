import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { WifiOff, Ticket as TicketIcon } from 'lucide-react';
import { apiFetch, loadOfflineTickets, saveOfflineTickets } from '../lib/api';
import { formatEventDate, formatEventTime, t } from '../i18n/en';
import type { TicketItem, UserProfile } from '../types';
import { useOnlineStatus } from '../hooks/useOnlineStatus';

interface TicketsWalletProps {
  user: UserProfile | null;
  onRequireAuth: () => void;
}

const TicketCard: React.FC<{ ticket: TicketItem }> = ({ ticket }) => {
  const [qrDataUrl, setQrDataUrl] = useState<string>('');

  useEffect(() => {
    const qrPayload = `${window.location.origin}/t/${ticket.qr_token}`;
    QRCode.toDataURL(qrPayload, {
      width: 240,
      margin: 2,
      color: { dark: '#000000', light: '#FFFFFF' },
    })
      .then(setQrDataUrl)
      .catch(() => {});
  }, [ticket.qr_token]);

  const statusLabel =
    ticket.status === 'valid'
      ? 'Valid Entry'
      : ticket.status === 'checked_in'
        ? 'Checked In'
        : ticket.status === 'refunded'
          ? 'Refunded'
          : 'Void';

  const statusColor =
    ticket.status === 'valid'
      ? 'text-[var(--vr-success-fg)]'
      : ticket.status === 'checked_in'
        ? 'text-[var(--vr-text-secondary)]'
        : 'text-[var(--vr-error-fg)]';

  return (
    <div className="vr-color-transition overflow-hidden rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)]">
      {/* Top Event Header with Poster Thumbnail */}
      <div className="flex items-center gap-4 p-4">
        <img
          src={ticket.poster_url}
          alt={ticket.event_title}
          referrerPolicy="no-referrer"
          className="h-20 w-16 rounded-lg object-cover shrink-0 bg-[var(--vr-surface-secondary)] border border-[var(--vr-border)]"
        />
        <div className="min-w-0 flex-1 space-y-1">
          <p className={`text-xs font-semibold ${statusColor}`}>{statusLabel}</p>
          <h3 className="text-base font-semibold text-[var(--vr-text-primary)] truncate">
            {ticket.event_title}
          </h3>
          <p className="text-xs text-[var(--vr-text-secondary)]">
            {formatEventDate(ticket.starts_at)} · {formatEventTime(ticket.starts_at)} · {ticket.venue_name}
          </p>
          <p className="text-xs font-medium text-[var(--vr-text-secondary)]">
            {ticket.ticket_type_name} · Holder: <strong className="text-[var(--vr-text-primary)]">{ticket.holder_name}</strong>
          </p>
        </div>
      </div>

      {/* Notched Tear Divider */}
      <div className="ticket-notch-divider border-t border-dashed border-[var(--vr-border)] my-1" />

      {/* Bottom QR & Reference Code */}
      <div className="vr-color-transition flex flex-col sm:flex-row items-center justify-between gap-4 p-4 sm:p-5 bg-[var(--vr-surface-secondary)]">
        <div className="space-y-1 text-center sm:text-left min-w-0">
          <p className="text-xs text-[var(--vr-text-muted)]">Reference Code</p>
          <p className="font-mono-tabular text-xl font-bold tracking-wider text-[var(--vr-text-primary)] break-all">
            {ticket.reference_code}
          </p>
          {ticket.checked_in_at && (
            <p className="text-xs text-[var(--vr-text-secondary)]">
              Checked in at {formatEventTime(ticket.checked_in_at)} ({ticket.checked_in_gate || 'Gate'})
            </p>
          )}
        </div>

        <div
          data-vr-static-colors="true"
          className="rounded-lg bg-white p-2.5 border border-[#D4D4D8] shrink-0"
        >
          {qrDataUrl ? (
            <img src={qrDataUrl} alt={`QR for ${ticket.reference_code}`} className="h-32 w-32 sm:h-36 sm:w-36" />
          ) : (
            <div className="h-32 w-32 sm:h-36 sm:w-36 bg-[#F4F4F5] animate-pulse rounded" />
          )}
        </div>
      </div>
    </div>
  );
};

export const TicketsWallet: React.FC<TicketsWalletProps> = ({ user, onRequireAuth }) => {
  const isOnline = useOnlineStatus();
  const [tickets, setTickets] = useState<TicketItem[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!user) {
      setTickets([]);
      return;
    }

    const cached = loadOfflineTickets<TicketItem>(user.id);
    if (cached.length > 0) {
      setTickets(cached);
    }

    if (isOnline) {
      setLoading(cached.length === 0);
      apiFetch<{ tickets: TicketItem[] }>('/api/tickets/mine')
        .then((res) => {
          setTickets(res.tickets);
          saveOfflineTickets(user.id, res.tickets);
        })
        .catch(() => {})
        .finally(() => setLoading(false));
    }
  }, [user?.id, isOnline]);

  if (!user) {
    return (
      <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-6 sm:p-8 text-center space-y-4">
        <TicketIcon className="mx-auto h-10 w-10 text-[var(--vr-accessible-accent-text)]" />
        <h2 className="text-xl font-semibold text-[var(--vr-text-primary)]">{t.tickets.title}</h2>
        <p className="text-sm text-[var(--vr-text-secondary)] max-w-md mx-auto">
          Sign in to view your QR tickets and save them offline for gate entry.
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

  // Group tickets by event
  const grouped = tickets.reduce<Record<string, { title: string; items: TicketItem[] }>>((acc, tk) => {
    if (!acc[tk.event_id]) {
      acc[tk.event_id] = { title: tk.event_title, items: [] };
    }
    acc[tk.event_id].items.push(tk);
    return acc;
  }, {});

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-[var(--vr-text-primary)]">{t.tickets.title}</h1>
          <p className="text-xs text-[var(--vr-text-secondary)] mt-0.5">{t.tickets.offlineReady}</p>
        </div>
        {!isOnline && (
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--vr-warning-fg)]">
            <WifiOff className="h-4 w-4" />
            Showing offline cache
          </span>
        )}
      </div>

      {loading ? (
        <div className="space-y-4">
          {[1, 2].map((n) => (
            <div key={n} className="h-56 rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] animate-pulse" />
          ))}
        </div>
      ) : tickets.length === 0 ? (
        <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-8 text-center">
          <p className="text-sm text-[var(--vr-text-secondary)]">{t.tickets.empty}</p>
        </div>
      ) : (
        <div className="space-y-8">
          {Object.entries(grouped).map(([evId, group]) => (
            <div key={evId} className="space-y-3">
              <h2 className="text-sm font-semibold text-[var(--vr-text-secondary)]">
                {group.title} ({group.items.length})
              </h2>
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                {group.items.map((tk) => (
                  <TicketCard key={tk.id} ticket={tk} />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
