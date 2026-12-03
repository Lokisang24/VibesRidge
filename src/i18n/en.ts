export const LESOTHO_TOWNS = [
  'All',
  'Maseru',
  'Roma',
  'Leribe',
  'Teyateyaneng',
  'Mafeteng',
  'Semonkong',
  "Mohale's Hoek",
  'Quthing',
  'Butha-Buthe',
  'Mokhotlong',
] as const;

export const EVENT_CATEGORIES = [
  'All',
  'Music',
  'Sports',
  'Culture',
  'Tech & Business',
  'Outdoors',
  'Food & Drink',
  'Comedy',
  'Community',
] as const;

export const t = {
  appName: 'VibesRidge',
  slogan: 'Discover. Explore. Experience.',
  tagline: 'Discover. Explore. Experience. Events & mobile money ticketing across Lesotho',
  nav: {
    events: 'Events',
    tickets: 'My Tickets',
    payments: 'Payments',
    host: 'Host',
    gate: 'Gate',
    admin: 'Admin',
    profile: 'Profile',
    notifications: 'Alerts',
  },
  auth: {
    signIn: 'Sign In',
    signUp: 'Create Account',
    signOut: 'Sign Out',
    email: 'Email address',
    password: 'Password',
    fullName: 'Full name',
    mobileNumber: 'Mobile money number (M-Pesa / EcoCash)',
    consentLabel: 'I accept the Terms of Use and Privacy Policy (Lesotho Data Protection Act 2011).',
    adminAccess: 'Admin Access',
  },
  feed: {
    searchPlaceholder: 'Search events or venues in Lesotho...',
    allDates: 'All Dates',
    today: 'Today',
    weekend: 'This Weekend',
    month: 'This Month',
    buyTicket: 'Buy Ticket',
    getFreePass: 'Get Free Pass',
    paymentsPaused: 'Payments Paused',
    soldOut: 'Sold Out',
    free: 'Free',
    featured: 'Featured',
    noEvents: 'No live events match your filters right now.',
    clearFilters: 'Reset Filters',
  },
  checkout: {
    title: 'Checkout',
    maxTenNote: 'Up to 10 tickets per order. Each ticket belongs to one named holder.',
    holderName: 'Ticket holder name',
    providerLabel: 'Mobile Money Provider',
    mpesa: 'Vodacom M-Pesa',
    ecocash: 'Econet EcoCash',
    manual: 'Manual Mobile Money',
    mobileLabel: 'Lesotho Mobile Number',
    serviceFeeNote: 'Service fee: greater of M5.00 or 8% per paid ticket. Free tickets have no fee.',
    nonRefundable: 'Tickets are non-refundable unless the host cancels the event.',
    payNow: 'Pay Now',
    confirmFree: 'Confirm Free Tickets',
    waitingTitle: 'Approve on your phone',
    waitingDesc: 'A payment prompt has been sent to your phone. Enter your M-Pesa or EcoCash PIN to confirm.',
    waitingSafeNote: 'Payment not confirmed yet. If money left your wallet, do not pay again: we are checking.',
    needsReviewNote: 'We are verifying this payment with your provider. It will resolve automatically or appear in your Payments tab.',
  },
  tickets: {
    title: 'My Tickets',
    offlineReady: 'Saved on this device for offline gate entry',
    empty: 'You do not have any tickets yet. Browse live events to book your first pass.',
  },
  gate: {
    title: 'Gate Scanner',
    enterCode: 'Event Code (e.g. MALUTI26)',
    enterPin: '6-Digit Gate PIN',
    unlock: 'Open Gate',
    downloadOffline: 'Download Ticket List',
    syncOffline: 'Sync Offline Check-ins',
    scanCamera: 'Camera QR Scan',
    manualLookup: 'Manual Lookup',
    allowReentry: 'Allow Re-entry',
  },
} as const;

export function formatLsl(cents: number): string {
  if (!cents || cents <= 0) return 'Free';
  return `M${(cents / 100).toFixed(2)}`;
}

export function formatMoneyExact(cents: number): string {
  return `M${((cents || 0) / 100).toFixed(2)}`;
}

export function formatEventDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString('en-LS', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
}

export function formatEventTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleTimeString('en-LS', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}
