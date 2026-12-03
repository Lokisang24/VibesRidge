import React, { useEffect, useState } from 'react';
import {
  Download,
  KeyRound,
  Plus,
  QrCode,
  Rocket,
  ShieldAlert,
  Trash2,
  Users,
  XCircle,
} from 'lucide-react';
import { HostQrScanner } from './HostQrScanner';
import { apiFetch, getAuthToken } from '../lib/api';
import { resizePosterToWebP } from '../lib/imageResize';
import {
  EVENT_CATEGORIES,
  LESOTHO_TOWNS,
  formatEventDate,
  formatMoneyExact,
} from '../i18n/en';
import type { EventItem, OrderItem, TicketType, UserProfile } from '../types';

interface HostWorkspaceProps {
  user: UserProfile | null;
  paidPaymentsEnabled?: boolean;
  mockSimulationEnabled?: boolean;
  onRequireAuth: () => void;
  onGoToVerification: () => void;
  onOpenGate: (eventCode: string) => void;
}

interface HostEventRow extends EventItem {
  has_gate_pin: boolean;
  gross_sales: number;
  service_fees: number;
  listing_fee: number;
  estimated_net: number;
  checked_in_count: number;
}

interface AttendeeRow {
  id: string;
  holder_name: string;
  reference_code: string;
  status: string;
  checked_in_at: string | null;
  checked_in_gate: string | null;
  ticket_type_name: string;
}

export const HostWorkspace: React.FC<HostWorkspaceProps> = ({
  user,
  paidPaymentsEnabled = false,
  mockSimulationEnabled = false,
  onRequireAuth,
  onGoToVerification,
  onOpenGate,
}) => {
  const [events, setEvents] = useState<HostEventRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [mode, setMode] = useState<'list' | 'scanner' | 'create'>('list');
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [attendees, setAttendees] = useState<AttendeeRow[]>([]);
  const [gatePinReveal, setGatePinReveal] = useState<{ eventCode: string; pin: string; gatePath: string } | null>(null);
  const [pendingHostOrder, setPendingHostOrder] = useState<{ order: OrderItem; label: string } | null>(null);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');

  // Create Event Form State
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState('Music');
  const [town, setTown] = useState('Maseru');
  const [venueName, setVenueName] = useState('');
  const [mapsUrl, setMapsUrl] = useState('');
  const [startsAt, setStartsAt] = useState('');
  const [endsAt, setEndsAt] = useState('');
  const [reentryAllowed, setReentryAllowed] = useState(true);
  const [refundPolicy, setRefundPolicy] = useState('Tickets are non-refundable unless the host cancels the event.');
  const [posterUrl, setPosterUrl] = useState('/src/assets/images/poster_maluti_festival_1795951231164.jpg');
  const [posterInfo, setPosterInfo] = useState('');
  const [ticketDrafts, setTicketDrafts] = useState<Array<{ name: string; priceLsl: string; quantity: string }>>([
    { name: 'General Admission', priceLsl: '100', quantity: '100' },
  ]);
  const [savingEvent, setSavingEvent] = useState(false);

  const loadHostEvents = async () => {
    if (!user) return;
    setLoading(true);
    try {
      const res = await apiFetch<{ events: HostEventRow[] }>('/api/host/events');
      setEvents(res.events);
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (user && (user.host_status === 'approved' || user.role === 'admin')) {
      void loadHostEvents();
    }
  }, [user?.id, user?.host_status]);

  useEffect(() => {
    if (!selectedEventId) {
      setAttendees([]);
      return;
    }
    apiFetch<{ attendees: AttendeeRow[] }>(`/api/host/events/${selectedEventId}/dashboard`)
      .then((res) => setAttendees(res.attendees))
      .catch(() => {});
  }, [selectedEventId]);

  if (!user) {
    return (
      <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-6 sm:p-8 text-center space-y-4">
        <Users className="mx-auto h-10 w-10 text-[var(--vr-accessible-accent-text)]" />
        <h2 className="text-xl font-semibold text-[var(--vr-text-primary)]">Host Dashboard</h2>
        <p className="text-sm text-[var(--vr-text-secondary)] max-w-md mx-auto">
          Sign in as a verified host to create events, manage gate PINs, and track sales.
        </p>
        <button
          type="button"
          onClick={onRequireAuth}
          className="vr-control-transition w-full sm:w-auto min-h-[42px] px-6 rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] whitespace-nowrap"
        >
          Sign In
        </button>
      </div>
    );
  }

  if (user.host_status !== 'approved' && user.role !== 'admin') {
    return (
      <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-6 sm:p-8 text-center space-y-4">
        <ShieldAlert className="mx-auto h-10 w-10 text-[var(--vr-warning-fg)]" />
        <h2 className="text-xl font-semibold text-[var(--vr-text-primary)]">Host Verification Required</h2>
        <p className="text-sm text-[var(--vr-text-secondary)] max-w-md mx-auto">
          {user.host_status === 'pending'
            ? 'Your National ID verification is pending admin approval. You can publish events once approved.'
            : 'Complete your one-time host verification (full name, mobile money number, and ID photo) in Profile before creating events.'}
        </p>
        <button
          type="button"
          onClick={onGoToVerification}
          className="vr-control-transition w-full sm:w-auto min-h-[42px] px-6 rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] whitespace-nowrap"
        >
          Go to Host Verification
        </button>
      </div>
    );
  }

  const handlePosterUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const webp = await resizePosterToWebP(file, 1080, 400 * 1024);
      setPosterUrl(webp);
      const kb = Math.round((webp.length * 0.75) / 1024);
      setPosterInfo(`Resized to WebP (~${kb} KB, max 1080px wide)`);
    } catch {
      setError('Failed to resize poster image.');
    }
  };

  const handleCreateEvent = async (submitForReview: boolean) => {
    setError('');
    setFeedback('');
    setSavingEvent(true);
    try {
      const payload = {
        title,
        description,
        category,
        town,
        venueName,
        mapsUrl,
        startsAt,
        endsAt,
        reentryAllowed,
        refundPolicy,
        posterUrl,
        submitForReview,
        ticketTypes: ticketDrafts.map((d) => ({
          name: d.name.trim() || 'General Admission',
          priceLsl: Math.max(0, Math.round(Number(d.priceLsl || 0) * 100)),
          quantity: Math.max(1, Math.round(Number(d.quantity || 1))),
        })),
      };
      const res = await apiFetch<{ event: EventItem; requiresUpfrontListingFee: boolean }>('/api/host/events', {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      if (res.requiresUpfrontListingFee) {
        if (!paidPaymentsEnabled) {
          setFeedback('Draft saved. Free-event listing fee payments are currently paused until a verified provider is configured (or an admin waives the fee).');
        } else {
          const subRes = await apiFetch<{ requiresPayment?: boolean; order?: OrderItem }>(
            `/api/host/events/${res.event.id}/submit`,
            {
              method: 'POST',
              body: JSON.stringify({ mobileNumber: user.mobile_number, provider: 'mpesa' }),
            }
          );
          if (subRes.requiresPayment && subRes.order) {
            setPendingHostOrder({ order: subRes.order, label: 'Free-Event M100 Upfront Listing Fee' });
          }
        }
      } else {
        setFeedback(submitForReview ? 'Event submitted for admin review!' : 'Event saved as draft.');
      }

      setMode('list');
      setTitle('');
      setDescription('');
      setVenueName('');
      await loadHostEvents();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create event.');
    } finally {
      setSavingEvent(false);
    }
  };

  const handleSubmitDraft = async (evId: string) => {
    setError('');
    try {
      const res = await apiFetch<{ requiresPayment?: boolean; order?: OrderItem; ok?: boolean }>(
        `/api/host/events/${evId}/submit`,
        {
          method: 'POST',
          body: JSON.stringify({ mobileNumber: user.mobile_number, provider: 'mpesa' }),
        }
      );
      if (res.requiresPayment && res.order) {
        setPendingHostOrder({ order: res.order, label: 'Free-Event M100 Upfront Listing Fee' });
      } else {
        setFeedback('Submitted for admin approval.');
      }
      await loadHostEvents();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to submit.');
    }
  };

  const handleBoostEvent = async (evId: string) => {
    if (!paidPaymentsEnabled) {
      setError('Boost payments are paused until a verified payment provider is configured.');
      return;
    }
    setError('');
    try {
      const res = await apiFetch<{ order: OrderItem }>(`/api/host/events/${evId}/boost`, {
        method: 'POST',
        body: JSON.stringify({ mobileNumber: user.mobile_number || '26658123456', provider: 'mpesa' }),
      });
      setPendingHostOrder({ order: res.order, label: '7-Day Feed Boost (M150.00)' });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to start boost payment.');
    }
  };

  const approvePendingHostOrder = async () => {
    if (!pendingHostOrder) return;
    await apiFetch('/api/payments/mock/simulate', {
      method: 'POST',
      body: JSON.stringify({ orderId: pendingHostOrder.order.id, outcome: 'paid' }),
    });
    setPendingHostOrder(null);
    setFeedback('Payment confirmed!');
    await loadHostEvents();
  };

  const handleCreateGatePin = async (evId: string) => {
    setError('');
    try {
      const res = await apiFetch<{ eventCode: string; gatePath: string; pin: string }>(
        `/api/host/events/${evId}/gate-access`,
        { method: 'POST' }
      );
      setGatePinReveal(res);
      await loadHostEvents();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to generate gate PIN.');
    }
  };

  const handleIncreaseQuantity = async (evId: string, tt: TicketType) => {
    try {
      await apiFetch(`/api/host/events/${evId}/ticket-types/${tt.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ quantityTotal: tt.quantity_total + 10 }),
      });
      setFeedback(`Increased ${tt.name} capacity by +10.`);
      await loadHostEvents();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update quantity.');
    }
  };

  const handleCancelEvent = async (evId: string) => {
    try {
      await apiFetch(`/api/host/events/${evId}/cancel`, { method: 'POST' });
      setFeedback('Event cancelled. All paid orders have been flagged for automatic buyer refund.');
      await loadHostEvents();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to cancel event.');
    }
  };

  const handleDownloadCsv = async (evId: string, eventCode: string) => {
    const token = getAuthToken();
    const res = await fetch(`/api/host/events/${evId}/attendees.csv`, {
      credentials: 'include',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) {
      setError('Unable to export attendees CSV.');
      return;
    }
    const text = await res.text();
    const blob = new Blob([text], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${eventCode}-attendees.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-[var(--vr-text-primary)]">Host Workspace</h1>
          <p className="text-xs text-[var(--vr-text-secondary)]">
            Create events, export attendees, and manage gate scanner PINs.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="vr-color-transition flex items-center gap-1 p-0.5 rounded-lg bg-[var(--vr-surface-secondary)] border border-[var(--vr-border)]">
            <button
              type="button"
              onClick={() => setMode('list')}
              className={`vr-control-transition min-h-[36px] px-3 rounded-md text-xs font-semibold whitespace-nowrap ${
                mode === 'list'
                  ? 'bg-[var(--vr-accent-surface)] text-[var(--vr-accent-surface-text)] border border-[var(--vr-accessible-accent-text)]'
                  : 'border border-transparent text-[var(--vr-text-secondary)] hover:text-[var(--vr-text-primary)]'
              }`}
            >
              My Events
            </button>
            <button
              type="button"
              onClick={() => setMode('scanner')}
              className={`vr-control-transition min-h-[36px] inline-flex items-center gap-1.5 px-3 rounded-md text-xs font-semibold whitespace-nowrap ${
                mode === 'scanner'
                  ? 'bg-[var(--vr-accent-surface)] text-[var(--vr-accent-surface-text)] border border-[var(--vr-accessible-accent-text)]'
                  : 'border border-transparent text-[var(--vr-text-secondary)] hover:text-[var(--vr-text-primary)]'
              }`}
            >
              <QrCode className="h-3.5 w-3.5" />
              <span>QR Scanner</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => setMode(mode === 'create' ? 'list' : 'create')}
            className="vr-control-transition min-h-[38px] inline-flex items-center justify-center gap-2 rounded-lg bg-[var(--vr-btn-primary-bg)] px-4 text-xs font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] whitespace-nowrap"
          >
            <Plus className="h-4 w-4" />
            <span>{mode === 'create' ? 'Back to My Events' : 'Create Event'}</span>
          </button>
        </div>
      </div>

      {feedback && (
        <p className="rounded-lg border border-[var(--vr-success-border)] bg-[var(--vr-success-bg)] px-4 py-3 text-xs font-semibold text-[var(--vr-success-fg)]">
          {feedback}
        </p>
      )}
      {error && (
        <p className="rounded-lg border border-[var(--vr-error-border)] bg-[var(--vr-error-bg)] px-4 py-3 text-xs font-semibold text-[var(--vr-error-fg)]">
          {error}
        </p>
      )}

      {pendingHostOrder && (
        <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 space-y-3">
          <p className="text-sm font-semibold text-[var(--vr-text-primary)]">
            {pendingHostOrder.label} · {formatMoneyExact(pendingHostOrder.order.total)}
          </p>
          <p className="text-xs text-[var(--vr-text-secondary)]">
            Payment prompt sent to {pendingHostOrder.order.mobile_number}.
          </p>
          <div className="flex flex-wrap gap-2">
            {mockSimulationEnabled && (
              <button
                type="button"
                onClick={approvePendingHostOrder}
                className="min-h-[40px] px-4 rounded-lg bg-[var(--vr-success-solid-bg)] text-xs font-semibold text-[var(--vr-success-solid-fg)] hover:opacity-90"
              >
                Simulate PIN Approved
              </button>
            )}
            <button
              type="button"
              onClick={() => setPendingHostOrder(null)}
              className="vr-control-transition min-h-[40px] px-4 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] text-xs font-semibold text-[var(--vr-text-primary)] hover:border-[var(--vr-focus-ring)]"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {gatePinReveal && (
        <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-accessible-accent-text)] p-5 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <h3 className="text-base font-semibold text-[var(--vr-text-primary)]">
              Gate Access Active: {gatePinReveal.eventCode}
            </h3>
            <button
              type="button"
              onClick={() => onOpenGate(gatePinReveal.eventCode)}
              className="vr-control-transition w-full sm:w-auto min-h-[38px] px-4 rounded-lg bg-[var(--vr-btn-primary-bg)] text-xs font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] whitespace-nowrap"
            >
              Open Gate Scanner
            </button>
          </div>
          <p className="text-sm text-[var(--vr-text-secondary)]">
            6-Digit PIN: <strong className="font-mono-tabular text-lg text-[var(--vr-text-primary)]">{gatePinReveal.pin}</strong> · Gate link:{' '}
            <code className="font-mono-tabular text-xs break-all text-[var(--vr-text-primary)]">
              {window.location.origin}
              {gatePinReveal.gatePath}
            </code>
          </p>
          <p className="text-xs text-[var(--vr-text-muted)]">
            Save this PIN now — only its hash is stored. You can rotate it anytime.
          </p>
        </div>
      )}

      {mode === 'scanner' ? (
        <HostQrScanner events={events} onCheckInConfirmed={loadHostEvents} />
      ) : mode === 'create' ? (
        <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 sm:p-6 space-y-5">
          <h2 className="text-lg font-semibold text-[var(--vr-text-primary)]">Create New Event</h2>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="md:col-span-2">
              <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">Event Title</label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Maseru Sundowner Sessions"
                className="vr-control-transition w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 text-sm text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">Category</label>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                className="vr-control-transition w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3 text-sm text-[var(--vr-text-primary)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
              >
                {EVENT_CATEGORIES.filter((c) => c !== 'All').map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">Town / District</label>
              <select
                value={town}
                onChange={(e) => setTown(e.target.value)}
                className="vr-control-transition w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3 text-sm text-[var(--vr-text-primary)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
              >
                {LESOTHO_TOWNS.filter((tw) => tw !== 'All').map((tw) => (
                  <option key={tw} value={tw}>{tw}</option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">Venue Name</label>
              <input
                type="text"
                value={venueName}
                onChange={(e) => setVenueName(e.target.value)}
                placeholder="e.g. Pioneer Rooftop"
                className="vr-control-transition w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 text-sm text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">Google Maps Link (optional)</label>
              <input
                type="url"
                value={mapsUrl}
                onChange={(e) => setMapsUrl(e.target.value)}
                placeholder="https://maps.google.com/?q=..."
                className="vr-control-transition w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 text-sm text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">Starts At</label>
              <input
                type="datetime-local"
                value={startsAt}
                onChange={(e) => setStartsAt(e.target.value)}
                className="vr-control-transition w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 text-sm text-[var(--vr-text-primary)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">Ends At</label>
              <input
                type="datetime-local"
                value={endsAt}
                onChange={(e) => setEndsAt(e.target.value)}
                className="vr-control-transition w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 text-sm text-[var(--vr-text-primary)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
              />
            </div>

            <div className="md:col-span-2">
              <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">Description</label>
              <textarea
                rows={3}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Describe lineup, gate opening times, dress code, or parking..."
                className="vr-control-transition w-full rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] p-3.5 text-sm text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
              />
            </div>

            <div className="md:col-span-2 space-y-2">
              <label className="block text-xs font-medium text-[var(--vr-text-secondary)]">
                Event Poster (auto-resized in browser to WebP, max 1080px, under 400KB)
              </label>
              <div className="flex flex-wrap items-center gap-4">
                <img src={posterUrl} alt="Poster preview" className="h-28 w-20 rounded-lg object-cover border border-[var(--vr-border)]" />
                <div className="space-y-1.5 min-w-0">
                  <input type="file" accept="image/*" onChange={handlePosterUpload} className="text-xs max-w-full text-[var(--vr-text-secondary)]" />
                  {posterInfo && <p className="text-xs text-[var(--vr-success-fg)]">{posterInfo}</p>}
                </div>
              </div>
            </div>
          </div>

          {/* Ticket Types */}
          <div className="space-y-3 pt-2 border-t border-[var(--vr-divider)]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-[var(--vr-text-primary)]">Ticket Types (LSL)</h3>
              <button
                type="button"
                onClick={() => setTicketDrafts((prev) => [...prev, { name: '', priceLsl: '150', quantity: '50' }])}
                className="vr-control-transition min-h-[36px] px-3 rounded-lg bg-[var(--vr-surface-secondary)] border border-[var(--vr-input-border)] text-xs font-semibold text-[var(--vr-text-primary)] hover:border-[var(--vr-focus-ring)] whitespace-nowrap"
              >
                + Add Ticket Type
              </button>
            </div>
            {ticketDrafts.map((td, idx) => (
              <div key={idx} className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                <input
                  type="text"
                  placeholder="Tier name (e.g. Early Bird)"
                  value={td.name}
                  onChange={(e) =>
                    setTicketDrafts((prev) => prev.map((x, i) => (i === idx ? { ...x, name: e.target.value } : x)))
                  }
                  className="sm:col-span-5 min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3 text-sm text-[var(--vr-text-primary)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
                />
                <input
                  type="number"
                  min={0}
                  placeholder="Price (M)"
                  value={td.priceLsl}
                  onChange={(e) =>
                    setTicketDrafts((prev) => prev.map((x, i) => (i === idx ? { ...x, priceLsl: e.target.value } : x)))
                  }
                  className="sm:col-span-3 min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3 text-sm font-mono-tabular text-[var(--vr-text-primary)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
                />
                <input
                  type="number"
                  min={1}
                  placeholder="Qty"
                  value={td.quantity}
                  onChange={(e) =>
                    setTicketDrafts((prev) => prev.map((x, i) => (i === idx ? { ...x, quantity: e.target.value } : x)))
                  }
                  className="sm:col-span-3 min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3 text-sm font-mono-tabular text-[var(--vr-text-primary)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
                />
                {ticketDrafts.length > 1 && (
                  <button
                    type="button"
                    onClick={() => setTicketDrafts((prev) => prev.filter((_, i) => i !== idx))}
                    className="sm:col-span-1 min-h-[42px] flex items-center justify-center rounded-lg text-[var(--vr-error-fg)] hover:bg-[var(--vr-error-bg)]"
                    aria-label="Remove ticket type"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                )}
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-6 pt-2">
            <label className="flex items-center gap-2 text-sm text-[var(--vr-text-primary)] cursor-pointer">
              <input
                type="checkbox"
                checked={reentryAllowed}
                onChange={(e) => setReentryAllowed(e.target.checked)}
                className="h-5 w-5 rounded border-[var(--vr-input-border)] accent-[var(--vr-btn-primary-bg)]"
              />
              <span>Allow re-entry at gate (with host wristband/stamp)</span>
            </label>
          </div>

          <div>
            <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">Refund Policy</label>
            <input
              type="text"
              value={refundPolicy}
              onChange={(e) => setRefundPolicy(e.target.value)}
              className="vr-control-transition w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 text-sm text-[var(--vr-text-primary)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
            />
          </div>

          <div className="flex flex-col sm:flex-row flex-wrap gap-3 pt-2">
            <button
              type="button"
              disabled={savingEvent}
              onClick={() => handleCreateEvent(false)}
              className="vr-control-transition w-full sm:w-auto min-h-[44px] px-5 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-primary)] text-sm font-semibold text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-secondary)]"
            >
              Save as Draft
            </button>
            <button
              type="button"
              disabled={savingEvent}
              onClick={() => handleCreateEvent(true)}
              className="vr-control-transition w-full sm:w-auto min-h-[44px] px-6 rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)]"
            >
              {savingEvent ? 'Saving...' : 'Submit for Admin Review'}
            </button>
          </div>
        </div>
      ) : loading ? (
        <div className="space-y-4">
          {[1, 2].map((n) => (
            <div key={n} className="h-44 rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] animate-pulse" />
          ))}
        </div>
      ) : events.length === 0 ? (
        <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-8 text-center text-sm text-[var(--vr-text-secondary)]">
          You have not created any events yet. Tap Create Event to publish your first Lesotho event.
        </div>
      ) : (
        <div className="space-y-5">
          {events.map((ev) => {
            const totalSold = ev.ticket_types.reduce((s, tt) => s + tt.sold_count, 0);
            const totalCap = ev.ticket_types.reduce((s, tt) => s + tt.quantity_total, 0);
            const isExpanded = selectedEventId === ev.id;

            return (
              <div
                key={ev.id}
                className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 space-y-4"
              >
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                  <div className="flex items-center gap-4 min-w-0">
                    <img
                      src={ev.poster_url}
                      alt={ev.title}
                      className="h-20 w-16 rounded-lg object-cover shrink-0 bg-[var(--vr-surface-secondary)] border border-[var(--vr-border)]"
                    />
                    <div className="space-y-1 min-w-0">
                      <p className="text-xs font-semibold uppercase tracking-wide text-[var(--vr-accessible-accent-text)]">
                        {ev.status.replace('_', ' ')} · Code {ev.event_code}
                      </p>
                      <h3 className="text-lg font-semibold text-[var(--vr-text-primary)] truncate">{ev.title}</h3>
                      <p className="text-xs text-[var(--vr-text-secondary)]">
                        {formatEventDate(ev.starts_at)} · {ev.venue_name}, {ev.town}
                      </p>
                      {ev.status === 'rejected' && ev.rejection_reason && (
                        <p className="text-xs text-[var(--vr-error-fg)] font-medium">
                          Rejection reason: {ev.rejection_reason}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-left md:text-right font-mono-tabular shrink-0">
                    <div>
                      <p className="text-[11px] text-[var(--vr-text-muted)]">Sold</p>
                      <p className="text-sm font-semibold text-[var(--vr-text-primary)]">{totalSold} / {totalCap}</p>
                    </div>
                    <div>
                      <p className="text-[11px] text-[var(--vr-text-muted)]">Check-ins</p>
                      <p className="text-sm font-semibold text-[var(--vr-text-primary)]">{ev.checked_in_count}</p>
                    </div>
                    <div>
                      <p className="text-[11px] text-[var(--vr-text-muted)]">Gross</p>
                      <p className="text-sm font-semibold text-[var(--vr-text-primary)]">{formatMoneyExact(ev.gross_sales)}</p>
                    </div>
                    <div>
                      <p className="text-[11px] text-[var(--vr-text-muted)]">Est. Net</p>
                      <p className="text-sm font-semibold text-[var(--vr-success-fg)]">{formatMoneyExact(ev.estimated_net)}</p>
                    </div>
                  </div>
                </div>

                {/* Ticket Tiers & +10 Quantity Adjustment */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 pt-3 border-t border-[var(--vr-divider)]">
                  {ev.ticket_types.map((tt) => (
                    <div
                      key={tt.id}
                      className="flex items-center justify-between rounded-lg border border-[var(--vr-border)] bg-[var(--vr-surface-secondary)] px-3 py-2 text-xs gap-2"
                    >
                      <div className="min-w-0">
                        <p className="font-semibold text-[var(--vr-text-primary)] truncate">{tt.name}</p>
                        <p className="font-mono-tabular text-[var(--vr-text-muted)]">
                          {formatMoneyExact(tt.price_lsl)} · {tt.sold_count}/{tt.quantity_total} sold
                        </p>
                      </div>
                      {ev.status === 'live' && (
                        <button
                          type="button"
                          onClick={() => handleIncreaseQuantity(ev.id, tt)}
                          className="vr-control-transition min-h-[34px] px-2.5 rounded-md border border-[var(--vr-input-border)] bg-[var(--vr-surface-primary)] font-semibold text-[var(--vr-text-primary)] hover:border-[var(--vr-focus-ring)] whitespace-nowrap shrink-0"
                        >
                          +10 Qty
                        </button>
                      )}
                    </div>
                  ))}
                </div>

                {/* Action Bar */}
                <div className="flex flex-wrap gap-2 pt-1">
                  {ev.status === 'draft' && (
                    <button
                      type="button"
                      onClick={() => handleSubmitDraft(ev.id)}
                      className="vr-control-transition min-h-[40px] px-4 rounded-lg bg-[var(--vr-btn-primary-bg)] text-xs font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] whitespace-nowrap"
                    >
                      Submit for Review
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => handleCreateGatePin(ev.id)}
                    className="vr-control-transition min-h-[40px] inline-flex items-center gap-1.5 px-3.5 rounded-lg bg-[var(--vr-surface-secondary)] border border-[var(--vr-input-border)] text-xs font-semibold text-[var(--vr-text-primary)] hover:border-[var(--vr-focus-ring)] whitespace-nowrap"
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                    <span>{ev.has_gate_pin ? 'Rotate Gate PIN' : 'Create Gate Access'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setSelectedEventId(isExpanded ? null : ev.id)}
                    className="vr-control-transition min-h-[40px] inline-flex items-center gap-1.5 px-3.5 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-primary)] text-xs font-semibold text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-secondary)] whitespace-nowrap"
                  >
                    <Users className="h-3.5 w-3.5" />
                    <span>{isExpanded ? 'Hide Attendees' : 'Attendee List'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleDownloadCsv(ev.id, ev.event_code)}
                    className="vr-control-transition min-h-[40px] inline-flex items-center gap-1.5 px-3.5 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-primary)] text-xs font-semibold text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-secondary)] whitespace-nowrap"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>Export CSV</span>
                  </button>

                  {ev.status === 'live' && !ev.is_boosted && (
                    <button
                      type="button"
                      disabled={!paidPaymentsEnabled}
                      onClick={() => handleBoostEvent(ev.id)}
                      className={`vr-control-transition min-h-[40px] inline-flex items-center gap-1.5 px-3.5 rounded-lg text-xs font-semibold whitespace-nowrap ${
                        paidPaymentsEnabled
                          ? 'bg-[var(--vr-btn-primary-bg)] text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)]'
                          : 'bg-[var(--vr-btn-disabled-bg)] border border-[var(--vr-border)] text-[var(--vr-btn-disabled-fg)] cursor-not-allowed'
                      }`}
                    >
                      <Rocket className="h-3.5 w-3.5" />
                      <span>{paidPaymentsEnabled ? 'Boost 7 Days (M150)' : 'Boost Paused'}</span>
                    </button>
                  )}

                  {(ev.status === 'live' || ev.status === 'pending_review') && (
                    <button
                      type="button"
                      onClick={() => handleCancelEvent(ev.id)}
                      className="vr-control-transition min-h-[40px] inline-flex items-center gap-1.5 px-3.5 rounded-lg text-xs font-semibold text-[var(--vr-error-fg)] hover:bg-[var(--vr-error-bg)] sm:ml-auto whitespace-nowrap"
                    >
                      <XCircle className="h-3.5 w-3.5" />
                      <span>Cancel Event</span>
                    </button>
                  )}
                </div>

                {/* Expandable Attendee Table */}
                {isExpanded && (
                  <div className="pt-3 border-t border-[var(--vr-divider)] overflow-x-auto">
                    {attendees.length === 0 ? (
                      <p className="text-xs text-[var(--vr-text-secondary)] py-2">No tickets issued yet for this event.</p>
                    ) : (
                      <table className="w-full text-left text-xs">
                        <thead>
                          <tr className="text-[var(--vr-text-muted)] border-b border-[var(--vr-divider)]">
                            <th className="py-2 pr-3 font-medium">Holder</th>
                            <th className="py-2 pr-3 font-medium">Type</th>
                            <th className="py-2 pr-3 font-medium">Reference</th>
                            <th className="py-2 font-medium">Status</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--vr-divider)]">
                          {attendees.map((a) => (
                            <tr key={a.id}>
                              <td className="py-2 pr-3 font-medium text-[var(--vr-text-primary)]">{a.holder_name}</td>
                              <td className="py-2 pr-3 text-[var(--vr-text-secondary)]">{a.ticket_type_name}</td>
                              <td className="py-2 pr-3 font-mono-tabular text-[var(--vr-text-secondary)]">{a.reference_code}</td>
                              <td className="py-2 font-semibold capitalize text-[var(--vr-text-primary)]">
                                {a.status.replace('_', ' ')}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
