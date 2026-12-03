import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  Bell,
  CalendarDays,
  CreditCard,
  LogOut,
  Monitor,
  Moon,
  PlusCircle,
  Sun,
  Ticket,
  User,
} from 'lucide-react';
import { AdminPanel } from './components/AdminPanel';
import { AuthSheet } from './components/AuthSheet';
import { CheckoutModal } from './components/CheckoutModal';
import { EventDetailModal } from './components/EventDetailModal';
import { EventsFeed } from './components/EventsFeed';
import { GateScanner } from './components/GateScanner';
import { HostWorkspace } from './components/HostWorkspace';
import { LegalModal, type LegalDocType } from './components/LegalModal';
import { NotificationsView } from './components/NotificationsView';
import { OfflineIndicator } from './components/OfflineIndicator';
import { PaymentsHistory } from './components/PaymentsHistory';
import { ProfileView } from './components/ProfileView';
import { PWAInstallButton } from './components/PWAInstallButton';
import { ResetPasswordModal } from './components/ResetPasswordModal';
import { TicketsWallet } from './components/TicketsWallet';
import { t } from './i18n/en';
import { apiFetch, setAuthToken } from './lib/api';
import { useTheme } from './theme/ThemeProvider';
import type { EventItem, PublicCapabilities, UserProfile } from './types';

type ActiveScreen = 'events' | 'tickets' | 'payments' | 'host' | 'gate' | 'notifications' | 'profile' | 'admin';

export default function App() {
  const [screen, setScreen] = useState<ActiveScreen>('events');
  const [gateEventCode, setGateEventCode] = useState('');
  const [user, setUser] = useState<UserProfile | null>(null);
  const [authHydrating, setAuthHydrating] = useState(true);
  const { appearanceMode, setAppearanceMode } = useTheme();

  // Feed state
  const [events, setEvents] = useState<EventItem[]>([]);
  const [loadingEvents, setLoadingEvents] = useState(true);
  const [search, setSearch] = useState('');
  const [dateFilter, setDateFilter] = useState('');
  const [category, setCategory] = useState('All');
  const [town, setTown] = useState('All');

  // Settings & modals
  const [settings, setSettings] = useState<Record<string, number>>({
    service_fee_percent: 8,
    service_fee_min: 500,
    listing_fee: 10000,
    boost_fee: 15000,
  });
  const [capabilities, setCapabilities] = useState<PublicCapabilities>({
    paidPaymentsEnabled: false,
    demoMode: false,
    mockSimulationEnabled: false,
  });
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [checkoutEvent, setCheckoutEvent] = useState<EventItem | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [authMode, setAuthMode] = useState<'login' | 'register' | 'admin'>('login');
  const [resetPasswordToken, setResetPasswordToken] = useState<string | null>(null);
  const [legalDoc, setLegalDoc] = useState<LegalDocType | null>(null);
  const [unreadCount, setUnreadCount] = useState(0);

  // Handle initial route paths like /gate/MALUTI26, /?event=..., or /#reset-password?token=...
  useEffect(() => {
    const path = window.location.pathname;
    if (path.startsWith('/gate/')) {
      const code = path.slice(6).split('/')[0]?.toUpperCase() || '';
      setGateEventCode(code);
      setScreen('gate');
    }
    const params = new URLSearchParams(window.location.search);
    const evParam = params.get('event');
    if (evParam) {
      setSelectedEventId(evParam);
    }

    let extractedResetToken = params.get('resetToken');
    const hash = window.location.hash || '';
    if (!extractedResetToken && hash.startsWith('#reset-password')) {
      const qIndex = hash.indexOf('?');
      if (qIndex >= 0) {
        const hashParams = new URLSearchParams(hash.slice(qIndex + 1));
        extractedResetToken = hashParams.get('token');
      }
    }

    if (extractedResetToken && extractedResetToken.trim()) {
      setResetPasswordToken(extractedResetToken.trim());
      params.delete('resetToken');
      const nextSearch = params.toString();
      window.history.replaceState(
        null,
        '',
        `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}`
      );
    }
  }, []);

  const loadSettings = useCallback(() => {
    apiFetch<{ settings: Record<string, number>; capabilities?: PublicCapabilities }>('/api/settings/public')
      .then((res) => {
        setSettings(res.settings);
        if (res.capabilities) {
          setCapabilities(res.capabilities);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    let active = true;
    apiFetch<{ user: UserProfile | null }>('/api/auth/me')
      .then((res) => {
        if (!active) return;
        if (res.user) {
          setUser(res.user);
        } else {
          setAuthToken(null);
          setUser(null);
        }
      })
      .catch(() => {
        if (!active) return;
        setAuthToken(null);
      })
      .finally(() => {
        if (active) setAuthHydrating(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const loadEvents = useCallback(async () => {
    setLoadingEvents(true);
    try {
      const params = new URLSearchParams();
      if (search.trim()) params.set('q', search.trim());
      if (dateFilter) params.set('date', dateFilter);
      if (category !== 'All') params.set('category', category);
      if (town !== 'All') params.set('town', town);
      const res = await apiFetch<{ events: EventItem[] }>(`/api/events?${params.toString()}`);
      setEvents(res.events);
    } catch {
      // keep previous list if offline
    } finally {
      setLoadingEvents(false);
    }
  }, [search, dateFilter, category, town]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadEvents();
    }, 150);
    return () => clearTimeout(timer);
  }, [loadEvents]);

  useEffect(() => {
    if (!user) {
      setUnreadCount(0);
      return;
    }
    apiFetch<{ notifications: Array<{ read_at: string | null }> }>('/api/notifications')
      .then((res) => setUnreadCount(res.notifications.filter((n) => !n.read_at).length))
      .catch(() => {});
  }, [user?.id]);

  const openAuth = (mode: 'login' | 'register' | 'admin' = 'login') => {
    setAuthMode(mode);
    setAuthOpen(true);
  };

  const handleLogout = useCallback(async () => {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // Clear local session state even if server session already expired
    } finally {
      setAuthToken(null);
      setUser(null);
      setUnreadCount(0);
      setScreen('events');
    }
  }, []);

  const handleStartBuy = (ev: EventItem) => {
    if (!user) {
      openAuth('login');
      return;
    }
    setSelectedEventId(null);
    setCheckoutEvent(ev);
  };

  const desktopNavItems: Array<{ key: ActiveScreen; label: string }> = [
    { key: 'events', label: t.nav.events },
    { key: 'tickets', label: t.nav.tickets },
    { key: 'payments', label: t.nav.payments },
    { key: 'host', label: t.nav.host },
    { key: 'gate', label: t.nav.gate },
  ];

  const primaryActionLabel = user
    ? user.role === 'admin'
      ? 'Admin Panel'
      : user.host_status === 'approved'
        ? 'Create Event'
        : t.nav.profile
    : t.auth.signIn;

  const handlePrimaryTopBarAction = () => {
    if (!user) {
      openAuth('login');
    } else if (user.role === 'admin') {
      setScreen('admin');
    } else if (user.host_status === 'approved') {
      setScreen('host');
    } else {
      setScreen('profile');
    }
  };

  const heroStats = useMemo(() => {
    const uniqueTowns = new Set(events.map((e) => e.town).filter(Boolean));
    const uniqueVerifiedHosts = new Set(
      events.filter((e) => e.host_verified).map((e) => e.host_id)
    );
    return {
      eventsCount: events.length,
      townsCount: uniqueTowns.size,
      verifiedHostsCount: uniqueVerifiedHosts.size,
    };
  }, [events]);

  return (
    <div className="min-h-screen flex flex-col overflow-x-hidden bg-[var(--vr-page-bg)] text-[var(--vr-text-primary)] vr-color-transition">
      {/* Top Navigation Bar */}
      <header className="sticky top-0 z-30 h-14 bg-[var(--vr-nav-bg)] border-b border-[var(--vr-border)] text-[var(--vr-text-primary)] vr-color-transition">
        <div className="mx-auto flex h-full max-w-7xl items-center justify-between gap-2 sm:gap-4 lg:gap-8 px-3 sm:px-6">
          {/* Zone 1: VibesRidge VR monogram and wordmark */}
          <button
            type="button"
            onClick={() => setScreen('events')}
            aria-label={t.appName}
            className="group inline-flex min-h-[40px] items-center gap-2 sm:gap-2.5 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] rounded-lg py-1"
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 62 40"
              className="h-5 w-8 sm:h-6 sm:w-9 shrink-0 transition-transform duration-200 group-hover:scale-105 text-[var(--vr-brand-primary)] vr-color-transition"
              fill="none"
            >
              <path
                fillRule="evenodd"
                clipRule="evenodd"
                fill="currentColor"
                d="M6 6 H11.2 L20 23.6 L28.8 6 H45 C53.5 6 56 10.6 56 14.9 C56 18.8 53.2 22.8 45.8 23.5 L54.8 34 H48.6 L39.2 23.8 H25.1 L20 34 Z M31.675 10.65 L27.425 19.15 H44.2 C49.5 19.15 51.3 17.1 51.3 14.9 C51.3 12.6 49.5 10.65 44.2 10.65 Z"
              />
            </svg>
            <span className="font-display text-[19px] sm:text-[21px] leading-none font-extrabold tracking-[-0.03em] text-[var(--vr-brand-primary)] vr-color-transition">
              Vibes<span className="text-[var(--vr-accessible-accent-text)] font-bold vr-color-transition">Ridge</span>
            </span>
          </button>

          {/* Zone 2: 5 clean single-line text nav links (Tablet/Desktop) */}
          <nav className="hidden md:flex items-center gap-5 lg:gap-7 text-sm font-medium text-[var(--vr-text-secondary)]">
            {desktopNavItems.map((item) => {
              const active = screen === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => setScreen(item.key)}
                  aria-current={active ? 'page' : undefined}
                  className={`relative inline-flex h-14 items-center px-0.5 vr-control-transition whitespace-nowrap shrink-0 hover:text-[var(--vr-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] rounded-xs ${
                    active ? 'text-[var(--vr-text-primary)] font-semibold' : ''
                  }`}
                >
                  {item.label}
                  {active && (
                    <span
                      aria-hidden="true"
                      className="absolute inset-x-0 bottom-0 h-[2px] bg-[var(--vr-nav-active)] vr-color-transition"
                    />
                  )}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: Integrated Primary Action / Sign In + Alerts */}
          <div className="flex items-center gap-2 shrink-0">
            <div className="hidden lg:block">
              <PWAInstallButton />
            </div>

            {user && (
              <button
                type="button"
                onClick={() => setScreen('notifications')}
                aria-label="Notifications"
                className="relative min-h-[38px] min-w-[38px] hidden md:flex items-center justify-center rounded-lg border border-transparent text-[var(--vr-text-secondary)] hover:border-[var(--vr-border)] hover:bg-[var(--vr-surface-secondary)] hover:text-[var(--vr-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] vr-control-transition"
              >
                <Bell className="h-4 w-4" />
                {unreadCount > 0 && (
                  <span className="absolute top-1 right-1.5 text-[10px] font-mono-tabular font-bold text-[var(--vr-accessible-accent-text)]">
                    {unreadCount}
                  </span>
                )}
              </button>
            )}

            <button
              type="button"
              onClick={handlePrimaryTopBarAction}
              className="min-h-[36px] sm:min-h-[38px] inline-flex items-center justify-center rounded-lg bg-[var(--vr-nav-cta-bg)] px-3.5 sm:px-4 py-1.5 text-xs font-semibold text-[var(--vr-nav-cta-fg)] hover:bg-[var(--vr-nav-cta-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--vr-nav-bg)] vr-control-transition whitespace-nowrap shrink-0"
            >
              {primaryActionLabel}
            </button>

            {user?.role === 'admin' && (
              <button
                type="button"
                onClick={() => void handleLogout()}
                data-testid="desktop-admin-signout"
                className="hidden md:inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-primary)] px-3 py-1.5 text-xs font-medium text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] vr-control-transition whitespace-nowrap shrink-0"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span>{t.auth.signOut}</span>
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Main Content Area */}
      <main className="flex-1 w-full pb-24 md:pb-14">
        {screen === 'events' && (
          <>
            {/* Framed Architectural Hero Band */}
            <section className="border-b border-[var(--vr-border)] bg-[var(--vr-page-bg)] vr-color-transition">
              <div className="relative mx-auto max-w-7xl md:border-x border-[var(--vr-border)] overflow-hidden vr-color-transition">
                {/* Theme-aware subtle architectural hairline grid */}
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 vr-hero-grid [mask-image:radial-gradient(ellipse_75%_75%_at_50%_35%,black_40%,transparent_100%)]"
                />

                {/* Subtle architectural corner crosshairs */}
                <span aria-hidden="true" className="hidden md:block pointer-events-none absolute top-3 left-3 text-[var(--vr-text-muted)] opacity-50 select-none font-mono text-xs leading-none">+</span>
                <span aria-hidden="true" className="hidden md:block pointer-events-none absolute top-3 right-3 text-[var(--vr-text-muted)] opacity-50 select-none font-mono text-xs leading-none">+</span>

                <div className="relative px-4 sm:px-8 py-10 sm:py-14 md:py-16 text-center max-w-3xl mx-auto">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.22em] text-[var(--vr-text-secondary)] vr-color-transition">
                    {t.slogan}
                  </p>
                  <h1 className="mt-3 font-display text-3xl sm:text-5xl font-extrabold tracking-[-0.04em] leading-[1.06] text-balance">
                    <span className="text-[var(--vr-text-primary)] vr-color-transition">Live events across Lesotho,</span>{' '}
                    <span className="text-[var(--vr-accessible-accent-text)] vr-color-transition">verified at the gate.</span>
                  </h1>
                  <p className="mt-3.5 text-sm sm:text-base text-[var(--vr-text-secondary)] leading-relaxed max-w-xl mx-auto vr-color-transition">
                    Pay safely with M-Pesa or EcoCash. Instant QR tickets stored offline on your phone.
                  </p>

                  <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
                    <a
                      href="#events-catalog"
                      className="min-h-[44px] inline-flex items-center justify-center gap-2 rounded-lg bg-[var(--vr-btn-primary-bg)] px-5 text-sm font-semibold text-[var(--vr-btn-primary-fg)] hover:bg-[var(--vr-btn-primary-hover)] active:bg-[var(--vr-btn-primary-pressed)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--vr-page-bg)] vr-control-transition whitespace-nowrap"
                    >
                      <span>Explore Events</span>
                      <ArrowRight className="h-4 w-4" />
                    </a>
                    <button
                      type="button"
                      onClick={() => (user ? setScreen('host') : openAuth('register'))}
                      className="min-h-[44px] inline-flex items-center justify-center rounded-lg border border-[var(--vr-input-border)] bg-[var(--vr-surface-primary)] px-5 text-sm font-medium text-[var(--vr-text-primary)] hover:bg-[var(--vr-surface-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--vr-focus-ring)] vr-control-transition whitespace-nowrap"
                    >
                      {user ? 'Host Workspace' : 'Host an Event'}
                    </button>
                    <div className="lg:hidden">
                      <PWAInstallButton />
                    </div>
                  </div>
                </div>

                {/* Theme Accent-Surface 4-Column Statistics Strip */}
                <div className="relative grid grid-cols-2 md:grid-cols-4 gap-px bg-[var(--vr-divider)] border-t border-[var(--vr-border)] vr-color-transition">
                  <div className="bg-[var(--vr-accent-surface)] px-4 sm:px-6 py-4 vr-color-transition">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--vr-accent-surface-text)] vr-color-transition">
                      Live Events
                    </p>
                    <p className="mt-1 font-mono-tabular text-lg sm:text-xl font-bold text-[var(--vr-text-primary)] vr-color-transition">
                      {loadingEvents ? '—' : heroStats.eventsCount}
                    </p>
                  </div>
                  <div className="bg-[var(--vr-accent-surface)] px-4 sm:px-6 py-4 vr-color-transition">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--vr-accent-surface-text)] vr-color-transition">
                      Districts Active
                    </p>
                    <p className="mt-1 font-mono-tabular text-lg sm:text-xl font-bold text-[var(--vr-text-primary)] vr-color-transition">
                      {loadingEvents ? '—' : heroStats.townsCount}
                    </p>
                  </div>
                  <div className="bg-[var(--vr-accent-surface)] px-4 sm:px-6 py-4 vr-color-transition">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--vr-accent-surface-text)] vr-color-transition">
                      Verified Hosts
                    </p>
                    <p className="mt-1 font-mono-tabular text-lg sm:text-xl font-bold text-[var(--vr-text-primary)] vr-color-transition">
                      {loadingEvents ? '—' : heroStats.verifiedHostsCount}
                    </p>
                  </div>
                  <div className="bg-[var(--vr-accent-surface)] px-4 sm:px-6 py-4 vr-color-transition">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--vr-accent-surface-text)] vr-color-transition">
                      Check-In Mode
                    </p>
                    <p className="mt-1 text-sm sm:text-base font-semibold text-[var(--vr-text-primary)] vr-color-transition">
                      Offline QR &amp; PIN
                    </p>
                  </div>
                </div>
              </div>
            </section>

            {/* Events Catalog */}
            <div id="events-catalog" className="mx-auto w-full max-w-7xl px-3 sm:px-6 pt-6 sm:pt-8">
              <EventsFeed
                events={events}
                loading={loadingEvents}
                paidPaymentsEnabled={capabilities.paidPaymentsEnabled}
                search={search}
                onSearchChange={setSearch}
                dateFilter={dateFilter}
                onDateFilterChange={setDateFilter}
                category={category}
                onCategoryChange={setCategory}
                town={town}
                onTownChange={setTown}
                onSelectEvent={(ev) => setSelectedEventId(ev.id)}
                onBuyEvent={handleStartBuy}
              />
            </div>
          </>
        )}

        {screen !== 'events' && (
          <div className="mx-auto w-full max-w-7xl px-3 sm:px-6 py-6 sm:py-8">
            {authHydrating &&
            (screen === 'tickets' ||
              screen === 'payments' ||
              screen === 'host' ||
              screen === 'notifications' ||
              screen === 'profile' ||
              screen === 'admin') ? (
              <div className="rounded-xl bg-[var(--vr-surface-primary)] border border-[var(--vr-border)] p-8 text-center vr-color-transition">
                <p className="text-sm text-[var(--vr-text-secondary)]">Restoring your session...</p>
              </div>
            ) : (
              <>
                {screen === 'tickets' && (
                  <TicketsWallet user={user} onRequireAuth={() => openAuth('login')} />
                )}

                {screen === 'payments' && (
                  <PaymentsHistory user={user} onRequireAuth={() => openAuth('login')} />
                )}

                {screen === 'host' && (
                  <HostWorkspace
                    user={user}
                    paidPaymentsEnabled={capabilities.paidPaymentsEnabled}
                    mockSimulationEnabled={capabilities.mockSimulationEnabled}
                    onRequireAuth={() => openAuth('login')}
                    onGoToVerification={() => setScreen('profile')}
                    onOpenGate={(code) => {
                      setGateEventCode(code);
                      setScreen('gate');
                    }}
                  />
                )}

                {screen === 'notifications' && (
                  <NotificationsView
                    user={user}
                    onRequireAuth={() => openAuth('login')}
                    onReadAll={() => setUnreadCount(0)}
                  />
                )}

                {screen === 'profile' && (
                  <ProfileView
                    user={user}
                    onUserUpdated={(u) => {
                      setUser(u);
                      if (!u) setScreen('events');
                    }}
                    onRequireAuth={(mode) => openAuth(mode || 'login')}
                    onOpenHostWorkspace={() => setScreen('host')}
                    onOpenAdminPanel={() => setScreen('admin')}
                    onOpenGateScanner={() => setScreen('gate')}
                    onOpenLegal={(doc) => setLegalDoc(doc)}
                  />
                )}

                {screen === 'admin' && (
                  <AdminPanel
                    user={user}
                    paidPaymentsEnabled={capabilities.paidPaymentsEnabled}
                    onSettingsUpdated={loadSettings}
                    onLogout={handleLogout}
                  />
                )}
              </>
            )}

            {screen === 'gate' && <GateScanner initialEventCode={gateEventCode} />}
          </div>
        )}
      </main>

      {/* Desktop Footer */}
      <footer className="hidden md:block border-t border-[var(--vr-border)] bg-[var(--vr-surface-primary)] vr-color-transition">
        <div className="mx-auto max-w-7xl px-6 py-5 flex items-center justify-between gap-4 text-xs text-[var(--vr-text-secondary)]">
          <span>VibesRidge · {t.slogan} · Lesotho Loti (M) · M-Pesa &amp; EcoCash Ticketing</span>
          <div className="flex items-center gap-5 shrink-0">
            <button type="button" onClick={() => setLegalDoc('terms')} className="hover:text-[var(--vr-text-primary)] vr-control-transition">Terms</button>
            <button type="button" onClick={() => setLegalDoc('privacy')} className="hover:text-[var(--vr-text-primary)] vr-control-transition">Privacy</button>
            <button type="button" onClick={() => setLegalDoc('host_agreement')} className="hover:text-[var(--vr-text-primary)] vr-control-transition">Host Agreement</button>
            <button type="button" onClick={() => setLegalDoc('refund')} className="hover:text-[var(--vr-text-primary)] vr-control-transition">Refund Policy</button>
            <div
              role="group"
              aria-label="Appearance mode"
              className="flex items-center rounded-lg border border-[var(--vr-border)] bg-[var(--vr-surface-secondary)] p-0.5 vr-color-transition"
            >
              <button
                type="button"
                onClick={() => setAppearanceMode('light')}
                aria-label="Light mode"
                aria-pressed={appearanceMode === 'light'}
                className={`inline-flex h-6 w-6 items-center justify-center rounded-md vr-control-transition ${
                  appearanceMode === 'light'
                    ? 'bg-[var(--vr-surface-primary)] text-[var(--vr-accessible-accent-text)] border border-[var(--vr-border)]'
                    : 'text-[var(--vr-text-secondary)] hover:text-[var(--vr-text-primary)]'
                }`}
              >
                <Sun className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setAppearanceMode('dark')}
                aria-label="Dark mode"
                aria-pressed={appearanceMode === 'dark'}
                className={`inline-flex h-6 w-6 items-center justify-center rounded-md vr-control-transition ${
                  appearanceMode === 'dark'
                    ? 'bg-[var(--vr-surface-elevated)] text-[var(--vr-accessible-accent-text)] border border-[var(--vr-border)]'
                    : 'text-[var(--vr-text-secondary)] hover:text-[var(--vr-text-primary)]'
                }`}
              >
                <Moon className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setAppearanceMode('system')}
                aria-label="System default appearance"
                aria-pressed={appearanceMode === 'system'}
                className={`inline-flex h-6 w-6 items-center justify-center rounded-md vr-control-transition ${
                  appearanceMode === 'system'
                    ? 'bg-[var(--vr-surface-elevated)] text-[var(--vr-accessible-accent-text)] border border-[var(--vr-border)]'
                    : 'text-[var(--vr-text-secondary)] hover:text-[var(--vr-text-primary)]'
                }`}
              >
                <Monitor className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </div>
      </footer>

      {/* Mobile Fixed Bottom Thumb-Zone Tab Bar */}
      <nav
        aria-label="Mobile navigation"
        className="md:hidden fixed bottom-0 left-0 right-0 z-40 h-14 pb-safe bg-[var(--vr-nav-bg)] border-t border-[var(--vr-border)] grid grid-cols-5 items-center vr-color-transition"
      >
        {[
          { key: 'events' as const, label: 'Events', Icon: CalendarDays },
          { key: 'tickets' as const, label: 'Tickets', Icon: Ticket },
          { key: 'host' as const, label: 'Host', Icon: PlusCircle },
          { key: 'payments' as const, label: 'Pay', Icon: CreditCard },
          { key: 'profile' as const, label: 'Profile', Icon: User },
        ].map(({ key, label, Icon }) => {
          const active = screen === key;
          return (
            <button
              key={key}
              type="button"
              onClick={() => setScreen(key)}
              aria-current={active ? 'page' : undefined}
              className={`relative flex flex-col items-center justify-center h-full min-h-[44px] vr-control-transition ${
                active
                  ? 'text-[var(--vr-accessible-accent-text)] font-semibold'
                  : 'text-[var(--vr-text-secondary)]'
              }`}
            >
              {active && (
                <span
                  aria-hidden="true"
                  className="absolute top-0 inset-x-3 h-[2px] bg-[var(--vr-nav-active)] rounded-b"
                />
              )}
              <Icon className="h-5 w-5" />
              <span className="text-[10px] font-medium tracking-tight mt-0.5">{label}</span>
            </button>
          );
        })}
      </nav>

      {/* Modals & Overlays */}
      <EventDetailModal
        eventId={selectedEventId}
        user={user}
        paidPaymentsEnabled={capabilities.paidPaymentsEnabled}
        onClose={() => setSelectedEventId(null)}
        onBuy={handleStartBuy}
        onRequireAuth={() => openAuth('login')}
        onChanged={loadEvents}
      />

      <CheckoutModal
        event={checkoutEvent}
        user={user}
        settings={settings}
        paidPaymentsEnabled={capabilities.paidPaymentsEnabled}
        mockSimulationEnabled={capabilities.mockSimulationEnabled}
        onClose={() => setCheckoutEvent(null)}
        onSuccessGoToTickets={() => {
          setCheckoutEvent(null);
          setScreen('tickets');
        }}
        onRequireAuth={() => openAuth('login')}
      />

      <AuthSheet
        open={authOpen}
        initialMode={authMode}
        onClose={() => setAuthOpen(false)}
        onSuccess={(u) => {
          setUser(u);
          if (u.role === 'admin') setScreen('admin');
        }}
        onOpenLegal={(doc) => setLegalDoc(doc)}
      />

      <ResetPasswordModal
        token={resetPasswordToken}
        onClose={() => setResetPasswordToken(null)}
        onPasswordReset={() => {
          setAuthToken(null);
          setUser(null);
          setUnreadCount(0);
          setScreen('events');
        }}
        onSignInAfterReset={() => {
          setResetPasswordToken(null);
          openAuth('login');
        }}
      />

      <LegalModal doc={legalDoc} onClose={() => setLegalDoc(null)} />
      <OfflineIndicator />
    </div>
  );
}
