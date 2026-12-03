import React, { useEffect, useState } from 'react';
import { Bell, Mail } from 'lucide-react';
import { apiFetch } from '../lib/api';
import type { EmailOutboxItem, NotificationItem, UserProfile } from '../types';

interface NotificationsViewProps {
  user: UserProfile | null;
  onRequireAuth: () => void;
  onReadAll: () => void;
}

export const NotificationsView: React.FC<NotificationsViewProps> = ({
  user,
  onRequireAuth,
  onReadAll,
}) => {
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [emails, setEmails] = useState<EmailOutboxItem[]>([]);
  const [tab, setTab] = useState<'app' | 'email'>('app');
  const [loading, setLoading] = useState(false);

  const load = async () => {
    if (!user) return;
    setLoading(true);
    try {
      const res = await apiFetch<{ notifications: NotificationItem[]; emails: EmailOutboxItem[] }>('/api/notifications');
      setNotifications(res.notifications);
      setEmails(res.emails);
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [user?.id]);

  const handleReadAll = async () => {
    await apiFetch('/api/notifications/read-all', { method: 'POST' });
    setNotifications((prev) => prev.map((n) => ({ ...n, read_at: n.read_at || new Date().toISOString() })));
    onReadAll();
  };

  if (!user) {
    return (
      <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-6 sm:p-8 text-center space-y-4">
        <Bell className="mx-auto h-10 w-10 text-[var(--vr-accessible-accent-text)]" />
        <h2 className="text-xl font-semibold text-[var(--vr-text-primary)]">Alerts &amp; Reminders</h2>
        <p className="text-sm text-[var(--vr-text-secondary)] max-w-md mx-auto">
          Sign in to receive ticket confirmations, 24-hour event reminders, and host updates.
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
        <h1 className="text-2xl font-bold tracking-tight text-[var(--vr-text-primary)]">Notifications</h1>
        <div className="flex flex-wrap items-center gap-2">
          <div className="vr-color-transition flex items-center gap-1 p-0.5 bg-[var(--vr-surface-secondary)] border border-[var(--vr-border)] rounded-lg">
            <button
              type="button"
              onClick={() => setTab('app')}
              className={`vr-control-transition min-h-[36px] px-3 rounded-md text-xs font-semibold whitespace-nowrap ${
                tab === 'app'
                  ? 'bg-[var(--vr-accent-surface)] text-[var(--vr-accent-surface-text)] border border-[var(--vr-accessible-accent-text)]'
                  : 'border border-transparent text-[var(--vr-text-secondary)] hover:text-[var(--vr-text-primary)]'
              }`}
            >
              In-App ({notifications.length})
            </button>
            <button
              type="button"
              onClick={() => setTab('email')}
              className={`vr-control-transition min-h-[36px] px-3 rounded-md text-xs font-semibold whitespace-nowrap ${
                tab === 'email'
                  ? 'bg-[var(--vr-accent-surface)] text-[var(--vr-accent-surface-text)] border border-[var(--vr-accessible-accent-text)]'
                  : 'border border-transparent text-[var(--vr-text-secondary)] hover:text-[var(--vr-text-primary)]'
              }`}
            >
              Email Log ({emails.length})
            </button>
          </div>

          {notifications.some((n) => !n.read_at) && (
            <button
              type="button"
              onClick={handleReadAll}
              className="min-h-[38px] px-3 text-xs font-semibold text-[var(--vr-accessible-accent-text)] hover:underline whitespace-nowrap"
            >
              Mark all read
            </button>
          )}
        </div>
      </div>

      {loading ? (
        <div className="space-y-3">
          {[1, 2, 3].map((n) => (
            <div key={n} className="h-16 rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] animate-pulse" />
          ))}
        </div>
      ) : tab === 'app' ? (
        notifications.length === 0 ? (
          <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-8 text-center text-sm text-[var(--vr-text-secondary)]">
            No notifications yet.
          </div>
        ) : (
          <div className="vr-color-transition divide-y divide-[var(--vr-divider)] rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)]">
            {notifications.map((n) => (
              <div key={n.id} className="p-4 flex items-start justify-between gap-3">
                <div className="space-y-1 min-w-0">
                  <p className="text-xs font-semibold text-[var(--vr-accessible-accent-text)] capitalize">
                    {n.type.replace('_', ' ')} {!n.read_at ? '· New' : ''}
                  </p>
                  <p className="text-sm text-[var(--vr-text-primary)]">{n.message}</p>
                </div>
                <span className="text-xs text-[var(--vr-text-muted)] shrink-0 font-mono-tabular">
                  {new Date(n.created_at).toLocaleDateString()}
                </span>
              </div>
            ))}
          </div>
        )
      ) : emails.length === 0 ? (
        <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-8 text-center text-sm text-[var(--vr-text-secondary)]">
          No email notifications dispatched yet.
        </div>
      ) : (
        <div className="vr-color-transition divide-y divide-[var(--vr-divider)] rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)]">
          {emails.map((em) => (
            <div key={em.id} className="p-4 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-[var(--vr-text-primary)]">
                  <Mail className="h-4 w-4 text-[var(--vr-text-secondary)] shrink-0" />
                  {em.subject}
                </span>
                <span className="text-xs text-[var(--vr-text-muted)] font-mono-tabular shrink-0">
                  {new Date(em.created_at).toLocaleDateString()}
                </span>
              </div>
              <p className="text-xs text-[var(--vr-text-muted)]">To: {em.recipient_email}</p>
              <p className="text-sm text-[var(--vr-text-secondary)]">{em.body}</p>
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
