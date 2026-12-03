import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Calendar,
  CheckCircle2,
  ExternalLink,
  Flag,
  Heart,
  MapPin,
  Share2,
  Trash2,
  Users,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import { formatEventDate, formatEventTime, formatLsl, t } from '../i18n/en';
import type { EventComment, EventItem, UserProfile } from '../types';

interface EventDetailModalProps {
  eventId: string | null;
  user: UserProfile | null;
  paidPaymentsEnabled?: boolean;
  onClose: () => void;
  onBuy: (event: EventItem) => void;
  onRequireAuth: () => void;
  onChanged: () => void;
}

export const EventDetailModal: React.FC<EventDetailModalProps> = ({
  eventId,
  user,
  paidPaymentsEnabled = false,
  onClose,
  onBuy,
  onRequireAuth,
  onChanged,
}) => {
  const [event, setEvent] = useState<EventItem | null>(null);
  const [loading, setLoading] = useState(false);
  const [commentText, setCommentText] = useState('');
  const [submittingComment, setSubmittingComment] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [reportTarget, setReportTarget] = useState<{ type: 'event' | 'comment'; id: string } | null>(null);
  const [reportReason, setReportReason] = useState('Misleading or spam');
  const [feedback, setFeedback] = useState('');

  const loadDetail = async () => {
    if (!eventId) return;
    setLoading(true);
    try {
      const res = await apiFetch<{ event: EventItem }>(`/api/events/${eventId}`);
      setEvent(res.event);
    } catch {
      setEvent(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (eventId) {
      void loadDetail();
    } else {
      setEvent(null);
    }
  }, [eventId, user?.id]);

  if (!eventId) return null;

  const handleReact = async (type: 'like' | 'going') => {
    if (!user) {
      onRequireAuth();
      return;
    }
    if (!event) return;
    try {
      const res = await apiFetch<{ active: boolean; like_count: number; going_count: number }>(
        `/api/events/${event.id}/react`,
        {
          method: 'POST',
          body: JSON.stringify({ type }),
        }
      );
      setEvent({
        ...event,
        like_count: res.like_count,
        going_count: res.going_count,
        viewer_liked: type === 'like' ? res.active : event.viewer_liked,
        viewer_going: type === 'going' ? res.active : event.viewer_going,
      });
      onChanged();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Unable to react.');
    }
  };

  const handlePostComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) {
      onRequireAuth();
      return;
    }
    if (!event || !commentText.trim()) return;
    setSubmittingComment(true);
    try {
      const res = await apiFetch<{ comment: EventComment }>(`/api/events/${event.id}/comments`, {
        method: 'POST',
        body: JSON.stringify({ text: commentText.trim() }),
      });
      setEvent({
        ...event,
        comments: [res.comment, ...(event.comments || [])],
      });
      setCommentText('');
      onChanged();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Unable to post comment.');
    } finally {
      setSubmittingComment(false);
    }
  };

  const handleDeleteComment = async (commentId: string) => {
    if (!event) return;
    try {
      await apiFetch(`/api/comments/${commentId}`, { method: 'DELETE' });
      setEvent({
        ...event,
        comments: (event.comments || []).filter((c) => c.id !== commentId),
      });
      onChanged();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Unable to remove comment.');
    }
  };

  const handleSubmitReport = async () => {
    if (!user) {
      onRequireAuth();
      return;
    }
    if (!reportTarget) return;
    try {
      await apiFetch('/api/reports', {
        method: 'POST',
        body: JSON.stringify({
          targetType: reportTarget.type,
          targetId: reportTarget.id,
          reason: reportReason,
        }),
      });
      setReportTarget(null);
      setFeedback('Report submitted to VibesRidge moderators.');
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Unable to submit report.');
    }
  };

  const shareUrl = `${window.location.origin}/?event=${event?.id ?? ''}`;
  const whatsappHref = event
    ? `https://wa.me/?text=${encodeURIComponent(`${event.title} — ${formatEventDate(event.starts_at)} at ${event.venue_name}, ${event.town}. Book on VibesRidge: ${shareUrl}`)}`
    : '#';

  const soldOutAll = event ? event.ticket_types.every((tt) => tt.remaining <= 0) : false;
  const hasFreeTier = event ? event.ticket_types.some((tt) => tt.price_lsl === 0 && tt.remaining > 0) : false;
  const buyBlocked = soldOutAll || (!hasFreeTier && !paidPaymentsEnabled);

  return (
    <div className="vr-color-transition fixed inset-0 z-40 overflow-y-auto bg-[var(--vr-page-bg)]">
      {/* Themed Sticky Top Bar */}
      <div className="vr-color-transition sticky top-0 z-20 flex items-center justify-between gap-2 bg-[var(--vr-nav-bg)]/90 backdrop-blur-md text-[var(--vr-text-primary)] border-b border-[var(--vr-border)] px-3 sm:px-6 py-2">
        <button
          type="button"
          onClick={onClose}
          className="vr-control-transition inline-flex min-h-[40px] items-center gap-2 rounded-lg px-2 text-sm font-semibold text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-secondary)] shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)]"
        >
          <ArrowLeft className="h-4 w-4" />
          <span>Back</span>
        </button>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <a
            href={whatsappHref}
            target="_blank"
            rel="noopener noreferrer"
            className="vr-control-transition inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-primary)] px-2.5 sm:px-3 text-xs font-medium text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-secondary)] whitespace-nowrap"
          >
            <Share2 className="h-3.5 w-3.5" />
            <span>WhatsApp</span>
          </a>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(shareUrl);
              setCopiedLink(true);
              setTimeout(() => setCopiedLink(false), 2000);
            }}
            className="vr-control-transition min-h-[38px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-primary)] px-2.5 sm:px-3 text-xs font-medium text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-secondary)] whitespace-nowrap"
          >
            {copiedLink ? 'Copied' : 'Copy Link'}
          </button>
          {event && (
            <button
              type="button"
              onClick={() => {
                if (!user) return onRequireAuth();
                setReportTarget({ type: 'event', id: event.id });
              }}
              aria-label="Report event"
              className="vr-control-transition min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-primary)] text-[var(--vr-text-secondary)] hover:border-[var(--vr-error-fg)] hover:text-[var(--vr-error-fg)]"
            >
              <Flag className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      <div className="mx-auto max-w-5xl px-3 sm:px-6 py-5 sm:py-6 pb-28">
        {loading || !event ? (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 sm:gap-8 animate-pulse">
            <div className="lg:col-span-5 aspect-[3/4] rounded-xl bg-[var(--vr-surface-secondary)] border border-[var(--vr-border)]" />
            <div className="lg:col-span-7 space-y-4">
              <div className="h-8 w-2/3 rounded bg-[var(--vr-divider)]" />
              <div className="h-4 w-1/2 rounded bg-[var(--vr-divider)]" />
              <div className="h-32 w-full rounded-xl bg-[var(--vr-divider)]" />
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 sm:gap-8 items-start">
            {/* Large Poster */}
            <div className="lg:col-span-5 overflow-hidden rounded-xl border border-[var(--vr-border)] bg-[var(--vr-surface-secondary)]">
              <img
                src={event.poster_url}
                alt={event.title}
                referrerPolicy="no-referrer"
                className="w-full aspect-[3/4] object-cover"
              />
            </div>

            {/* Event Information & Tickets */}
            <div className="lg:col-span-7 space-y-5 min-w-0">
              <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 sm:p-6 space-y-4">
                <p className="text-xs font-semibold uppercase tracking-wider text-[var(--vr-accessible-accent-text)]">
                  {event.category} · {event.town}
                </p>
                <h1 className="text-2xl md:text-3xl font-bold tracking-tight text-[var(--vr-text-primary)]">
                  {event.title}
                </h1>

                <div className="flex flex-wrap items-center gap-2 text-sm text-[var(--vr-text-secondary)]">
                  <span>Hosted by <strong className="text-[var(--vr-text-primary)]">{event.host_business_name || event.host_name}</strong></span>
                  {event.host_verified && (
                    <span className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--vr-success-fg)]">
                      <CheckCircle2 className="h-4 w-4" />
                      Verified Host
                    </span>
                  )}
                </div>

                <div className="space-y-2 pt-2 text-sm text-[var(--vr-text-secondary)]">
                  <div className="flex items-center gap-2.5">
                    <Calendar className="h-4 w-4 text-[var(--vr-text-primary)] shrink-0" />
                    <span>
                      {formatEventDate(event.starts_at)} · {formatEventTime(event.starts_at)} – {formatEventTime(event.ends_at)}
                    </span>
                  </div>
                  <div className="flex items-center gap-2.5 flex-wrap">
                    <MapPin className="h-4 w-4 text-[var(--vr-text-primary)] shrink-0" />
                    <span>{event.venue_name}, {event.town}</span>
                    {event.maps_url && (
                      <a
                        href={event.maps_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--vr-accessible-accent-text)] underline"
                      >
                        Open Map <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </div>
                </div>

                <p className="text-sm leading-relaxed text-[var(--vr-text-secondary)] pt-2">
                  {event.description}
                </p>

                {/* Reactions */}
                <div className="flex flex-wrap items-center gap-2.5 sm:gap-3 pt-2">
                  <button
                    type="button"
                    aria-pressed={Boolean(event.viewer_liked)}
                    onClick={() => handleReact('like')}
                    className={`vr-control-transition min-h-[42px] inline-flex items-center gap-2 rounded-lg border px-4 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] ${
                      event.viewer_liked
                        ? 'border-[var(--vr-accessible-accent-text)] bg-[var(--vr-accent-surface)] text-[var(--vr-accent-surface-text)] font-semibold'
                        : 'border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] text-[var(--vr-text-primary)] hover:border-[var(--vr-focus-ring)]'
                    }`}
                  >
                    <Heart className={`h-4 w-4 ${event.viewer_liked ? 'fill-current' : ''}`} />
                    Like · <span className="font-mono-tabular">{event.like_count}</span>
                  </button>

                  <button
                    type="button"
                    aria-pressed={Boolean(event.viewer_going)}
                    onClick={() => handleReact('going')}
                    className={`vr-control-transition min-h-[42px] inline-flex items-center gap-2 rounded-lg border px-4 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] ${
                      event.viewer_going
                        ? 'border-[var(--vr-accessible-accent-text)] bg-[var(--vr-accent-surface)] text-[var(--vr-accent-surface-text)] font-semibold'
                        : 'border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] text-[var(--vr-text-primary)] hover:border-[var(--vr-focus-ring)]'
                    }`}
                  >
                    <Users className="h-4 w-4" />
                    Going · <span className="font-mono-tabular">{event.going_count}</span>
                  </button>
                </div>
              </div>

              {/* Ticket Types & Primary Buy CTA */}
              <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 sm:p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-lg font-semibold text-[var(--vr-text-primary)]">Tickets</h2>
                  <span className="text-xs text-[var(--vr-text-secondary)]">
                    Re-entry: {event.reentry_allowed ? 'Allowed (with wristband/stamp)' : 'Single entry only'}
                  </span>
                </div>

                <div className="divide-y divide-[var(--vr-divider)]">
                  {event.ticket_types.map((tt) => (
                    <div key={tt.id} className="flex items-center justify-between py-3 gap-4">
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-[var(--vr-text-primary)]">{tt.name}</p>
                        <p className="text-xs text-[var(--vr-text-secondary)] font-mono-tabular">
                          {tt.remaining > 0 ? `${tt.remaining} remaining` : 'Sold out'}
                        </p>
                      </div>
                      <span className="font-mono-tabular text-base font-semibold text-[var(--vr-text-primary)] shrink-0">
                        {formatLsl(tt.price_lsl)}
                      </span>
                    </div>
                  ))}
                </div>

                <p className="text-xs text-[var(--vr-text-secondary)]">{event.refund_policy}</p>

                {!hasFreeTier && !paidPaymentsEnabled && !soldOutAll && (
                  <p className="rounded-lg border border-[var(--vr-border)] bg-[var(--vr-surface-secondary)] px-3.5 py-2.5 text-xs font-medium text-[var(--vr-text-secondary)]">
                    Paid ticket checkout is paused until a verified mobile money provider is configured.
                  </p>
                )}

                <button
                  type="button"
                  disabled={buyBlocked}
                  onClick={() => onBuy(event)}
                  className="vr-control-transition w-full min-h-[46px] rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] active:bg-[var(--vr-btn-primary-pressed)] disabled:bg-[var(--vr-btn-disabled-bg)] disabled:text-[var(--vr-btn-disabled-fg)] disabled:border disabled:border-[var(--vr-border)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)]"
                >
                  {soldOutAll
                    ? t.feed.soldOut
                    : hasFreeTier
                      ? t.feed.getFreePass
                      : paidPaymentsEnabled
                        ? t.feed.buyTicket
                        : t.feed.paymentsPaused}
                </button>
              </div>

              {/* Comments Section */}
              <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-5 sm:p-6 space-y-4">
                <h2 className="text-lg font-semibold text-[var(--vr-text-primary)]">
                  Discussion ({event.comments?.length || 0})
                </h2>

                {feedback && (
                  <p className="rounded-lg border border-[var(--vr-success-border)] bg-[var(--vr-success-bg)] px-3.5 py-2 text-xs font-medium text-[var(--vr-success-fg)]">
                    {feedback}
                  </p>
                )}

                <form onSubmit={handlePostComment} className="flex flex-col sm:flex-row gap-2.5">
                  <input
                    type="text"
                    maxLength={500}
                    value={commentText}
                    onChange={(e) => setCommentText(e.target.value)}
                    placeholder={user ? 'Ask the host a question (max 500 chars)...' : 'Sign in to post a comment...'}
                    className="vr-control-transition flex-1 min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3.5 text-sm text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={submittingComment}
                    className="vr-control-transition min-h-[42px] px-5 rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] disabled:opacity-60 whitespace-nowrap"
                  >
                    {submittingComment ? 'Posting...' : 'Post'}
                  </button>
                </form>

                <div className="divide-y divide-[var(--vr-divider)]">
                  {(event.comments || []).length === 0 ? (
                    <p className="py-4 text-sm text-[var(--vr-text-secondary)]">
                      No comments yet. Be the first to ask about this event.
                    </p>
                  ) : (
                    (event.comments || []).map((c) => {
                      const canDelete = user && (user.role === 'admin' || user.id === event.host_id || user.id === c.user_id);
                      return (
                        <div key={c.id} className="py-3.5 flex items-start justify-between gap-3">
                          <div className="space-y-1 min-w-0">
                            <div className="flex flex-wrap items-center gap-2 text-xs">
                              <span className="font-semibold text-[var(--vr-text-primary)]">{c.author_name}</span>
                              {c.user_id === event.host_id && (
                                <span className="font-semibold text-[var(--vr-accessible-accent-text)]">· Host</span>
                              )}
                              <span className="text-[var(--vr-text-muted)]">
                                · {new Date(c.created_at).toLocaleDateString()}
                              </span>
                            </div>
                            <p className="text-sm text-[var(--vr-text-secondary)] break-words">{c.text}</p>
                          </div>

                          <div className="flex items-center gap-1 shrink-0">
                            {canDelete && (
                              <button
                                type="button"
                                onClick={() => handleDeleteComment(c.id)}
                                aria-label="Delete comment"
                                className="vr-control-transition min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg text-[var(--vr-text-muted)] hover:text-[var(--vr-error-fg)] hover:bg-[var(--vr-error-bg)]"
                              >
                                <Trash2 className="h-4 w-4" />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                if (!user) return onRequireAuth();
                                setReportTarget({ type: 'comment', id: c.id });
                              }}
                              aria-label="Report comment"
                              className="vr-control-transition min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg text-[var(--vr-text-muted)] hover:text-[var(--vr-error-fg)] hover:bg-[var(--vr-error-bg)]"
                            >
                              <Flag className="h-4 w-4" />
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Report Modal */}
      {reportTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--vr-overlay)] backdrop-blur-xs p-4">
          <div className="vr-color-transition w-full max-w-sm rounded-xl bg-[var(--vr-surface-elevated)] p-6 border border-[var(--vr-border)] space-y-4">
            <h3 className="text-lg font-semibold text-[var(--vr-text-primary)]">
              Report {reportTarget.type === 'event' ? 'Event' : 'Comment'}
            </h3>
            <select
              value={reportReason}
              onChange={(e) => setReportReason(e.target.value)}
              className="w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3 text-sm text-[var(--vr-text-primary)]"
            >
              <option value="Misleading or spam">Misleading or spam</option>
              <option value="Suspected scam or duplicate event">Suspected scam or duplicate event</option>
              <option value="Abusive or inappropriate content">Abusive or inappropriate content</option>
            </select>
            <div className="flex flex-col sm:flex-row gap-2.5 sm:gap-3">
              <button
                type="button"
                onClick={() => setReportTarget(null)}
                className="vr-control-transition flex-1 min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-primary)] text-sm font-medium text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-secondary)]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSubmitReport}
                className="vr-control-transition flex-1 min-h-[42px] rounded-lg bg-[var(--vr-error-solid-bg)] text-sm font-semibold text-[var(--vr-error-solid-fg)] hover:opacity-90"
              >
                Submit Report
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
