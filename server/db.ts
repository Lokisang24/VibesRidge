import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDemoSeedEnabled } from './config.ts';
import {
  generateId,
  generateQrToken,
  generateReferenceCode,
  hashGatePin,
  hashPassword,
  sha256,
} from './crypto.ts';

export let db!: DatabaseSync;
let currentDbPath: string | null = null;

export function getActiveSqliteDbPath(): string | null {
  return currentDbPath;
}

export function closeDatabase(): void {
  if (db) {
    try {
      db.close();
    } catch {
      // ignore close errors
    }
  }
  currentDbPath = null;
}

export function initDatabase(customPath?: string): DatabaseSync {
  const defaultPath = path.resolve(process.cwd(), 'data', 'vibesridge.db');
  const resolvedPath = (
    customPath ||
    process.env.VIBESRIDGE_DB_PATH ||
    process.env.EVENTIFY_DB_PATH ||
    defaultPath
  ).trim();

  if (currentDbPath === resolvedPath && db) {
    return db;
  }

  closeDatabase();

  if (resolvedPath !== ':memory:') {
    const dir = path.dirname(resolvedPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  db = new DatabaseSync(resolvedPath);
  currentDbPath = resolvedPath;

  if (resolvedPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS profiles (
      id TEXT PRIMARY KEY,
      full_name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      mobile_number TEXT DEFAULT '',
      avatar_url TEXT DEFAULT '',
      role TEXT NOT NULL DEFAULT 'attendee' CHECK (role IN ('attendee', 'host', 'admin')),
      host_status TEXT NOT NULL DEFAULT 'none' CHECK (host_status IN ('none', 'pending', 'approved', 'rejected')),
      business_name TEXT DEFAULT '',
      id_document_path TEXT DEFAULT '',
      id_document_data TEXT DEFAULT '',
      is_suspended INTEGER NOT NULL DEFAULT 0,
      consent_accepted_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      event_code TEXT UNIQUE NOT NULL,
      host_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      category TEXT NOT NULL,
      venue_name TEXT NOT NULL,
      town TEXT NOT NULL,
      maps_url TEXT DEFAULT '',
      poster_url TEXT NOT NULL,
      starts_at TEXT NOT NULL,
      ends_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending_review', 'live', 'ended', 'cancelled', 'rejected')),
      reentry_allowed INTEGER NOT NULL DEFAULT 1,
      refund_policy TEXT NOT NULL DEFAULT 'Tickets are non-refundable unless the host cancels the event.',
      is_boosted_until TEXT,
      manual_payment_enabled INTEGER NOT NULL DEFAULT 0,
      listing_fee_waived INTEGER NOT NULL DEFAULT 0,
      listing_fee_paid INTEGER NOT NULL DEFAULT 0,
      gate_pin_hash TEXT,
      gate_valid_from TEXT,
      gate_valid_until TEXT,
      rejection_reason TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ticket_types (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      price_lsl INTEGER NOT NULL DEFAULT 0,
      quantity_total INTEGER NOT NULL,
      sales_end_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      order_ref TEXT UNIQUE NOT NULL,
      buyer_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      order_kind TEXT NOT NULL DEFAULT 'ticket' CHECK (order_kind IN ('ticket', 'listing_fee', 'boost_fee')),
      subtotal INTEGER NOT NULL,
      service_fee INTEGER NOT NULL,
      total INTEGER NOT NULL,
      provider TEXT NOT NULL,
      provider_reference TEXT UNIQUE NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'failed', 'needs_review', 'refunded', 'pending_manual')),
      mobile_number TEXT NOT NULL,
      items_json TEXT NOT NULL,
      manual_tx_ref TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      paid_at TEXT
    );

    CREATE TABLE IF NOT EXISTS reservations (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      ticket_type_id TEXT NOT NULL REFERENCES ticket_types(id) ON DELETE CASCADE,
      quantity INTEGER NOT NULL,
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tickets (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      ticket_type_id TEXT NOT NULL REFERENCES ticket_types(id) ON DELETE CASCADE,
      holder_name TEXT NOT NULL,
      reference_code TEXT UNIQUE NOT NULL,
      token_hash TEXT UNIQUE NOT NULL,
      qr_token TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'checked_in', 'void', 'refunded')),
      checked_in_at TEXT,
      checked_in_gate TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS checkin_log (
      id TEXT PRIMARY KEY,
      ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL,
      event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      action TEXT NOT NULL CHECK (action IN ('checkin', 'reentry', 'rejected')),
      gate_label TEXT NOT NULL,
      reason TEXT DEFAULT '',
      at TEXT NOT NULL,
      synced_from_offline INTEGER NOT NULL DEFAULT 0,
      duplicate_flagged INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS payouts (
      id TEXT PRIMARY KEY,
      host_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      event_id TEXT UNIQUE NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      gross INTEGER NOT NULL,
      service_fees_excluded INTEGER NOT NULL,
      listing_fee INTEGER NOT NULL,
      net INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'due' CHECK (status IN ('due', 'paid')),
      paid_reference TEXT DEFAULT '',
      paid_at TEXT,
      paid_by TEXT
    );

    CREATE TABLE IF NOT EXISTS reactions (
      user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      type TEXT NOT NULL CHECK (type IN ('like', 'going')),
      created_at TEXT NOT NULL,
      PRIMARY KEY (user_id, event_id, type)
    );

    CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'visible' CHECK (status IN ('visible', 'hidden')),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY,
      reporter_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      target_type TEXT NOT NULL CHECK (target_type IN ('event', 'comment')),
      target_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      message TEXT NOT NULL,
      link TEXT DEFAULT '',
      read_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS payment_events (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      raw_provider_payload TEXT NOT NULL,
      received_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS email_outbox (
      id TEXT PRIMARY KEY,
      recipient_email TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS admin_audit_log (
      id TEXT PRIMARY KEY,
      admin_id TEXT,
      action TEXT NOT NULL,
      target_type TEXT DEFAULT '',
      target_id TEXT DEFAULT '',
      metadata_json TEXT DEFAULT '{}',
      ip_address TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS admin_bootstrap_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      consumed_at TEXT NOT NULL,
      admin_id TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      token_hash TEXT UNIQUE NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL,
      requested_ip TEXT DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user_id
      ON password_reset_tokens(user_id);
  `);

  const defaultSettings: Record<string, string> = {
    service_fee_percent: '8',
    service_fee_min: '500',
    listing_fee: '10000',
    boost_fee: '15000',
    reservation_minutes: '5',
    payout_hold_hours: '48',
  };

  const upsertSetting = db.prepare(
    'INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)'
  );
  for (const [k, v] of Object.entries(defaultSettings)) {
    upsertSetting.run(k, v);
  }

  if (isDemoSeedEnabled()) {
    seedInitialData();
  }

  return db;
}

export function recordAdminAudit(params: {
  adminId?: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  metadata?: Record<string, unknown>;
  ipAddress?: string;
}) {
  db.prepare(
    `INSERT INTO admin_audit_log (id, admin_id, action, target_type, target_id, metadata_json, ip_address, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    generateId('aud'),
    params.adminId ?? null,
    params.action,
    params.targetType ?? '',
    params.targetId ?? '',
    JSON.stringify(params.metadata ?? {}),
    params.ipAddress ?? '',
    new Date().toISOString()
  );
}

export function withTransaction<T>(fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback errors
    }
    throw err;
  }
}

export function getSettingsMap(): Record<string, number> {
  const rows = db.prepare('SELECT key, value FROM app_settings').all() as Array<{ key: string; value: string }>;
  const map: Record<string, number> = {
    service_fee_percent: 8,
    service_fee_min: 500,
    listing_fee: 10000,
    boost_fee: 15000,
    reservation_minutes: 5,
    payout_hold_hours: 48,
  };
  for (const r of rows) {
    const n = Number(r.value);
    if (!Number.isNaN(n)) map[r.key] = n;
  }
  return map;
}

export function createNotification(userId: string, type: string, message: string, link = '', emailSubject?: string) {
  const now = new Date().toISOString();
  db.prepare(
    'INSERT INTO notifications (id, user_id, type, message, link, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(generateId('ntf'), userId, type, message, link, now);

  if (emailSubject) {
    const user = db.prepare('SELECT email FROM profiles WHERE id = ?').get(userId) as { email?: string } | undefined;
    if (user?.email) {
      db.prepare(
        'INSERT INTO email_outbox (id, recipient_email, subject, body, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(generateId('eml'), user.email, emailSubject, message, now);
    }
  }
}

export function seedInitialData() {
  const existingCount = (db.prepare('SELECT COUNT(*) as c FROM profiles').get() as { c: number }).c;
  if (existingCount > 0) return;

  const now = new Date();
  const iso = (d: Date) => d.toISOString();
  const addHours = (h: number) => new Date(now.getTime() + h * 3600 * 1000);
  const addDays = (days: number, hour = 18) => {
    const d = new Date(now.getTime() + days * 86400 * 1000);
    d.setHours(hour, 0, 0, 0);
    return d;
  };

  // Sample users: 2 verified hosts, 1 attendee, 1 pending host verification
  const host1Id = 'usr_host_khotso';
  const host2Id = 'usr_host_maluti';
  const attendeeId = 'usr_att_lineo';
  const pendingHostId = 'usr_host_thabo';

  const insertProfile = db.prepare(`
    INSERT INTO profiles (id, full_name, email, password_hash, mobile_number, avatar_url, role, host_status, business_name, id_document_data, consent_accepted_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insertProfile.run(
    host1Id,
    'Khotso Molefi',
    'host@vibesridge.ls',
    hashPassword('Maseru2026!'),
    '26658123456',
    '',
    'host',
    'approved',
    'Khotso Live Maseru',
    '',
    iso(now),
    iso(now)
  );

  insertProfile.run(
    host2Id,
    'Palesa Ramokhoro',
    'trails@vibesridge.ls',
    hashPassword('Maluti2026!'),
    '26662987654',
    '',
    'host',
    'approved',
    'Maluti Trail Collective',
    '',
    iso(now),
    iso(now)
  );

  insertProfile.run(
    attendeeId,
    'Lineo Mokoena',
    'lineo@vibesridge.ls',
    hashPassword('Lineo2026!'),
    '26659441122',
    '',
    'attendee',
    'none',
    '',
    '',
    iso(now),
    iso(now)
  );

  // Sample private ID SVG placeholder stored for admin review queue testing
  const sampleIdSvg = 'data:image/svg+xml;base64,' + Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="420" height="260" viewBox="0 0 420 260"><rect width="420" height="260" rx="16" fill="#EEF2FF"/><rect x="24" y="24" width="372" height="44" rx="8" fill="#5B2EFF"/><text x="40" y="52" fill="#FFF" font-family="sans-serif" font-size="16" font-weight="bold">KINGDOM OF LESOTHO · NATIONAL ID</text><rect x="28" y="90" width="90" height="110" rx="8" fill="#CBD5E1"/><text x="136" y="114" fill="#1E293B" font-family="sans-serif" font-size="15" font-weight="bold">THABO NTSANE</text><text x="136" y="142" fill="#475569" font-family="monospace" font-size="13">ID NO: 09451822910</text><text x="136" y="168" fill="#475569" font-family="sans-serif" font-size="13">DISTRICT: MASERU</text><text x="136" y="194" fill="#475569" font-family="sans-serif" font-size="12">CONFIDENTIAL · ADMIN REVIEW ONLY</text></svg>`
  ).toString('base64');

  insertProfile.run(
    pendingHostId,
    'Thabo Ntsane',
    'thabo@leribeevents.ls',
    hashPassword('Thabo2026!'),
    '26657331100',
    '',
    'attendee',
    'pending',
    'Leribe Sound & Braai',
    sampleIdSvg,
    iso(now),
    iso(now)
  );

  const insertEvent = db.prepare(`
    INSERT INTO events (
      id, event_code, host_id, title, description, category, venue_name, town, maps_url, poster_url,
      starts_at, ends_at, status, reentry_allowed, is_boosted_until, manual_payment_enabled,
      listing_fee_paid, gate_pin_hash, gate_valid_from, gate_valid_until, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertTicketType = db.prepare(`
    INSERT INTO ticket_types (id, event_id, name, price_lsl, quantity_total, sales_end_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  // Event 1: Today (Boosted)
  const ev1Start = addHours(3);
  const ev1End = addHours(9);
  insertEvent.run(
    'evt_maluti_sky',
    'MALUTI26',
    host1Id,
    'Maluti Sky Music & Arts Festival',
    'Lesotho’s premier sunset live music gathering featuring Basotho afro-soul bands, brass ensembles, craft food stalls, and mountain views. Bring a warm blanket for after sundown.',
    'Music',
    'Setsoto Terrace & Amphitheatre',
    'Maseru',
    'https://maps.google.com/?q=Maseru+Lesotho',
    '/src/assets/images/poster_maluti_festival_1795951231164.jpg',
    iso(ev1Start),
    iso(ev1End),
    'live',
    1,
    iso(addDays(7)),
    0,
    0,
    hashGatePin('123456', 'evt_maluti_sky'),
    iso(new Date(ev1Start.getTime() - 6 * 3600 * 1000)),
    iso(new Date(ev1End.getTime() + 6 * 3600 * 1000)),
    iso(now)
  );
  insertTicketType.run('tt_maluti_eb', 'evt_maluti_sky', 'General Admission', 15000, 120, iso(ev1End));
  insertTicketType.run('tt_maluti_vip', 'evt_maluti_sky', 'VIP Stage Lounge', 28000, 30, iso(ev1End));

  // Event 2: This Weekend
  const daysToSat = (6 - now.getDay() + 7) % 7 || 2;
  const ev2Start = addDays(daysToSat, 17);
  const ev2End = addDays(daysToSat, 21);
  insertEvent.run(
    'evt_night_run',
    'RUNMSU26',
    host2Id,
    'Maseru Night Run 10K & 5K',
    'Glow-lit twilight community run down Kingsway Avenue starting and finishing at Maseru Club. Water points, timing tags, and post-run recovery refreshments included.',
    'Sports',
    'Kingsway & Maseru Club',
    'Maseru',
    'https://maps.google.com/?q=Kingsway+Maseru+Lesotho',
    '/src/assets/images/poster_maseru_night_run_1795951232432.jpg',
    iso(ev2Start),
    iso(ev2End),
    'live',
    0,
    null,
    0,
    0,
    hashGatePin('654321', 'evt_night_run'),
    iso(new Date(ev2Start.getTime() - 6 * 3600 * 1000)),
    iso(new Date(ev2End.getTime() + 6 * 3600 * 1000)),
    iso(now)
  );
  insertTicketType.run('tt_run_5k', 'evt_night_run', '5K Fun Run', 8000, 200, iso(ev2Start));
  insertTicketType.run('tt_run_10k', 'evt_night_run', '10K Timed + Race Kit', 14000, 100, iso(ev2Start));

  // Event 3: This Weekend (Sunday)
  const ev3Start = addDays(daysToSat + 1, 15);
  const ev3End = addDays(daysToSat + 1, 21);
  insertEvent.run(
    'evt_thaba_bosiu',
    'BOSIU26',
    host1Id,
    'Thaba-Bosiu Heritage & Blanket Night',
    'Celebrate Basotho heritage under the sandstone cliffs of Thaba-Bosiu with traditional mokhibo dance, storytelling around the fire, and local cuisine.',
    'Culture',
    'Thaba-Bosiu Cultural Village',
    'Maseru',
    'https://maps.google.com/?q=Thaba-Bosiu+Lesotho',
    '/src/assets/images/poster_thaba_bosiu_culture_1795951232610.jpg',
    iso(ev3Start),
    iso(ev3End),
    'live',
    1,
    null,
    1,
    0,
    hashGatePin('246810', 'evt_thaba_bosiu'),
    iso(new Date(ev3Start.getTime() - 6 * 3600 * 1000)),
    iso(new Date(ev3End.getTime() + 6 * 3600 * 1000)),
    iso(now)
  );
  insertTicketType.run('tt_bosiu_gen', 'evt_thaba_bosiu', 'Heritage Pass', 12000, 150, iso(ev3End));

  // Event 4: Free Event (This Month)
  const ev4Start = addDays(9, 9);
  const ev4End = addDays(9, 17);
  insertEvent.run(
    'evt_tech_summit',
    'TECHLS26',
    host1Id,
    'Lesotho Tech & Founders Summit',
    'Full-day gathering for software engineers, mobile money builders, and Basotho startups. Panels on fintech, agritech, and building scalable digital products in Lesotho.',
    'Tech & Business',
    'Avani Lesotho Conference Hall',
    'Maseru',
    'https://maps.google.com/?q=Avani+Lesotho+Maseru',
    '/src/assets/images/poster_lesotho_tech_summit_1795951233442.jpg',
    iso(ev4Start),
    iso(ev4End),
    'live',
    1,
    null,
    0,
    1,
    hashGatePin('112233', 'evt_tech_summit'),
    iso(new Date(ev4Start.getTime() - 6 * 3600 * 1000)),
    iso(new Date(ev4End.getTime() + 6 * 3600 * 1000)),
    iso(now)
  );
  insertTicketType.run('tt_tech_free', 'evt_tech_summit', 'Free Builder RSVP', 0, 180, iso(ev4Start));

  // Event 5: Roma Acoustic
  const ev5Start = addDays(12, 18);
  const ev5End = addDays(12, 22);
  insertEvent.run(
    'evt_roma_acoustic',
    'ROMA26',
    host2Id,
    'Roma Valley Acoustic Sessions',
    'Intimate candle-lit outdoor amphitheatre night featuring soulful acoustic guitarists and spoken-word poets in the heart of Roma valley.',
    'Music',
    'NUL Valley Amphitheatre',
    'Roma',
    'https://maps.google.com/?q=Roma+Lesotho',
    '/src/assets/images/poster_roma_acoustic_1795951233956.jpg',
    iso(ev5Start),
    iso(ev5End),
    'live',
    1,
    null,
    0,
    0,
    hashGatePin('778899', 'evt_roma_acoustic'),
    iso(new Date(ev5Start.getTime() - 6 * 3600 * 1000)),
    iso(new Date(ev5End.getTime() + 6 * 3600 * 1000)),
    iso(now)
  );
  insertTicketType.run('tt_roma_stu', 'evt_roma_acoustic', 'Student Pass', 6000, 80, iso(ev5End));
  insertTicketType.run('tt_roma_gen', 'evt_roma_acoustic', 'Standard Seat', 10000, 70, iso(ev5End));

  // Event 6: Semonkong Highland Camp
  const ev6Start = addDays(18, 10);
  const ev6End = addDays(19, 16);
  insertEvent.run(
    'evt_semonkong',
    'MALETS26',
    host2Id,
    'Semonkong Highland Trail & Comedy Camp',
    'Two-day highland camp overlooking Maletsunyane Falls with guided morning ridge hikes, campfire comedy sets, and hot morogo & papa meals.',
    'Outdoors',
    'Maletsunyane Gorge Camp',
    'Semonkong',
    'https://maps.google.com/?q=Semonkong+Lesotho',
    '/src/assets/images/poster_semonkong_highland_1795951234210.jpg',
    iso(ev6Start),
    iso(ev6End),
    'live',
    1,
    null,
    0,
    0,
    hashGatePin('334455', 'evt_semonkong'),
    iso(new Date(ev6Start.getTime() - 6 * 3600 * 1000)),
    iso(new Date(ev6End.getTime() + 6 * 3600 * 1000)),
    iso(now)
  );
  insertTicketType.run('tt_semonkong_pass', 'evt_semonkong', 'Weekend Camp Pass', 20000, 50, iso(ev6Start));

  // Event 7: Pending Review event (for Admin review queue)
  const ev7Start = addDays(22, 14);
  const ev7End = addDays(22, 22);
  insertEvent.run(
    'evt_leribe_pending',
    'LERIBE26',
    host1Id,
    'Leribe Craft & Sunset Braai',
    'Afternoon craft market, local DJs, and open-flame braai showcase at Hlotse Pavilion.',
    'Food & Drink',
    'Hlotse Pavilion',
    'Leribe',
    'https://maps.google.com/?q=Hlotse+Lesotho',
    '/src/assets/images/poster_maluti_festival_1795951231164.jpg',
    iso(ev7Start),
    iso(ev7End),
    'pending_review',
    1,
    null,
    0,
    0,
    null,
    null,
    null,
    iso(now)
  );
  insertTicketType.run('tt_leribe_gen', 'evt_leribe_pending', 'Entry Ticket', 9000, 100, iso(ev7End));

  // Event 8: Ended event (>48h ago) for Payouts ledger & Host Dashboard demo
  const ev8Start = addHours(-60);
  const ev8End = addHours(-54);
  insertEvent.run(
    'evt_jazz_ended',
    'JAZZMSU',
    host1Id,
    'Maseru Jazz & Poetry Evening',
    'Sold-out intimate jazz & poetry night in Maseru West.',
    'Music',
    'Lancaster House Courtyard',
    'Maseru',
    '',
    '/src/assets/images/poster_roma_acoustic_1795951233956.jpg',
    iso(ev8Start),
    iso(ev8End),
    'ended',
    1,
    null,
    0,
    0,
    hashGatePin('990011', 'evt_jazz_ended'),
    iso(new Date(ev8Start.getTime() - 6 * 3600 * 1000)),
    iso(new Date(ev8End.getTime() + 6 * 3600 * 1000)),
    iso(ev8Start)
  );
  insertTicketType.run('tt_jazz_std', 'evt_jazz_ended', 'Standard Table', 25000, 40, iso(ev8End));

  // Sample paid order + tickets for Lineo on Maluti Sky + Ended Jazz event
  const sampleOrder1 = 'ord_seed_1';
  db.prepare(`
    INSERT INTO orders (id, order_ref, buyer_id, event_id, order_kind, subtotal, service_fee, total, provider, provider_reference, status, mobile_number, items_json, created_at, paid_at)
    VALUES (?, ?, ?, ?, 'ticket', ?, ?, ?, 'mpesa', ?, 'paid', ?, ?, ?, ?)
  `).run(
    sampleOrder1,
    'VRORD-1001',
    attendeeId,
    'evt_maluti_sky',
    15000,
    1200,
    16200,
    'MPESA-SEED-1001',
    '26659441122',
    JSON.stringify([{ ticketTypeId: 'tt_maluti_eb', name: 'General Admission', priceLsl: 15000, quantity: 1 }]),
    iso(addHours(-12)),
    iso(addHours(-12))
  );

  const qr1 = generateQrToken();
  db.prepare(`
    INSERT INTO tickets (id, order_id, event_id, ticket_type_id, holder_name, reference_code, token_hash, qr_token, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'valid', ?)
  `).run(
    'tkt_seed_1',
    sampleOrder1,
    'evt_maluti_sky',
    'tt_maluti_eb',
    'Lineo Mokoena',
    'VR-7K4Q-92MX',
    sha256(qr1),
    qr1,
    iso(addHours(-12))
  );

  // Ended event orders for payout calculation (4 tickets * M250 = M1,000.00 gross)
  const sampleOrder2 = 'ord_seed_jazz';
  db.prepare(`
    INSERT INTO orders (id, order_ref, buyer_id, event_id, order_kind, subtotal, service_fee, total, provider, provider_reference, status, mobile_number, items_json, created_at, paid_at)
    VALUES (?, ?, ?, ?, 'ticket', ?, ?, ?, 'ecocash', ?, 'paid', ?, ?, ?, ?)
  `).run(
    sampleOrder2,
    'VRORD-0991',
    attendeeId,
    'evt_jazz_ended',
    100000,
    8000,
    108000,
    'ECO-SEED-0991',
    '26659441122',
    JSON.stringify([{ ticketTypeId: 'tt_jazz_std', name: 'Standard Table', priceLsl: 25000, quantity: 4 }]),
    iso(addHours(-72)),
    iso(addHours(-72))
  );

  for (let i = 0; i < 4; i++) {
    const tQr = generateQrToken();
    db.prepare(`
      INSERT INTO tickets (id, order_id, event_id, ticket_type_id, holder_name, reference_code, token_hash, qr_token, status, checked_in_at, checked_in_gate, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'checked_in', ?, 'Main Gate', ?)
    `).run(
      `tkt_jazz_${i}`,
      sampleOrder2,
      'evt_jazz_ended',
      'tt_jazz_std',
      ['Lineo Mokoena', 'Teboho Lerotholi', 'Mpho Sekhonyana', 'Kabelo Motaung'][i],
      generateReferenceCode(),
      sha256(tQr),
      tQr,
      iso(ev8Start),
      iso(addHours(-72))
    );
  }

  // Due payout for ended Jazz event: gross M1000 (100000), listing_fee M100 (10000), net M900 (90000)
  db.prepare(`
    INSERT INTO payouts (id, host_id, event_id, gross, service_fees_excluded, listing_fee, net, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'due')
  `).run('pay_seed_jazz', host1Id, 'evt_jazz_ended', 100000, 8000, 10000, 90000);

  // Sample reactions & comments
  db.prepare('INSERT INTO reactions (user_id, event_id, type, created_at) VALUES (?, ?, ?, ?)').run(attendeeId, 'evt_maluti_sky', 'like', iso(now));
  db.prepare('INSERT INTO reactions (user_id, event_id, type, created_at) VALUES (?, ?, ?, ?)').run(attendeeId, 'evt_maluti_sky', 'going', iso(now));
  db.prepare('INSERT INTO reactions (user_id, event_id, type, created_at) VALUES (?, ?, ?, ?)').run(host2Id, 'evt_maluti_sky', 'like', iso(now));
  db.prepare('INSERT INTO reactions (user_id, event_id, type, created_at) VALUES (?, ?, ?, ?)').run(attendeeId, 'evt_night_run', 'going', iso(now));

  db.prepare('INSERT INTO comments (id, user_id, event_id, text, status, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    'cmt_seed_1',
    attendeeId,
    'evt_maluti_sky',
    'Can we bring folding camping chairs to the terrace lawn?',
    'visible',
    iso(addHours(-5))
  );
  db.prepare('INSERT INTO comments (id, user_id, event_id, text, status, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    'cmt_seed_2',
    host1Id,
    'evt_maluti_sky',
    'Yes! Low camping chairs and Basotho blankets are welcome on the upper terrace.',
    'visible',
    iso(addHours(-4))
  );

  // Sample notification for Lineo
  createNotification(
    attendeeId,
    'ticket_issued',
    'Your ticket VR-7K4Q-92MX for Maluti Sky Music & Arts Festival is ready in My Tickets.',
    '/tickets',
    'Your VibesRidge ticket is confirmed'
  );
}
