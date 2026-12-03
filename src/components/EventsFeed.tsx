import React from 'react';
import { CheckCircle2, Heart, MessageCircle, Search, SlidersHorizontal, Users } from 'lucide-react';
import {
  EVENT_CATEGORIES,
  LESOTHO_TOWNS,
  formatEventDate,
  formatEventTime,
  formatLsl,
  t,
} from '../i18n/en';
import type { EventItem } from '../types';

interface EventsFeedProps {
  events: EventItem[];
  loading: boolean;
  paidPaymentsEnabled?: boolean;
  search: string;
  onSearchChange: (v: string) => void;
  dateFilter: string;
  onDateFilterChange: (v: string) => void;
  category: string;
  onCategoryChange: (v: string) => void;
  town: string;
  onTownChange: (v: string) => void;
  onSelectEvent: (ev: EventItem) => void;
  onBuyEvent: (ev: EventItem) => void;
}

export const EventsFeed: React.FC<EventsFeedProps> = ({
  events,
  loading,
  paidPaymentsEnabled = false,
  search,
  onSearchChange,
  dateFilter,
  onDateFilterChange,
  category,
  onCategoryChange,
  town,
  onTownChange,
  onSelectEvent,
  onBuyEvent,
}) => {
  const dateOptions = [
    { key: '', label: t.feed.allDates },
    { key: 'today', label: t.feed.today },
    { key: 'weekend', label: t.feed.weekend },
    { key: 'month', label: t.feed.month },
  ];

  const hasFilters = Boolean(search || dateFilter || category !== 'All' || town !== 'All');

  return (
    <section className="space-y-6">
      {/* Search & Filter Toolbar */}
      <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-3.5 sm:p-4 space-y-3">
        <div className="flex flex-col md:flex-row gap-3">
          <div className="relative flex-1 min-w-0">
            <Search className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--vr-text-muted)]" />
            <input
              type="search"
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder={t.feed.searchPlaceholder}
              className="vr-control-transition w-full min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] pl-10 pr-4 text-sm text-[var(--vr-text-primary)] placeholder:text-[var(--vr-text-muted)] focus:border-[var(--vr-focus-ring)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)]"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 md:w-80 shrink-0">
            <select
              aria-label="Filter by category"
              value={category}
              onChange={(e) => onCategoryChange(e.target.value)}
              className="vr-control-transition min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3 text-sm text-[var(--vr-text-primary)] focus:border-[var(--vr-focus-ring)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)]"
            >
              {EVENT_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {c === 'All' ? 'All Categories' : c}
                </option>
              ))}
            </select>

            <select
              aria-label="Filter by town or district"
              value={town}
              onChange={(e) => onTownChange(e.target.value)}
              className="vr-control-transition min-h-[42px] rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-secondary)] px-3 text-sm text-[var(--vr-text-primary)] focus:border-[var(--vr-focus-ring)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)]"
            >
              {LESOTHO_TOWNS.map((tw) => (
                <option key={tw} value={tw}>
                  {tw === 'All' ? 'All Towns' : tw}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Segmented Date Filter Controls */}
        <div className="flex items-center gap-2 overflow-x-auto pb-0.5">
          <SlidersHorizontal className="h-4 w-4 text-[var(--vr-text-muted)] shrink-0 mr-1" />
          <div className="vr-color-transition inline-flex items-center gap-1 rounded-lg border border-[var(--vr-border)] bg-[var(--vr-surface-secondary)] p-0.5 shrink-0">
            {dateOptions.map((opt) => {
              const active = dateFilter === opt.key;
              return (
                <button
                  key={opt.label}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onDateFilterChange(opt.key)}
                  className={`vr-control-transition min-h-[36px] px-3.5 py-1 rounded-md text-xs whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] ${
                    active
                      ? 'bg-[var(--vr-accent-surface)] text-[var(--vr-accent-surface-text)] border border-[var(--vr-accessible-accent-text)] font-semibold'
                      : 'border border-transparent text-[var(--vr-text-secondary)] hover:text-[var(--vr-text-primary)] font-medium'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
          {hasFilters && (
            <button
              type="button"
              onClick={() => {
                onSearchChange('');
                onDateFilterChange('');
                onCategoryChange('All');
                onTownChange('All');
              }}
              className="vr-control-transition min-h-[38px] px-3 text-xs font-medium text-[var(--vr-text-secondary)] hover:text-[var(--vr-text-primary)] hover:underline whitespace-nowrap shrink-0 ml-auto"
            >
              {t.feed.clearFilters}
            </button>
          )}
        </div>
      </div>

      {/* Skeleton Loader */}
      {loading && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
          {[1, 2, 3, 4, 5, 6].map((n) => (
            <div
              key={n}
              className="overflow-hidden rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] animate-pulse"
            >
              <div className="aspect-[3/4] bg-[var(--vr-surface-secondary)]" />
              <div className="p-4 space-y-3">
                <div className="h-4 w-3/4 rounded bg-[var(--vr-divider)]" />
                <div className="h-3 w-1/2 rounded bg-[var(--vr-divider)]" />
                <div className="h-10 w-full rounded-lg bg-[var(--vr-divider)]" />
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Empty State */}
      {!loading && events.length === 0 && (
        <div className="vr-color-transition rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-8 sm:p-10 text-center">
          <p className="text-base font-medium text-[var(--vr-text-primary)]">{t.feed.noEvents}</p>
          {hasFilters && (
            <button
              type="button"
              onClick={() => {
                onSearchChange('');
                onDateFilterChange('');
                onCategoryChange('All');
                onTownChange('All');
              }}
              className="vr-control-transition mt-4 w-full sm:w-auto min-h-[42px] px-5 rounded-lg bg-[var(--vr-btn-primary-bg)] text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)]"
            >
              {t.feed.clearFilters}
            </button>
          )}
        </div>
      )}

      {/* Poster-First Hairline Card Grid */}
      {!loading && events.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
          {events.map((ev) => {
            const isSoldOut = ev.remaining_total <= 0;
            const isFree = ev.lowest_price_lsl === 0;
            const buyDisabled = isSoldOut || (!isFree && !paidPaymentsEnabled);
            return (
              <article
                key={ev.id}
                className="vr-color-transition group flex flex-col overflow-hidden rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] hover:border-[var(--vr-input-border)]"
              >
                {/* Full-bleed 3:4 Poster */}
                <button
                  type="button"
                  onClick={() => onSelectEvent(ev)}
                  className="relative aspect-[3/4] w-full overflow-hidden bg-[var(--vr-surface-secondary)] border-b border-[var(--vr-border)] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)]"
                >
                  <img
                    src={ev.poster_url}
                    alt={ev.title}
                    referrerPolicy="no-referrer"
                    className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.02]"
                  />
                  <div className="pointer-events-none absolute inset-x-0 bottom-0 h-28 bg-gradient-to-t from-black/85 via-black/40 to-transparent" />
                  <div className="absolute bottom-3 left-4 right-4 flex items-end justify-between gap-2 text-white">
                    <span className="text-xs font-medium tracking-wide text-neutral-200 truncate">
                      {ev.category} · {ev.town}
                    </span>
                    <span className="font-mono-tabular text-sm font-bold text-white shrink-0">
                      {isFree ? t.feed.free : `From ${formatLsl(ev.lowest_price_lsl)}`}
                    </span>
                  </div>
                </button>

                {/* Clean Metadata & Single Primary CTA */}
                <div className="flex flex-1 flex-col justify-between p-4 gap-4">
                  <div className="space-y-1.5 min-w-0">
                    {ev.is_boosted && (
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--vr-accessible-accent-text)]">
                        {t.feed.featured}
                      </p>
                    )}

                    <button
                      type="button"
                      onClick={() => onSelectEvent(ev)}
                      className="text-left w-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] rounded"
                    >
                      <h3 className="vr-control-transition text-lg font-semibold leading-snug tracking-tight text-[var(--vr-text-primary)] line-clamp-2 group-hover:text-[var(--vr-accessible-accent-text)]">
                        {ev.title}
                      </h3>
                    </button>

                    <p className="text-xs text-[var(--vr-text-secondary)]">
                      {formatEventDate(ev.starts_at)} · {formatEventTime(ev.starts_at)} · {ev.venue_name}
                    </p>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-[var(--vr-text-muted)]">
                      <span className="inline-flex items-center gap-1 min-w-0 max-w-[60%]">
                        <span className="truncate">{ev.host_business_name || ev.host_name}</span>
                        {ev.host_verified && (
                          <CheckCircle2 className="h-3.5 w-3.5 text-[var(--vr-success-fg)] shrink-0" aria-label="Verified host" />
                        )}
                      </span>
                      <span className="inline-flex items-center gap-3 font-mono-tabular shrink-0">
                        <span className="inline-flex items-center gap-1">
                          <Heart className="h-3.5 w-3.5" />
                          {ev.like_count}
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <Users className="h-3.5 w-3.5" />
                          {ev.going_count}
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <MessageCircle className="h-3.5 w-3.5" />
                          {ev.comment_count}
                        </span>
                      </span>
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={buyDisabled}
                    onClick={() => (buyDisabled ? onSelectEvent(ev) : onBuyEvent(ev))}
                    className={`vr-control-transition w-full min-h-[42px] rounded-lg px-4 py-2 text-sm font-semibold whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] ${
                      buyDisabled
                        ? 'bg-[var(--vr-btn-disabled-bg)] border border-[var(--vr-border)] text-[var(--vr-btn-disabled-fg)] cursor-not-allowed'
                        : 'bg-[var(--vr-btn-primary-bg)] text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] active:bg-[var(--vr-btn-primary-pressed)]'
                    }`}
                  >
                    {isSoldOut
                      ? t.feed.soldOut
                      : isFree
                        ? t.feed.getFreePass
                        : paidPaymentsEnabled
                          ? t.feed.buyTicket
                          : t.feed.paymentsPaused}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
};
