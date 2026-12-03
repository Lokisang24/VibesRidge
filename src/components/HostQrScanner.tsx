import React, { useEffect, useRef, useState } from 'react';
import { Html5Qrcode } from 'html5-qrcode';
import {
  Camera,
  CheckCircle2,
  CreditCard,
  ImageUp,
  QrCode,
  Search,
  ShieldAlert,
  UserCheck,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import { formatEventDate, formatEventTime, formatMoneyExact } from '../i18n/en';
import type { EventItem } from '../types';

interface HostQrScannerProps {
  events: EventItem[];
  onCheckInConfirmed?: () => void;
}

interface InspectResponse {
  found: boolean;
  reason?: string;
  checkStatus?: 'valid' | 'already_checked_in' | 'invalid';
  ticket?: {
    id: string;
    referenceCode: string;
    holderName: string;
    ticketTypeName: string;
    priceLsl: number;
    status: string;
    checkedInAt: string | null;
    checkedInGate: string | null;
    createdAt: string;
  };
  event?: {
    id: string;
    eventCode: string;
    title: string;
    venueName: string;
    town: string;
    startsAt: string;
    reentryAllowed: boolean;
    status: string;
  };
  attendee?: {
    holderName: string;
    buyerId: string;
    buyerName: string;
    buyerEmail: string;
    buyerMobile: string;
  };
  payment?: {
    confirmed: boolean;
    orderId: string;
    orderRef: string;
    status: string;
    provider: string;
    providerReference: string;
    manualTxRef: string;
    payerMobile: string;
    subtotal: number;
    serviceFee: number;
    total: number;
    ticketCountInOrder: number;
    paidAt: string | null;
    createdAt: string;
    lastProviderEventAt: string | null;
  };
}

interface RecentHostScan {
  id: string;
  referenceCode: string;
  holderName: string;
  buyerName: string;
  eventCode: string;
  total: number;
  paymentConfirmed: boolean;
  statusLabel: string;
  at: string;
}

function formatProviderName(provider: string): string {
  if (provider === 'mpesa') return 'Vodacom M-Pesa';
  if (provider === 'ecocash') return 'Econet EcoCash';
  if (provider === 'manual') return 'Manual Mobile Money';
  return provider.toUpperCase();
}

export const HostQrScanner: React.FC<HostQrScannerProps> = ({ events, onCheckInConfirmed }) => {
  const [selectedEventId, setSelectedEventId] = useState<string>('');
  const [qrInput, setQrInput] = useState('');
  const [cameraActive, setCameraActive] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState<InspectResponse | null>(null);
  const [error, setError] = useState('');
  const [actionMessage, setActionMessage] = useState('');
  const [recentScans, setRecentScans] = useState<RecentHostScan[]>([]);

  const scannerRef = useRef<Html5Qrcode | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const stopCamera = async () => {
    if (scannerRef.current) {
      try {
        await scannerRef.current.stop();
        scannerRef.current.clear();
      } catch {
        // ignore cleanup errors
      }
      scannerRef.current = null;
    }
    setCameraActive(false);
  };

  useEffect(() => {
    return () => {
      void stopCamera();
    };
  }, []);

  const inspectQrValue = async (rawValue: string) => {
    const trimmed = rawValue.trim();
    if (!trimmed) return;
    setError('');
    setActionMessage('');
    setInspecting(true);
    try {
      const data = await apiFetch<InspectResponse>('/api/host/qr-inspect', {
        method: 'POST',
        body: JSON.stringify({
          qrInput: trimmed,
          eventId: selectedEventId || undefined,
        }),
      });
      setResult(data);
      if (data.found && data.ticket && data.attendee && data.event && data.payment) {
        setRecentScans((prev) => [
          {
            id: `${data.ticket!.id}-${Date.now()}`,
            referenceCode: data.ticket!.referenceCode,
            holderName: data.attendee!.holderName,
            buyerName: data.attendee!.buyerName,
            eventCode: data.event!.eventCode,
            total: data.payment!.total,
            paymentConfirmed: data.payment!.confirmed,
            statusLabel:
              data.checkStatus === 'valid'
                ? 'Valid · Ready'
                : data.checkStatus === 'already_checked_in'
                  ? 'Checked In'
                  : 'Invalid',
            at: new Date().toISOString(),
          },
          ...prev.slice(0, 7),
        ]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to inspect QR code.');
    } finally {
      setInspecting(false);
    }
  };

  const startCamera = async () => {
    setError('');
    setActionMessage('');
    setCameraActive(true);
    try {
      const html5Qr = new Html5Qrcode('host-qr-camera-reader');
      scannerRef.current = html5Qr;
      await html5Qr.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: { width: 220, height: 220 } },
        (decodedText) => {
          void stopCamera();
          setQrInput(decodedText);
          void inspectQrValue(decodedText);
        },
        () => {}
      );
    } catch {
      setCameraActive(false);
      setError('Camera unavailable or permission denied. Upload a QR screenshot or paste the QR link/reference below.');
    }
  };

  const handleImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setError('');
    setActionMessage('');
    try {
      const fileScanner = new Html5Qrcode('host-qr-file-reader');
      const decodedText = await fileScanner.scanFile(file, false);
      fileScanner.clear();
      setQrInput(decodedText);
      await inspectQrValue(decodedText);
    } catch {
      setError('Could not detect a valid QR code in that image. Try a clearer crop or paste the ticket reference.');
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleConfirmEntry = async (action: 'checkin' | 'reentry') => {
    if (!result?.ticket) return;
    setError('');
    setActionMessage('');
    setConfirming(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        status: string;
        checkedInAt: string;
        checkedInGate: string;
        reentry?: boolean;
      }>('/api/host/qr-confirm-checkin', {
        method: 'POST',
        body: JSON.stringify({
          ticketId: result.ticket.id,
          action,
          gateLabel: 'Host Scanner',
        }),
      });

      setResult((prev) => {
        if (!prev || !prev.ticket) return prev;
        return {
          ...prev,
          checkStatus: 'already_checked_in',
          ticket: {
            ...prev.ticket,
            status: 'checked_in',
            checkedInAt: res.checkedInAt,
            checkedInGate: res.checkedInGate,
          },
        };
      });

      setRecentScans((prev) =>
        prev.map((item, index) =>
          index === 0 ? { ...item, statusLabel: res.reentry ? 'Re-entry Confirmed' : 'Checked In' } : item
        )
      );

      setActionMessage(
        res.reentry
          ? 'Re-entry confirmed and logged.'
          : 'Check-in confirmed! Attendee ticket is now marked as checked in.'
      );
      onCheckInConfirmed?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to confirm check-in.');
    } finally {
      setConfirming(false);
    }
  };

  const resetScanner = () => {
    setResult(null);
    setQrInput('');
    setError('');
    setActionMessage('');
  };

  return (
    <div className="space-y-5">
      {/* Scanner Controls Card */}
      <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 md:p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-[var(--vr-text-primary)] flex items-center gap-2">
              <QrCode className="h-5 w-5 text-[var(--vr-accessible-accent-text)] shrink-0" />
              <span>Host QR Verification Scanner</span>
            </h2>
            <p className="text-xs text-[var(--vr-text-secondary)] mt-0.5">
              Scan an attendee’s ticket QR code to view buyer details, payment confirmation, and confirm entry.
            </p>
          </div>

          <div className="w-full sm:w-64 shrink-0">
            <label htmlFor="host-qr-event-scope" className="sr-only">
              Filter by event
            </label>
            <select
              id="host-qr-event-scope"
              value={selectedEventId}
              onChange={(e) => setSelectedEventId(e.target.value)}
              className="vr-control-transition w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3 text-xs font-medium text-[var(--vr-text-primary)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
            >
              <option value="">All My Events ({events.length})</option>
              {events.map((ev) => (
                <option key={ev.id} value={ev.id}>
                  {ev.event_code} · {ev.title}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Camera & Image Upload Controls */}
        <div className="flex flex-wrap gap-2.5">
          {!cameraActive ? (
            <button
              type="button"
              onClick={startCamera}
              className="vr-control-transition min-h-[40px] inline-flex items-center gap-2 rounded-lg bg-[var(--vr-btn-primary-bg)] px-4 text-xs font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] whitespace-nowrap"
            >
              <Camera className="h-4 w-4" />
              <span>Start Camera Scan</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={stopCamera}
              className="vr-control-transition min-h-[40px] inline-flex items-center gap-2 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-4 text-xs font-semibold text-[var(--vr-text-primary)] whitespace-nowrap"
            >
              <span>Stop Camera</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="vr-control-transition min-h-[40px] inline-flex items-center gap-2 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-primary)] px-4 text-xs font-semibold text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-secondary)] whitespace-nowrap"
          >
            <ImageUp className="h-4 w-4" />
            <span>Scan QR Image</span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            onChange={handleImageUpload}
            className="hidden"
          />
        </div>

        <div id="host-qr-camera-reader" className={cameraActive ? 'rounded-lg overflow-hidden max-w-md' : 'hidden'} />
        <div id="host-qr-file-reader" className="hidden" />

        {/* Paste QR URL / Token / Reference Code */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void inspectQrValue(qrInput);
          }}
          className="flex flex-col sm:flex-row gap-2.5"
        >
          <input
            type="text"
            value={qrInput}
            onChange={(e) => setQrInput(e.target.value)}
            placeholder="Paste scanned QR link, token, or reference (e.g. VR-XXXX-XXXX)"
            className="vr-control-transition flex-1 min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 text-sm font-mono-tabular text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
          />
          <button
            type="submit"
            disabled={inspecting || !qrInput.trim()}
            className="vr-control-transition min-h-[42px] inline-flex items-center justify-center gap-2 rounded-lg bg-[var(--vr-btn-primary-bg)] px-5 text-xs font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] disabled:opacity-50 whitespace-nowrap"
          >
            <Search className="h-4 w-4" />
            <span>{inspecting ? 'Checking...' : 'Verify QR'}</span>
          </button>
        </form>

        {error && (
          <p className="rounded-lg border border-[var(--vr-error-border)] bg-[var(--vr-error-bg)] px-4 py-3 text-xs font-semibold text-[var(--vr-error-fg)]">
            {error}
          </p>
        )}
        {actionMessage && (
          <p className="rounded-lg border border-[var(--vr-success-border)] bg-[var(--vr-success-bg)] px-4 py-3 text-xs font-semibold text-[var(--vr-success-fg)]">
            {actionMessage}
          </p>
        )}
      </div>

      {/* Derived Ticket, Attendee & Payment Confirmation Card */}
      {result && (
        <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] overflow-hidden">
          {!result.found || !result.ticket || !result.attendee || !result.payment || !result.event ? (
            <div className="p-6 space-y-4">
              <div className="flex items-start gap-3 text-[var(--vr-error-fg)]">
                <XCircle className="h-6 w-6 shrink-0 mt-0.5" />
                <div>
                  <h3 className="text-base font-bold">Invalid QR Code</h3>
                  <p className="text-sm text-[var(--vr-text-secondary)] mt-1">
                    {result.reason || 'Ticket not recognized.'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={resetScanner}
                className="vr-control-transition min-h-[40px] px-5 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] text-xs font-semibold text-[var(--vr-text-primary)] hover:border-[var(--vr-focus-ring)]"
              >
                Clear Result
              </button>
            </div>
          ) : (
            <div>
              {/* Verification Outcome Header (Permanent Functional Status Colours) */}
              <div
                data-vr-static-colors="true"
                className={`px-5 py-4 flex flex-wrap items-center justify-between gap-3 ${
                  result.checkStatus === 'valid'
                    ? 'bg-[var(--vr-success-solid-bg)] text-[var(--vr-success-solid-fg)]'
                    : result.checkStatus === 'already_checked_in'
                      ? 'bg-[#141414] text-white'
                      : 'bg-[var(--vr-error-solid-bg)] text-[var(--vr-error-solid-fg)]'
                }`}
              >
                <div className="flex items-center gap-3 min-w-0">
                  {result.checkStatus === 'valid' ? (
                    <CheckCircle2 className="h-6 w-6 shrink-0" />
                  ) : result.checkStatus === 'already_checked_in' ? (
                    <ShieldAlert className="h-6 w-6 shrink-0" />
                  ) : (
                    <XCircle className="h-6 w-6 shrink-0" />
                  )}
                  <div className="min-w-0">
                    <p className="text-sm font-bold">
                      {result.checkStatus === 'valid'
                        ? 'Valid Ticket · Payment Confirmed'
                        : result.checkStatus === 'already_checked_in'
                          ? 'Already Checked In'
                          : 'Ticket Not Valid for Entry'}
                    </p>
                    <p className="text-xs opacity-90 truncate">
                      {result.event.title} ({result.event.eventCode}) · {result.ticket.ticketTypeName}
                    </p>
                  </div>
                </div>

                <span className="font-mono-tabular text-sm font-bold tracking-wider">
                  {result.ticket.referenceCode}
                </span>
              </div>

              {result.reason && result.checkStatus !== 'valid' && (
                <div className="px-5 py-2.5 bg-[var(--vr-surface-secondary)] border-b border-[var(--vr-border)] text-xs font-medium text-[var(--vr-text-primary)]">
                  {result.reason}
                  {result.ticket.checkedInAt && (
                    <span>
                      {' '}
                      Checked in on {formatEventDate(result.ticket.checkedInAt)} at{' '}
                      {formatEventTime(result.ticket.checkedInAt)} ({result.ticket.checkedInGate || 'Gate'}).
                    </span>
                  )}
                </div>
              )}

              {/* Derived User Info + Payment Info Grid */}
              <div className="p-5 md:p-6 grid grid-cols-1 md:grid-cols-2 gap-6">
                {/* Attendee & Buyer Info */}
                <div className="space-y-3 min-w-0">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--vr-text-muted)] flex items-center gap-1.5">
                    <UserCheck className="h-4 w-4" />
                    <span>User &amp; Ticket Holder Info</span>
                  </h3>
                  <dl className="space-y-2.5 text-sm">
                    <div className="flex justify-between gap-3 border-b border-[var(--vr-divider)] pb-2">
                      <dt className="text-[var(--vr-text-secondary)]">Ticket Holder</dt>
                      <dd className="font-semibold text-[var(--vr-text-primary)] text-right">
                        {result.attendee.holderName}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-3 border-b border-[var(--vr-divider)] pb-2">
                      <dt className="text-[var(--vr-text-secondary)]">Buyer Account</dt>
                      <dd className="font-medium text-[var(--vr-text-primary)] text-right">
                        {result.attendee.buyerName}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-3 border-b border-[var(--vr-divider)] pb-2">
                      <dt className="text-[var(--vr-text-secondary)]">Buyer Email</dt>
                      <dd className="font-medium text-[var(--vr-text-primary)] text-right break-all">
                        {result.attendee.buyerEmail}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="text-[var(--vr-text-secondary)]">Mobile Number</dt>
                      <dd className="font-mono-tabular font-medium text-[var(--vr-text-primary)] text-right">
                        {result.attendee.buyerMobile || 'Not provided'}
                      </dd>
                    </div>
                  </dl>
                </div>

                {/* Payment Info & Confirmation */}
                <div className="space-y-3 min-w-0">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--vr-text-muted)] flex items-center gap-1.5">
                    <CreditCard className="h-4 w-4" />
                    <span>Payment Info &amp; Confirmation</span>
                  </h3>
                  <dl className="space-y-2.5 text-sm">
                    <div className="flex justify-between gap-3 border-b border-[var(--vr-divider)] pb-2">
                      <dt className="text-[var(--vr-text-secondary)]">Confirmation</dt>
                      <dd
                        className={`font-semibold text-right ${
                          result.payment.confirmed
                            ? 'text-[var(--vr-success-fg)]'
                            : result.payment.status === 'refunded' || result.payment.status === 'failed'
                              ? 'text-[var(--vr-error-fg)]'
                              : 'text-[var(--vr-warning-fg)]'
                        }`}
                      >
                        {result.payment.confirmed
                          ? 'Confirmed (Paid)'
                          : `Unconfirmed (${result.payment.status.replace('_', ' ')})`}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-3 border-b border-[var(--vr-divider)] pb-2">
                      <dt className="text-[var(--vr-text-secondary)]">Method &amp; Wallet</dt>
                      <dd className="font-medium text-[var(--vr-text-primary)] text-right">
                        {formatProviderName(result.payment.provider)}
                        {result.payment.payerMobile && result.payment.payerMobile !== 'FREE'
                          ? ` · ${result.payment.payerMobile}`
                          : ''}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-3 border-b border-[var(--vr-divider)] pb-2">
                      <dt className="text-[var(--vr-text-secondary)]">Provider Ref</dt>
                      <dd className="font-mono-tabular text-xs font-medium text-[var(--vr-text-primary)] text-right break-all">
                        {result.payment.manualTxRef || result.payment.providerReference}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-3 border-b border-[var(--vr-divider)] pb-2">
                      <dt className="text-[var(--vr-text-secondary)]">
                        Order {result.payment.orderRef} ({result.payment.ticketCountInOrder} ticket
                        {result.payment.ticketCountInOrder === 1 ? '' : 's'})
                      </dt>
                      <dd className="font-mono-tabular font-bold text-[var(--vr-text-primary)] text-right">
                        {result.payment.total === 0 ? 'Free' : formatMoneyExact(result.payment.total)}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="text-[var(--vr-text-secondary)]">Confirmed At</dt>
                      <dd className="font-mono-tabular text-xs text-[var(--vr-text-primary)] text-right">
                        {result.payment.paidAt
                          ? `${formatEventDate(result.payment.paidAt)} ${formatEventTime(result.payment.paidAt)}`
                          : 'Pending confirmation'}
                      </dd>
                    </div>
                  </dl>
                </div>
              </div>

              {/* Action Footer */}
              <div className="px-5 py-4 bg-[var(--vr-surface-secondary)] border-t border-[var(--vr-border)] flex flex-wrap items-center gap-3">
                {result.checkStatus === 'valid' && (
                  <button
                    type="button"
                    disabled={confirming}
                    onClick={() => handleConfirmEntry('checkin')}
                    className="min-h-[40px] inline-flex items-center gap-2 rounded-lg bg-[var(--vr-success-solid-bg)] px-5 text-xs font-semibold text-[var(--vr-success-solid-fg)] hover:opacity-90 disabled:opacity-60 whitespace-nowrap"
                  >
                    <CheckCircle2 className="h-4 w-4" />
                    <span>{confirming ? 'Confirming...' : 'Confirm Check-In'}</span>
                  </button>
                )}

                {result.checkStatus === 'already_checked_in' && result.event.reentryAllowed && (
                  <button
                    type="button"
                    disabled={confirming}
                    onClick={() => handleConfirmEntry('reentry')}
                    className="vr-control-transition min-h-[40px] inline-flex items-center gap-2 rounded-lg bg-[var(--vr-btn-primary-bg)] px-5 text-xs font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] disabled:opacity-60 whitespace-nowrap"
                  >
                    <UserCheck className="h-4 w-4" />
                    <span>{confirming ? 'Logging...' : 'Allow Re-entry'}</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={resetScanner}
                  className="vr-control-transition min-h-[40px] px-4 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-primary)] text-xs font-semibold text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-secondary)] whitespace-nowrap"
                >
                  Scan Next Ticket
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Session Scan History */}
      {recentScans.length > 0 && (
        <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 space-y-3">
          <h3 className="text-sm font-semibold text-[var(--vr-text-primary)]">Recent Host Scans</h3>
          <div className="divide-y divide-[var(--vr-divider)] text-xs">
            {recentScans.map((scan) => (
              <div key={scan.id} className="py-2.5 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="font-semibold text-[var(--vr-text-primary)]">{scan.holderName}</span>
                  <span className="text-[var(--vr-text-secondary)]">
                    {' '}
                    · Buyer: {scan.buyerName} · {scan.eventCode} ·{' '}
                    <span className="font-mono-tabular">{scan.referenceCode}</span>
                  </span>
                </div>
                <div className="flex items-center gap-3 font-mono-tabular">
                  <span
                    className={
                      scan.paymentConfirmed
                        ? 'text-[var(--vr-success-fg)] font-semibold'
                        : 'text-[var(--vr-error-fg)] font-semibold'
                    }
                  >
                    {scan.paymentConfirmed ? formatMoneyExact(scan.total) : 'Unpaid'}
                  </span>
                  <span className="text-[var(--vr-text-secondary)]">{scan.statusLabel}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
