import React, { useEffect, useState } from 'react';
import { AlertCircle, Check, Download, Eye, KeyRound, LogOut, Shield, X } from 'lucide-react';
import { apiDownloadEncryptedBackup, apiFetch } from '../lib/api';
import { formatMoneyExact } from '../i18n/en';
import type { UserProfile } from '../types';
import { PasswordInput } from './PasswordInput';

interface AdminPanelProps {
  user: UserProfile | null;
  paidPaymentsEnabled?: boolean;
  onSettingsUpdated: () => void;
  onLogout?: () => Promise<void> | void;
}

interface AdminOverviewData {
  verifications: Array<{
    id: string;
    full_name: string;
    email: string;
    mobile_number: string;
    business_name: string;
    created_at: string;
  }>;
  events: Array<{
    id: string;
    event_code: string;
    title: string;
    host_name: string;
    town: string;
    status: string;
    manual_payment_enabled: number;
    listing_fee_waived: number;
  }>;
  paymentsAttention: Array<{
    id: string;
    order_ref: string;
    buyer_name: string;
    event_title: string;
    event_status: string;
    total: number;
    provider: string;
    status: string;
    manual_tx_ref: string;
  }>;
  payouts: Array<{
    id: string;
    host_name: string;
    host_mobile: string;
    event_title: string;
    gross: number;
    listing_fee: number;
    net: number;
    status: 'due' | 'paid';
    paid_reference: string;
  }>;
  reports: Array<{
    id: string;
    reporter_name: string;
    target_type: string;
    target_id: string;
    reason: string;
    status: string;
  }>;
  revenueStats: {
    paid_orders: number;
    total_gross: number;
    total_service_fees: number;
  };
  recentOrders: Array<{
    id: string;
    order_ref: string;
    buyer_name: string;
    event_title: string;
    total: number;
    service_fee: number;
    status: string;
    provider: string;
  }>;
  users: Array<{
    id: string;
    full_name: string;
    email: string;
    role: string;
    host_status: string;
    is_suspended: number;
  }>;
  auditLogs?: Array<{
    id: string;
    admin_id: string | null;
    admin_email: string | null;
    action: string;
    target_type: string;
    target_id: string;
    ip_address: string;
    created_at: string;
  }>;
  settings: Record<string, number>;
  devSqliteBackupExportEnabled?: boolean;
}

interface ConfirmDialogState {
  title: string;
  message: string;
  confirmLabel: string;
  tone: 'primary' | 'danger' | 'amber';
  actionKey: string;
  onConfirm: () => Promise<void>;
}

export const AdminPanel: React.FC<AdminPanelProps> = ({
  user,
  paidPaymentsEnabled = false,
  onSettingsUpdated,
  onLogout,
}) => {
  const [data, setData] = useState<AdminOverviewData | null>(null);
  const [tab, setTab] = useState<'queues' | 'payouts' | 'reports' | 'settings'>('queues');
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [idModal, setIdModal] = useState<{ full_name: string; business_name: string; id_document_data: string } | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | null>(null);
  const [payoutRefs, setPayoutRefs] = useState<Record<string, string>>({});
  const [backupPublicKeyPem, setBackupPublicKeyPem] = useState('');
  const [backupPassword, setBackupPassword] = useState('');
  const [lastBackupSummary, setLastBackupSummary] = useState<{
    filename: string;
    sha256: string;
    tableCounts: Record<string, number>;
  } | null>(null);
  const [rejectReasons, setRejectReasons] = useState<Record<string, string>>({});
  const [settingsForm, setSettingsForm] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');

  const load = async (preserveMessages = false) => {
    if (!user || user.role !== 'admin') return;
    setLoading(true);
    if (!preserveMessages) {
      setError('');
    }
    try {
      const res = await apiFetch<AdminOverviewData>('/api/admin/overview');
      setData(res);
      setSettingsForm(
        Object.fromEntries(Object.entries(res.settings).map(([k, v]) => [k, String(v)]))
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load admin overview.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [user?.id, user?.role]);

  if (!user || user.role !== 'admin') {
    return (
      <div className="rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-6 sm:p-8 text-center space-y-3 vr-color-transition">
        <Shield className="mx-auto h-10 w-10 text-[var(--vr-text-primary)]" />
        <h2 className="text-xl font-semibold text-[var(--vr-text-primary)]">Admin Access Required</h2>
        <p className="text-sm text-[var(--vr-text-secondary)] max-w-md mx-auto">
          Sign in with your Admin credentials from Profile to access approvals, payouts, and fee settings.
        </p>
      </div>
    );
  }

  const runAction = async (actionKey: string, fn: () => Promise<void>) => {
    if (busyAction) return;
    setError('');
    setFeedback('');
    setBusyAction(actionKey);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to complete admin action.');
    } finally {
      setBusyAction(null);
    }
  };

  const viewIdDoc = async (userId: string) => {
    await runAction(`doc:${userId}`, async () => {
      const doc = await apiFetch<{ full_name: string; business_name: string; id_document_data: string }>(
        `/api/admin/verifications/${userId}/document`
      );
      setIdModal(doc);
    });
  };

  const requestDecideVerification = (
    v: AdminOverviewData['verifications'][number],
    decision: 'approved' | 'rejected'
  ) => {
    setConfirmDialog({
      title: decision === 'approved' ? 'Approve Host Verification' : 'Reject Host Verification',
      message:
        decision === 'approved'
          ? `Approve ${v.full_name} (${v.email}) as a verified host able to publish events?`
          : `Reject host verification for ${v.full_name} (${v.email})?`,
      confirmLabel: decision === 'approved' ? 'Confirm Approval' : 'Confirm Rejection',
      tone: decision === 'approved' ? 'primary' : 'danger',
      actionKey: `verify:${v.id}:${decision}`,
      onConfirm: async () => {
        await apiFetch(`/api/admin/verifications/${v.id}/decision`, {
          method: 'POST',
          body: JSON.stringify({ decision }),
        });
        setFeedback(`Host verification marked ${decision}.`);
        await load(true);
      },
    });
  };

  const requestDecideEvent = (
    ev: AdminOverviewData['events'][number],
    decision: 'live' | 'rejected'
  ) => {
    const reason = (rejectReasons[ev.id] || '').trim();
    setConfirmDialog({
      title: decision === 'live' ? 'Publish Event Live' : 'Reject Event Submission',
      message:
        decision === 'live'
          ? `Approve "${ev.title}" (${ev.event_code}) to go live on the public VibesRidge feed?`
          : `Reject "${ev.title}" (${ev.event_code})?${reason ? ` Reason: "${reason}"` : ''}`,
      confirmLabel: decision === 'live' ? 'Approve Live' : 'Confirm Reject',
      tone: decision === 'live' ? 'primary' : 'danger',
      actionKey: `event:${ev.id}:${decision}`,
      onConfirm: async () => {
        await apiFetch(`/api/admin/events/${ev.id}/decision`, {
          method: 'POST',
          body: JSON.stringify({ decision, reason }),
        });
        setFeedback(`Event marked ${decision}.`);
        await load(true);
      },
    });
  };

  const toggleEventFlag = async (
    eventId: string,
    field: 'manualPaymentEnabled' | 'listingFeeWaived',
    value: boolean
  ) => {
    await runAction(`flag:${eventId}:${field}`, async () => {
      await apiFetch(`/api/admin/events/${eventId}/flags`, {
        method: 'PATCH',
        body: JSON.stringify({ [field]: value }),
      });
      setFeedback(
        field === 'listingFeeWaived'
          ? `Listing fee waiver ${value ? 'enabled' : 'disabled'}.`
          : `Manual payment flag ${value ? 'enabled' : 'disabled'}.`
      );
      await load(true);
    });
  };

  const requestConfirmPayment = (o: AdminOverviewData['paymentsAttention'][number]) => {
    if (!paidPaymentsEnabled) return;
    setConfirmDialog({
      title: 'Confirm Payment & Issue Tickets',
      message: `Confirm order ${o.order_ref} (${formatMoneyExact(o.total)}) for ${o.buyer_name} and issue tickets?`,
      confirmLabel: 'Confirm & Issue Tickets',
      tone: 'primary',
      actionKey: `confirm:${o.id}`,
      onConfirm: async () => {
        await apiFetch(`/api/admin/payments/${o.id}/confirm`, { method: 'POST' });
        setFeedback('Payment confirmed and tickets issued.');
        await load(true);
      },
    });
  };

  const requestRefundPayment = (o: AdminOverviewData['paymentsAttention'][number]) => {
    if (!paidPaymentsEnabled) return;
    setConfirmDialog({
      title: 'Process Order Refund',
      message: `Refund ${formatMoneyExact(o.total)} for order ${o.order_ref} (${o.buyer_name}) and void/refund issued tickets?`,
      confirmLabel: 'Process Refund',
      tone: 'danger',
      actionKey: `refund:${o.id}`,
      onConfirm: async () => {
        await apiFetch(`/api/admin/payments/${o.id}/refund`, { method: 'POST' });
        setFeedback('Order refunded and tickets marked refunded.');
        await load(true);
      },
    });
  };

  const requestPayHostPayout = (p: AdminOverviewData['payouts'][number]) => {
    if (!paidPaymentsEnabled) return;
    setConfirmDialog({
      title: 'Mark Host Payout as Paid',
      message: `Mark net payout of ${formatMoneyExact(p.net)} to ${p.host_name} (${p.host_mobile}) for "${p.event_title}" as paid?`,
      confirmLabel: 'Mark Paid',
      tone: 'primary',
      actionKey: `payout:${p.id}`,
      onConfirm: async () => {
        await apiFetch(`/api/admin/payouts/${p.id}/pay`, {
          method: 'POST',
          body: JSON.stringify({ paidReference: payoutRefs[p.id] || '' }),
        });
        setFeedback('Payout marked as paid.');
        await load(true);
      },
    });
  };

  const requestHideComment = (r: AdminOverviewData['reports'][number]) => {
    setConfirmDialog({
      title: 'Hide Reported Comment',
      message: `Hide the reported comment (${r.reason}) and mark this report resolved?`,
      confirmLabel: 'Hide Comment',
      tone: 'danger',
      actionKey: `hide:${r.id}`,
      onConfirm: async () => {
        await apiFetch(`/api/admin/comments/${r.target_id}/hide`, { method: 'POST' });
        setFeedback('Reported comment hidden and report resolved.');
        await load(true);
      },
    });
  };

  const resolveReport = async (reportId: string) => {
    await runAction(`resolve:${reportId}`, async () => {
      await apiFetch(`/api/admin/reports/${reportId}/resolve`, { method: 'POST' });
      setFeedback('Report marked resolved.');
      await load(true);
    });
  };

  const requestToggleSuspend = (u: AdminOverviewData['users'][number]) => {
    const nextSuspended = !u.is_suspended;
    setConfirmDialog({
      title: nextSuspended ? 'Suspend Account' : 'Unsuspend Account',
      message: nextSuspended
        ? `Suspend ${u.full_name} (${u.email}) and revoke all active sessions immediately?`
        : `Restore account access for ${u.full_name} (${u.email})?`,
      confirmLabel: nextSuspended ? 'Suspend Account' : 'Unsuspend Account',
      tone: nextSuspended ? 'danger' : 'primary',
      actionKey: `suspend:${u.id}`,
      onConfirm: async () => {
        await apiFetch(`/api/admin/users/${u.id}/suspend`, {
          method: 'POST',
          body: JSON.stringify({ suspended: nextSuspended }),
        });
        setFeedback(nextSuspended ? `Account ${u.email} suspended.` : `Account ${u.email} unsuspended.`);
        await load(true);
      },
    });
  };

  const saveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    await runAction('settings', async () => {
      const numeric: Record<string, number> = {};
      for (const [k, v] of Object.entries(settingsForm)) {
        const parsed = Number(v);
        if (Number.isNaN(parsed) || parsed < 0) {
          throw new Error(`Invalid numeric value for ${k.replace(/_/g, ' ')}.`);
        }
        numeric[k] = parsed;
      }
      await apiFetch('/api/admin/settings', {
        method: 'PATCH',
        body: JSON.stringify(numeric),
      });
      onSettingsUpdated();
      setFeedback('Fee settings updated.');
      await load(true);
    });
  };

  const handleConfirmExecute = async () => {
    if (!confirmDialog) return;
    const dialog = confirmDialog;
    setConfirmDialog(null);
    await runAction(dialog.actionKey, dialog.onConfirm);
  };

  const handlePublicKeyFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const text = (await file.text()).trim();
    if (/PRIVATE\s+KEY/i.test(text)) {
      setError('Private keys must never be uploaded or pasted. Select only your PUBLIC KEY (.pem).');
      return;
    }
    setError('');
    setBackupPublicKeyPem(text);
  };

  const handleEncryptedBackupExport = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedPem = backupPublicKeyPem.trim();
    if (!trimmedPem) {
      setError('Paste or load your locally generated RSA-4096 PUBLIC KEY PEM.');
      return;
    }
    if (/PRIVATE\s+KEY/i.test(trimmedPem)) {
      setError('Private keys must never be submitted. Paste only your PUBLIC KEY PEM.');
      return;
    }
    if (!backupPassword) {
      setError('Enter your administrator password to authorize backup export.');
      return;
    }

    const passwordToVerify = backupPassword;
    setBackupPassword('');

    await runAction('backup-export', async () => {
      const exported = await apiDownloadEncryptedBackup({
        publicKeyPem: trimmedPem,
        currentPassword: passwordToVerify,
      });

      const blobUrl = URL.createObjectURL(exported.blob);
      try {
        const anchor = document.createElement('a');
        anchor.href = blobUrl;
        anchor.download = exported.filename;
        anchor.rel = 'noopener';
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
      } finally {
        URL.revokeObjectURL(blobUrl);
      }

      setLastBackupSummary({
        filename: exported.filename,
        sha256: exported.sha256,
        tableCounts: exported.tableCounts,
      });
      setFeedback(`Encrypted backup downloaded: ${exported.filename}`);
      await load(true);
    });
  };

  const listingFeeCents = data?.settings?.listing_fee ?? 10000;
  const isBusy = Boolean(busyAction);

  return (
    <section className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-[var(--vr-text-primary)]">Admin Console</h1>
          <p className="text-xs text-[var(--vr-text-secondary)]">
            Verify hosts, approve events, resolve payments, pay hosts, and configure fees.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <div className="flex items-center gap-1 p-0.5 bg-[var(--vr-surface-secondary)] border border-[var(--vr-border)] rounded-lg overflow-x-auto max-w-full vr-color-transition">
            {(['queues', 'payouts', 'reports', 'settings'] as const).map((tb) => (
              <button
                key={tb}
                type="button"
                onClick={() => setTab(tb)}
                className={`min-h-[36px] px-3.5 sm:px-4 rounded-md text-xs font-semibold capitalize whitespace-nowrap vr-control-transition ${
                  tab === tb
                    ? 'bg-[var(--vr-surface-primary)] text-[var(--vr-text-primary)] border border-[var(--vr-border)]'
                    : 'text-[var(--vr-text-secondary)] hover:text-[var(--vr-text-primary)]'
                }`}
              >
                {tb}
              </button>
            ))}
          </div>

          {onLogout && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void runAction('logout', async () => { await onLogout(); })}
              data-testid="admin-panel-signout"
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-primary)] text-xs font-semibold text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-secondary)] disabled:opacity-50 whitespace-nowrap vr-control-transition"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>{busyAction === 'logout' ? 'Signing Out...' : 'Sign Out'}</span>
            </button>
          )}
        </div>
      </div>

      {error && (
        <div
          role="alert"
          data-testid="admin-error-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--vr-error-border)] bg-[var(--vr-error-bg)] px-4 py-3 text-xs font-semibold text-[var(--vr-error-fg)]"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
          {!data && (
            <button
              type="button"
              onClick={() => void load()}
              className="rounded-md bg-[var(--vr-error-solid-bg)] px-3 py-1.5 text-xs font-semibold text-[var(--vr-error-solid-fg)] hover:opacity-90"
            >
              Retry
            </button>
          )}
        </div>
      )}

      {feedback && (
        <p
          role="status"
          data-testid="admin-feedback-banner"
          className="rounded-lg border border-[var(--vr-success-border)] bg-[var(--vr-success-bg)] px-4 py-3 text-xs font-semibold text-[var(--vr-success-fg)]"
        >
          {feedback}
        </p>
      )}

      {loading && !data ? (
        <div className="space-y-4">
          {[1, 2, 3].map((n) => (
            <div key={n} className="h-28 rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] animate-pulse" />
          ))}
        </div>
      ) : !data ? (
        <div className="rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-8 text-center">
          <p className="text-sm text-[var(--vr-text-secondary)]">
            Admin console data is currently unavailable.
          </p>
        </div>
      ) : (
        <>
          {/* Flush 1px-Divided Summary KPI Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-px bg-[var(--vr-border)] border border-[var(--vr-border)] rounded-xl overflow-hidden">
            <div className="bg-[var(--vr-surface-primary)] p-4 sm:p-5 vr-color-transition">
              <p className="text-xs text-[var(--vr-text-muted)]">Paid Orders</p>
              <p className="font-mono-tabular text-xl sm:text-2xl font-bold text-[var(--vr-text-primary)] mt-1">
                {data.revenueStats.paid_orders}
              </p>
            </div>
            <div className="bg-[var(--vr-surface-primary)] p-4 sm:p-5 vr-color-transition">
              <p className="text-xs text-[var(--vr-text-muted)]">Gross Ticket Sales</p>
              <p className="font-mono-tabular text-xl sm:text-2xl font-bold text-[var(--vr-text-primary)] mt-1">
                {formatMoneyExact(data.revenueStats.total_gross)}
              </p>
            </div>
            <div className="bg-[var(--vr-surface-primary)] p-4 sm:p-5 vr-color-transition">
              <p className="text-xs text-[var(--vr-text-muted)]">Service Fee Revenue</p>
              <p className="font-mono-tabular text-xl sm:text-2xl font-bold text-[var(--vr-success-fg)] mt-1">
                {formatMoneyExact(data.revenueStats.total_service_fees)}
              </p>
            </div>
            <div className="bg-[var(--vr-surface-primary)] p-4 sm:p-5 vr-color-transition">
              <p className="text-xs text-[var(--vr-text-muted)]">Payouts Due</p>
              <p className="font-mono-tabular text-xl sm:text-2xl font-bold text-[var(--vr-text-primary)] mt-1">
                {formatMoneyExact(
                  data.payouts.filter((p) => p.status === 'due').reduce((s, p) => s + p.net, 0)
                )}
              </p>
            </div>
          </div>

          {tab === 'queues' && (
            <div className="space-y-6">
              {/* Host Verifications */}
              <div className="rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 space-y-4 vr-color-transition">
                <h2 className="text-base font-semibold text-[var(--vr-text-primary)]">
                  Host Verifications ({data.verifications.length})
                </h2>
                {data.verifications.length === 0 ? (
                  <p className="text-xs text-[var(--vr-text-muted)]">No pending host verifications.</p>
                ) : (
                  <div className="divide-y divide-[var(--vr-divider)]">
                    {data.verifications.map((v) => (
                      <div key={v.id} className="py-3 flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-[var(--vr-text-primary)]">
                            {v.full_name} {v.business_name ? `(${v.business_name})` : ''}
                          </p>
                          <p className="text-xs text-[var(--vr-text-muted)] font-mono-tabular break-all">
                            {v.email} · {v.mobile_number}
                          </p>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void viewIdDoc(v.id)}
                            className="min-h-[38px] inline-flex items-center gap-1.5 px-3 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] text-xs font-semibold text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-elevated)] disabled:opacity-50 whitespace-nowrap vr-control-transition"
                          >
                            <Eye className="h-3.5 w-3.5" />
                            <span>{busyAction === `doc:${v.id}` ? 'Loading...' : 'View ID'}</span>
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => requestDecideVerification(v, 'approved')}
                            className="min-h-[38px] inline-flex items-center gap-1 px-3 rounded-lg bg-[var(--vr-success-solid-bg)] text-xs font-semibold text-[var(--vr-success-solid-fg)] hover:opacity-90 disabled:opacity-50 whitespace-nowrap vr-control-transition"
                          >
                            <Check className="h-3.5 w-3.5" />
                            <span>{busyAction === `verify:${v.id}:approved` ? 'Saving...' : 'Approve'}</span>
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => requestDecideVerification(v, 'rejected')}
                            className="min-h-[38px] inline-flex items-center gap-1 px-3 rounded-lg bg-[var(--vr-error-solid-bg)] text-xs font-semibold text-[var(--vr-error-solid-fg)] hover:opacity-90 disabled:opacity-50 whitespace-nowrap vr-control-transition"
                          >
                            <X className="h-3.5 w-3.5" />
                            <span>{busyAction === `verify:${v.id}:rejected` ? 'Saving...' : 'Reject'}</span>
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Events Review & Flags */}
              <div className="rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 space-y-4 vr-color-transition">
                <h2 className="text-base font-semibold text-[var(--vr-text-primary)]">
                  Events Queue &amp; Controls ({data.events.length})
                </h2>
                {data.events.length === 0 ? (
                  <p className="text-xs text-[var(--vr-text-muted)]">No events in queue.</p>
                ) : (
                  <div className="divide-y divide-[var(--vr-divider)]">
                    {data.events.map((ev) => (
                      <div key={ev.id} className="py-3.5 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="min-w-0">
                            <p className="text-xs font-semibold uppercase text-[var(--vr-text-muted)]">
                              {ev.status.replace('_', ' ')} · {ev.event_code}
                            </p>
                            <p className="text-sm font-semibold text-[var(--vr-text-primary)]">{ev.title}</p>
                            <p className="text-xs text-[var(--vr-text-secondary)]">
                              Host: {ev.host_name} · {ev.town}
                            </p>
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              disabled={!paidPaymentsEnabled || isBusy}
                              title={
                                paidPaymentsEnabled
                                  ? 'Toggle manual mobile-money payment option'
                                  : 'Disabled while paid payments are paused'
                              }
                              onClick={() => void toggleEventFlag(ev.id, 'manualPaymentEnabled', !ev.manual_payment_enabled)}
                              className={`min-h-[36px] px-3 rounded-lg border text-xs font-semibold disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap vr-control-transition ${
                                ev.manual_payment_enabled
                                  ? 'border-[var(--vr-brand-primary)] bg-[var(--vr-nav-cta-bg)] text-[var(--vr-nav-cta-fg)]'
                                  : 'border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] text-[var(--vr-text-secondary)]'
                              }`}
                            >
                              {busyAction === `flag:${ev.id}:manualPaymentEnabled`
                                ? 'Updating...'
                                : `Manual Pay: ${ev.manual_payment_enabled ? 'ON' : 'OFF'}`}
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void toggleEventFlag(ev.id, 'listingFeeWaived', !ev.listing_fee_waived)}
                              className={`min-h-[36px] px-3 rounded-lg border text-xs font-semibold disabled:opacity-50 whitespace-nowrap vr-control-transition ${
                                ev.listing_fee_waived
                                  ? 'border-[var(--vr-success-border)] bg-[var(--vr-success-bg)] text-[var(--vr-success-fg)]'
                                  : 'border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] text-[var(--vr-text-secondary)]'
                              }`}
                            >
                              {busyAction === `flag:${ev.id}:listingFeeWaived`
                                ? 'Updating...'
                                : `Waive ${formatMoneyExact(listingFeeCents)} Fee: ${ev.listing_fee_waived ? 'YES' : 'NO'}`}
                            </button>
                          </div>
                        </div>

                        {ev.status === 'pending_review' && (
                          <div className="flex flex-col sm:flex-row flex-wrap items-stretch sm:items-center gap-2">
                            <input
                              type="text"
                              disabled={isBusy}
                              value={rejectReasons[ev.id] || ''}
                              onChange={(e) => setRejectReasons((p) => ({ ...p, [ev.id]: e.target.value }))}
                              placeholder="Optional rejection reason..."
                              className="flex-1 min-h-[38px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3 text-xs text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
                            />
                            <div className="flex gap-2">
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => requestDecideEvent(ev, 'live')}
                                className="flex-1 sm:flex-none min-h-[38px] px-4 rounded-lg bg-[var(--vr-success-solid-bg)] text-xs font-semibold text-[var(--vr-success-solid-fg)] hover:opacity-90 disabled:opacity-50 whitespace-nowrap vr-control-transition"
                              >
                                {busyAction === `event:${ev.id}:live` ? 'Publishing...' : 'Approve Live'}
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => requestDecideEvent(ev, 'rejected')}
                                className="flex-1 sm:flex-none min-h-[38px] px-4 rounded-lg bg-[var(--vr-error-solid-bg)] text-xs font-semibold text-[var(--vr-error-solid-fg)] hover:opacity-90 disabled:opacity-50 whitespace-nowrap vr-control-transition"
                              >
                                {busyAction === `event:${ev.id}:rejected` ? 'Rejecting...' : 'Reject'}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Payments Needing Attention & Refunds */}
              <div className="rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 space-y-4 vr-color-transition">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-base font-semibold text-[var(--vr-text-primary)]">
                    Payments &amp; Refunds Queue ({data.paymentsAttention.length})
                  </h2>
                  {!paidPaymentsEnabled && (
                    <span className="rounded-md border border-[var(--vr-border)] bg-[var(--vr-surface-secondary)] px-2.5 py-1 text-[11px] font-semibold text-[var(--vr-text-secondary)]">
                      Payment Controls Disabled
                    </span>
                  )}
                </div>
                {!paidPaymentsEnabled && (
                  <p className="rounded-lg border border-[var(--vr-border)] bg-[var(--vr-surface-secondary)] px-3.5 py-2.5 text-xs text-[var(--vr-text-secondary)]">
                    Payment confirmation and refund actions are disabled until a verified payment provider is enabled.
                  </p>
                )}
                {data.paymentsAttention.length === 0 ? (
                  <p className="text-xs text-[var(--vr-text-muted)]">No stuck payments or pending refunds.</p>
                ) : (
                  <div className="divide-y divide-[var(--vr-divider)]">
                    {data.paymentsAttention.map((o) => (
                      <div key={o.id} className="py-3 flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-[var(--vr-text-primary)]">
                            {o.order_ref} · {o.buyer_name} ({formatMoneyExact(o.total)})
                          </p>
                          <p className="text-xs text-[var(--vr-text-secondary)]">
                            {o.event_title} · {o.provider.toUpperCase()} · Status: <strong>{o.status}</strong>
                            {o.manual_tx_ref ? ` · Ref: ${o.manual_tx_ref}` : ''}
                          </p>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          {(o.status === 'needs_review' || o.status === 'pending_manual' || o.status === 'pending') && (
                            <button
                              type="button"
                              disabled={!paidPaymentsEnabled || isBusy}
                              onClick={() => requestConfirmPayment(o)}
                              className="min-h-[38px] px-3.5 rounded-lg bg-[var(--vr-success-solid-bg)] text-xs font-semibold text-[var(--vr-success-solid-fg)] hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap vr-control-transition"
                            >
                              {busyAction === `confirm:${o.id}` ? 'Confirming...' : 'Confirm & Issue Tickets'}
                            </button>
                          )}
                          {o.status === 'paid' && o.event_status === 'cancelled' && (
                            <button
                              type="button"
                              disabled={!paidPaymentsEnabled || isBusy}
                              onClick={() => requestRefundPayment(o)}
                              className="min-h-[38px] px-3.5 rounded-lg bg-[var(--vr-error-solid-bg)] text-xs font-semibold text-[var(--vr-error-solid-fg)] hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap vr-control-transition"
                            >
                              {busyAction === `refund:${o.id}` ? 'Refunding...' : 'Process Refund'}
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'payouts' && (
            <div className="rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 space-y-4 vr-color-transition">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-base font-semibold text-[var(--vr-text-primary)]">Host Payouts Ledger (48h Post-Event)</h2>
                {!paidPaymentsEnabled && (
                  <span className="rounded-md border border-[var(--vr-border)] bg-[var(--vr-surface-secondary)] px-2.5 py-1 text-[11px] font-semibold text-[var(--vr-text-secondary)]">
                    Payouts Disabled
                  </span>
                )}
              </div>
              {!paidPaymentsEnabled && (
                <p className="rounded-lg border border-[var(--vr-border)] bg-[var(--vr-surface-secondary)] px-3.5 py-2.5 text-xs text-[var(--vr-text-secondary)]">
                  Host payout settlement controls are disabled until a verified payment provider is enabled.
                </p>
              )}
              {data.payouts.length === 0 ? (
                <p className="text-xs text-[var(--vr-text-muted)]">No payouts due yet.</p>
              ) : (
                <div className="divide-y divide-[var(--vr-divider)]">
                  {data.payouts.map((p) => (
                    <div key={p.id} className="py-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
                      <div className="space-y-1 min-w-0">
                        <p className="text-sm font-semibold text-[var(--vr-text-primary)]">{p.event_title}</p>
                        <p className="text-xs text-[var(--vr-text-secondary)] font-mono-tabular">
                          Host: {p.host_name} ({p.host_mobile}) · Gross {formatMoneyExact(p.gross)} − Listing fee {formatMoneyExact(p.listing_fee)} = <strong>Net {formatMoneyExact(p.net)}</strong>
                        </p>
                      </div>
                      {p.status === 'due' ? (
                        <div className="flex flex-col sm:flex-row flex-wrap gap-2">
                          <input
                            type="text"
                            disabled={!paidPaymentsEnabled || isBusy}
                            value={payoutRefs[p.id] || ''}
                            onChange={(e) => setPayoutRefs((prev) => ({ ...prev, [p.id]: e.target.value }))}
                            placeholder="M-Pesa / EcoCash Payout Ref"
                            className="min-h-[38px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3 text-xs font-mono-tabular text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] disabled:opacity-50"
                          />
                          <button
                            type="button"
                            disabled={!paidPaymentsEnabled || isBusy}
                            onClick={() => requestPayHostPayout(p)}
                            className="min-h-[38px] px-4 rounded-lg bg-[var(--vr-btn-primary-bg)] text-xs font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap vr-control-transition"
                          >
                            {busyAction === `payout:${p.id}` ? 'Processing...' : 'Mark Paid'}
                          </button>
                        </div>
                      ) : (
                        <span className="text-xs font-semibold text-[var(--vr-success-fg)] font-mono-tabular">
                          Paid · {p.paid_reference}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {tab === 'reports' && (
            <div className="space-y-6">
              <div className="rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 space-y-4 vr-color-transition">
                <h2 className="text-base font-semibold text-[var(--vr-text-primary)]">
                  Moderation Reports ({data.reports.length})
                </h2>
                {data.reports.length === 0 ? (
                  <p className="text-xs text-[var(--vr-text-muted)]">No user reports.</p>
                ) : (
                  <div className="divide-y divide-[var(--vr-divider)]">
                    {data.reports.map((r) => (
                      <div key={r.id} className="py-3 flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-[var(--vr-text-primary)]">
                            {r.target_type.toUpperCase()} · {r.reason}
                          </p>
                          <p className="text-xs text-[var(--vr-text-secondary)]">
                            Reported by {r.reporter_name} · Status: {r.status}
                          </p>
                        </div>
                        {r.status === 'open' && (
                          <div className="flex flex-wrap gap-2">
                            {r.target_type === 'comment' && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => requestHideComment(r)}
                                className="min-h-[36px] px-3 rounded-lg bg-[var(--vr-error-solid-bg)] text-xs font-semibold text-[var(--vr-error-solid-fg)] hover:opacity-90 disabled:opacity-50 whitespace-nowrap vr-control-transition"
                              >
                                {busyAction === `hide:${r.id}` ? 'Hiding...' : 'Hide Comment'}
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void resolveReport(r.id)}
                              className="min-h-[36px] px-3 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] text-xs font-semibold text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-elevated)] disabled:opacity-50 whitespace-nowrap vr-control-transition"
                            >
                              {busyAction === `resolve:${r.id}` ? 'Resolving...' : 'Resolve'}
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Users Moderation */}
              <div className="rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 space-y-3 vr-color-transition">
                <h2 className="text-base font-semibold text-[var(--vr-text-primary)]">Accounts</h2>
                <div className="divide-y divide-[var(--vr-divider)]">
                  {data.users.map((u) => (
                    <div key={u.id} className="py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs">
                      <div className="min-w-0">
                        <p className="font-semibold text-[var(--vr-text-primary)]">{u.full_name} ({u.role})</p>
                        <p className="text-[var(--vr-text-muted)] break-all">{u.email} · Host: {u.host_status}</p>
                      </div>
                      {u.role !== 'admin' && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => requestToggleSuspend(u)}
                          className={`min-h-[34px] px-3 rounded-lg border font-semibold disabled:opacity-50 whitespace-nowrap vr-control-transition ${
                            u.is_suspended
                              ? 'border-[var(--vr-success-border)] bg-[var(--vr-success-bg)] text-[var(--vr-success-fg)]'
                              : 'border-[var(--vr-error-border)] bg-[var(--vr-error-bg)] text-[var(--vr-error-fg)]'
                          }`}
                        >
                          {busyAction === `suspend:${u.id}`
                            ? 'Updating...'
                            : u.is_suspended
                              ? 'Unsuspend'
                              : 'Suspend'}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              {/* Admin Audit Log */}
              <div className="rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 space-y-3 vr-color-transition">
                <h2 className="text-base font-semibold text-[var(--vr-text-primary)]">
                  Admin Security &amp; Audit Log ({data.auditLogs?.length ?? 0})
                </h2>
                {!data.auditLogs || data.auditLogs.length === 0 ? (
                  <p className="text-xs text-[var(--vr-text-muted)]">No audit events recorded yet.</p>
                ) : (
                  <div className="divide-y divide-[var(--vr-divider)]">
                    {data.auditLogs.map((log) => (
                      <div key={log.id} className="py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="min-w-0">
                          <span className="font-mono-tabular font-semibold text-[var(--vr-text-primary)]">
                            {log.action}
                          </span>
                          <span className="text-[var(--vr-text-muted)] break-all">
                            {' '}
                            · {log.admin_email || log.admin_id || 'system'}
                            {log.target_type ? ` · ${log.target_type}:${log.target_id}` : ''}
                          </span>
                        </div>
                        <span className="font-mono-tabular text-[var(--vr-text-muted)]">
                          {new Date(log.created_at).toLocaleString()}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'settings' && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
              <form
                onSubmit={(e) => void saveSettings(e)}
                className="rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 sm:p-6 space-y-4 vr-color-transition"
              >
                <h2 className="text-base font-semibold text-[var(--vr-text-primary)]">
                  Platform Fee &amp; Rule Settings (Stored in DB)
                </h2>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">
                      Service Fee Percent (%)
                    </label>
                    <input
                      type="number"
                      disabled={isBusy}
                      value={settingsForm.service_fee_percent || ''}
                      onChange={(e) => setSettingsForm((p) => ({ ...p, service_fee_percent: e.target.value }))}
                      className="w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3 text-sm font-mono-tabular text-[var(--vr-text-primary)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">
                      Min Service Fee (cents, 500 = M5)
                    </label>
                    <input
                      type="number"
                      disabled={isBusy}
                      value={settingsForm.service_fee_min || ''}
                      onChange={(e) => setSettingsForm((p) => ({ ...p, service_fee_min: e.target.value }))}
                      className="w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3 text-sm font-mono-tabular text-[var(--vr-text-primary)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">
                      Listing Fee (cents, 10000 = M100)
                    </label>
                    <input
                      type="number"
                      disabled={isBusy}
                      value={settingsForm.listing_fee || ''}
                      onChange={(e) => setSettingsForm((p) => ({ ...p, listing_fee: e.target.value }))}
                      className="w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3 text-sm font-mono-tabular text-[var(--vr-text-primary)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">
                      7-Day Boost Fee (cents, 15000 = M150)
                    </label>
                    <input
                      type="number"
                      disabled={isBusy}
                      value={settingsForm.boost_fee || ''}
                      onChange={(e) => setSettingsForm((p) => ({ ...p, boost_fee: e.target.value }))}
                      className="w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3 text-sm font-mono-tabular text-[var(--vr-text-primary)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">
                      Reservation Hold (minutes)
                    </label>
                    <input
                      type="number"
                      disabled={isBusy}
                      value={settingsForm.reservation_minutes || ''}
                      onChange={(e) => setSettingsForm((p) => ({ ...p, reservation_minutes: e.target.value }))}
                      className="w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3 text-sm font-mono-tabular text-[var(--vr-text-primary)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1">
                      Payout Hold After Event (hours)
                    </label>
                    <input
                      type="number"
                      disabled={isBusy}
                      value={settingsForm.payout_hold_hours || ''}
                      onChange={(e) => setSettingsForm((p) => ({ ...p, payout_hold_hours: e.target.value }))}
                      className="w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3 text-sm font-mono-tabular text-[var(--vr-text-primary)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
                    />
                  </div>
                </div>
                <button
                  type="submit"
                  disabled={isBusy}
                  className="w-full sm:w-auto min-h-[42px] px-6 rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] active:bg-[var(--vr-btn-primary-pressed)] disabled:opacity-50 vr-control-transition"
                >
                  {busyAction === 'settings' ? 'Saving...' : 'Save Settings'}
                </button>
              </form>

              {data.devSqliteBackupExportEnabled && (
                <form
                  onSubmit={(e) => void handleEncryptedBackupExport(e)}
                  data-testid="admin-backup-export-card"
                  className="rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 sm:p-6 space-y-4 vr-color-transition"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="inline-flex items-center gap-1.5 rounded-md border border-[var(--vr-border)] bg-[var(--vr-surface-secondary)] px-2.5 py-1 text-[11px] font-semibold text-[var(--vr-text-primary)]">
                        <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Temporary Development Export</span>
                      </div>
                      <h2 className="text-base font-semibold text-[var(--vr-text-primary)]">
                        Encrypted SQLite Backup (.db.enc)
                      </h2>
                    </div>
                  </div>

                  <p className="text-xs text-[var(--vr-text-secondary)] leading-relaxed">
                    Generate an RSA-4096 key pair independently on your Windows PC before exporting.
                    Paste only your <strong className="font-semibold text-[var(--vr-text-primary)]">PUBLIC KEY</strong> below and never share or upload your private key.
                  </p>

                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label
                        htmlFor="backup-public-key-pem"
                        className="block text-xs font-medium text-[var(--vr-text-secondary)]"
                      >
                        RSA-4096 Public Key (PEM)
                      </label>
                      <label className="cursor-pointer rounded-md border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-2.5 py-1 text-[11px] font-semibold text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-elevated)] vr-control-transition">
                        Load .pem File
                        <input
                          type="file"
                          accept=".pem,.pub,.txt"
                          disabled={isBusy}
                          onChange={(e) => void handlePublicKeyFileSelect(e)}
                          className="sr-only"
                        />
                      </label>
                    </div>
                    <textarea
                      id="backup-public-key-pem"
                      rows={5}
                      disabled={isBusy}
                      value={backupPublicKeyPem}
                      onChange={(e) => setBackupPublicKeyPem(e.target.value)}
                      placeholder={'-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----'}
                      className="w-full rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] p-3 text-xs font-mono-tabular text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="backup-admin-reauth-password"
                      className="block text-xs font-medium text-[var(--vr-text-secondary)] mb-1"
                    >
                      Re-enter Administrator Password
                    </label>
                    <PasswordInput
                      id="backup-admin-reauth-password"
                      autoComplete="current-password"
                      disabled={isBusy}
                      value={backupPassword}
                      onChange={(e) => setBackupPassword(e.target.value)}
                      placeholder="Required before every encrypted export"
                      toggleSubject="administrator password"
                      toggleTestId="backup-reauth-password-toggle"
                      className="w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3 text-sm text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={isBusy}
                    data-testid="admin-backup-export-submit"
                    className="w-full sm:w-auto min-h-[42px] inline-flex items-center justify-center gap-2 px-5 rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] active:bg-[var(--vr-btn-primary-pressed)] disabled:opacity-50 vr-control-transition"
                  >
                    <Download className="h-4 w-4" aria-hidden="true" />
                    <span>
                      {busyAction === 'backup-export'
                        ? 'Encrypting & Downloading...'
                        : 'Export Encrypted Backup'}
                    </span>
                  </button>

                  {lastBackupSummary && (
                    <div
                      data-testid="admin-backup-export-summary"
                      className="rounded-lg border border-[var(--vr-border)] bg-[var(--vr-surface-secondary)] p-3 space-y-1.5 text-xs"
                    >
                      <p className="font-semibold text-[var(--vr-text-primary)]">
                        Export Checksum &amp; Parity Metadata
                      </p>
                      <p className="font-mono-tabular text-[11px] text-[var(--vr-text-secondary)] break-all">
                        SHA-256: {lastBackupSummary.sha256}
                      </p>
                      <p className="font-mono-tabular text-[11px] text-[var(--vr-text-secondary)] break-all">
                        Tables: {JSON.stringify(lastBackupSummary.tableCounts)}
                      </p>
                    </div>
                  )}
                </form>
              )}
            </div>
          )}
        </>
      )}

      {/* Sensitive Action Confirmation Modal */}
      {confirmDialog && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="admin-confirm-title"
          data-testid="admin-confirm-dialog"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--vr-overlay)] backdrop-blur-xs p-4"
        >
          <div className="w-full max-w-md rounded-xl bg-[var(--vr-surface-elevated)] border border-[var(--vr-border)] p-6 space-y-4">
            <h3 id="admin-confirm-title" className="text-base font-bold text-[var(--vr-text-primary)]">
              {confirmDialog.title}
            </h3>
            <p className="text-sm text-[var(--vr-text-secondary)]">
              {confirmDialog.message}
            </p>
            <div className="flex flex-wrap justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={isBusy}
                onClick={() => setConfirmDialog(null)}
                className="min-h-[38px] px-4 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] text-xs font-semibold text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-primary)] vr-control-transition"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isBusy}
                data-testid="admin-confirm-submit"
                onClick={() => void handleConfirmExecute()}
                className={`min-h-[38px] px-4 rounded-lg text-xs font-semibold disabled:opacity-50 vr-control-transition ${
                  confirmDialog.tone === 'danger' || confirmDialog.tone === 'amber'
                    ? 'bg-[var(--vr-error-solid-bg)] text-[var(--vr-error-solid-fg)] hover:opacity-90'
                    : 'bg-[var(--vr-success-solid-bg)] text-[var(--vr-success-solid-fg)] hover:opacity-90'
                }`}
              >
                {confirmDialog.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Private ID Document Viewer Modal */}
      {idModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--vr-overlay)] backdrop-blur-xs p-4">
          <div className="w-full max-w-lg rounded-xl bg-[var(--vr-surface-elevated)] border border-[var(--vr-border)] p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-[var(--vr-text-primary)]">
                Private ID Document — {idModal.full_name}
              </h3>
              <button
                type="button"
                onClick={() => setIdModal(null)}
                className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-secondary)] vr-control-transition"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            {idModal.id_document_data ? (
              <img
                src={idModal.id_document_data}
                alt={`ID document for ${idModal.full_name}`}
                className="w-full max-h-80 object-contain rounded-lg border border-[var(--vr-border)]"
              />
            ) : (
              <p className="text-sm text-[var(--vr-text-secondary)]">No ID document attached.</p>
            )}
            <button
              type="button"
              onClick={() => setIdModal(null)}
              className="w-full min-h-[42px] rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] vr-control-transition"
            >
              Close
            </button>
          </div>
        </div>
      )}
    </section>
  );
};
