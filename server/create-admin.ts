import 'dotenv/config';
import fs from 'node:fs';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { getDatabaseDriver, isAdminBootstrapEnabled, isProduction } from './config.ts';
import { generateId, hashPassword } from './crypto.ts';
import { closeDatabase, db, initDatabase, recordAdminAudit, withTransaction } from './db.ts';
import {
  assertDatabaseDriverSupportedForStartup,
  closePgPool,
  ensurePgSchemaMigrated,
  initPgPool,
} from './pg.ts';
import { pgBootstrapFirstAdmin, pgCreateOrRotateServerAdmin } from './pg-store.ts';

export interface CreateServerAdminInput {
  email: string;
  password: string;
  fullName?: string;
  promote?: boolean;
}

export interface CreateServerAdminResult {
  adminId: string;
  email: string;
  updated: boolean;
}

export interface BootstrapAdminResult {
  created: boolean;
  reason:
    | 'created'
    | 'disabled'
    | 'production_blocked'
    | 'already_consumed'
    | 'admin_already_exists';
  adminId?: string;
}

export function bootstrapFirstAdminFromEnv(): BootstrapAdminResult {
  if (isProduction()) {
    if (process.env.ADMIN_BOOTSTRAP_ENABLED === 'true') {
      throw new Error('ADMIN_BOOTSTRAP_ENABLED cannot be enabled in production.');
    }
    return { created: false, reason: 'production_blocked' };
  }

  if (!isAdminBootstrapEnabled()) {
    return { created: false, reason: 'disabled' };
  }

  return withTransaction<BootstrapAdminResult>(() => {
    const consumed = db
      .prepare('SELECT id FROM admin_bootstrap_state WHERE id = 1')
      .get() as { id: number } | undefined;
    if (consumed) {
      return { created: false, reason: 'already_consumed' };
    }

    const existingAdmin = db
      .prepare("SELECT id FROM profiles WHERE role = 'admin' LIMIT 1")
      .get() as { id: string } | undefined;
    if (existingAdmin) {
      return { created: false, reason: 'admin_already_exists' };
    }

    const email = (process.env.ADMIN_BOOTSTRAP_EMAIL || '').trim().toLowerCase();
    const password = process.env.ADMIN_BOOTSTRAP_PASSWORD || '';
    const fullName = (process.env.ADMIN_BOOTSTRAP_NAME || 'Platform Admin').trim() || 'Platform Admin';

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error('Admin bootstrap requires a valid ADMIN_BOOTSTRAP_EMAIL.');
    }
    if (!password || password.length < 12) {
      throw new Error('Admin bootstrap password must be at least 12 characters long.');
    }

    const existingAccount = db
      .prepare('SELECT id, role FROM profiles WHERE email = ?')
      .get(email) as { id: string; role: string } | undefined;
    if (existingAccount) {
      throw new Error('Admin bootstrap rejected: email belongs to an existing account.');
    }

    const nowIso = new Date().toISOString();
    const adminId = generateId('usr');
    const passwordHash = hashPassword(password);

    db.prepare(
      `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, is_suspended, consent_accepted_at, created_at)
       VALUES (?, ?, ?, ?, 'admin', 'approved', 0, ?, ?)`
    ).run(adminId, fullName, email, passwordHash, nowIso, nowIso);

    db.prepare(
      'INSERT INTO admin_bootstrap_state (id, consumed_at, admin_id) VALUES (1, ?, ?)'
    ).run(nowIso, adminId);

    recordAdminAudit({
      adminId,
      action: 'admin_bootstrap_created',
      targetType: 'profile',
      targetId: adminId,
      metadata: { via: 'startup_bootstrap' },
    });

    return { created: true, reason: 'created', adminId };
  });
}

export function createServerAdmin(input: CreateServerAdminInput): CreateServerAdminResult {
  const email = input.email.trim().toLowerCase();
  const password = input.password;
  const fullName = (input.fullName || 'Platform Admin').trim() || 'Platform Admin';
  const promote = Boolean(input.promote);

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Provide a valid admin email address.');
  }
  if (!password || password.length < 12) {
    throw new Error('Admin password must be at least 12 characters long.');
  }

  const existing = db
    .prepare('SELECT id, role FROM profiles WHERE email = ?')
    .get(email) as { id: string; role: string } | undefined;

  const nowIso = new Date().toISOString();
  const passwordHash = hashPassword(password);

  if (existing) {
    if (existing.role !== 'admin' && !promote) {
      throw new Error(
        `Account ${email} already exists with role "${existing.role}". Pass --promote to upgrade it to admin.`
      );
    }

    db.prepare(
      `UPDATE profiles
       SET full_name = ?, role = 'admin', host_status = 'approved', is_suspended = 0, password_hash = ?
       WHERE id = ?`
    ).run(fullName, passwordHash, existing.id);

    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(existing.id);

    recordAdminAudit({
      adminId: existing.id,
      action: existing.role === 'admin' ? 'admin_password_rotated' : 'admin_promoted',
      targetType: 'profile',
      targetId: existing.id,
      metadata: { email, via: 'server_cli' },
    });

    return { adminId: existing.id, email, updated: true };
  }

  const adminId = generateId('usr');
  db.prepare(
    `INSERT INTO profiles (id, full_name, email, password_hash, role, host_status, is_suspended, consent_accepted_at, created_at)
     VALUES (?, ?, ?, ?, 'admin', 'approved', 0, ?, ?)`
  ).run(adminId, fullName, email, passwordHash, nowIso, nowIso);

  recordAdminAudit({
    adminId,
    action: 'admin_created',
    targetType: 'profile',
    targetId: adminId,
    metadata: { email, via: 'server_cli' },
  });

  return { adminId, email, updated: false };
}

export async function bootstrapFirstAdminFromEnvAsync(): Promise<BootstrapAdminResult> {
  if (getDatabaseDriver() === 'postgres') {
    return pgBootstrapFirstAdmin();
  }
  return bootstrapFirstAdminFromEnv();
}

export async function createServerAdminAsync(
  input: CreateServerAdminInput
): Promise<CreateServerAdminResult> {
  if (getDatabaseDriver() === 'postgres') {
    return pgCreateOrRotateServerAdmin(input);
  }
  return createServerAdmin(input);
}

function parseCliArgs(argv: string[]) {
  let email = process.env.ADMIN_EMAIL || '';
  let password = process.env.ADMIN_PASSWORD || '';
  let fullName = process.env.ADMIN_NAME || 'Platform Admin';
  let promote = false;
  let passwordStdin = false;
  let usedArgvPassword = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--email' && argv[i + 1]) {
      email = argv[++i];
    } else if (arg.startsWith('--email=')) {
      email = arg.slice('--email='.length);
    } else if (arg === '--password' && argv[i + 1]) {
      password = argv[++i];
      usedArgvPassword = true;
    } else if (arg.startsWith('--password=')) {
      password = arg.slice('--password='.length);
      usedArgvPassword = true;
    } else if (arg === '--password-stdin') {
      passwordStdin = true;
    } else if (arg === '--name' && argv[i + 1]) {
      fullName = argv[++i];
    } else if (arg.startsWith('--name=')) {
      fullName = arg.slice('--name='.length);
    } else if (arg === '--promote') {
      promote = true;
    }
  }

  return { email, password, fullName, promote, passwordStdin, usedArgvPassword };
}

function readPasswordFromStdin(): string {
  const raw = fs.readFileSync(0, 'utf8');
  return raw.replace(/\r?\n$/, '');
}

async function promptVisible(question: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY),
  });
  try {
    return await new Promise<string>((resolve) => {
      rl.question(question, (answer) => resolve(answer.trim()));
    });
  } finally {
    rl.close();
  }
}

async function promptHidden(question: string): Promise<string> {
  let muted = false;
  const mutedOut = new Writable({
    write(chunk, encoding, callback) {
      if (!muted) {
        process.stdout.write(chunk, encoding);
      }
      callback();
    },
  });
  const rl = readline.createInterface({
    input: process.stdin,
    output: mutedOut,
    terminal: Boolean(process.stdin.isTTY),
  });
  try {
    return await new Promise<string>((resolve) => {
      process.stdout.write(question);
      muted = true;
      rl.question('', (answer) => {
        muted = false;
        process.stdout.write('\n');
        resolve(answer);
      });
    });
  } finally {
    rl.close();
  }
}

function printUsage() {
  console.error(
    [
      'Usage (server-only admin provisioning):',
      '  Interactive (masked password prompt): npm run create-admin -- --email admin@example.ls',
      '  Piped secret stdin:                   printf "%s\\n" "$ADMIN_PASS" | npm run create-admin -- --email admin@example.ls --password-stdin',
      '  Environment secret injection:         ADMIN_EMAIL=admin@example.ls ADMIN_PASSWORD=... npm run create-admin',
      'Options: [--name "Platform Admin"] [--promote]',
    ].join('\n')
  );
}

async function runCli() {
  let driver: 'sqlite' | 'postgres' = 'sqlite';
  try {
    driver = assertDatabaseDriverSupportedForStartup();
    if (driver === 'postgres') {
      await initPgPool();
      await ensurePgSchemaMigrated();
    } else {
      initDatabase();
    }
    const args = parseCliArgs(process.argv.slice(2));

    if (args.usedArgvPassword) {
      console.warn(
        'Security notice: avoid passing --password in command arguments; prefer interactive prompt, --password-stdin, or ADMIN_PASSWORD.'
      );
    }

    if (!args.email && process.stdin.isTTY && !args.passwordStdin) {
      args.email = await promptVisible('Admin email: ');
      const enteredName = await promptVisible(`Full name [${args.fullName}]: `);
      if (enteredName) args.fullName = enteredName;
    }

    if (args.passwordStdin) {
      args.password = readPasswordFromStdin();
    } else if (!args.password && process.stdin.isTTY) {
      const p1 = await promptHidden('Admin password (min 12 chars, hidden): ');
      const p2 = await promptHidden('Confirm admin password: ');
      if (p1 !== p2) {
        throw new Error('Passwords do not match.');
      }
      args.password = p1;
    }

    if (!args.email || !args.password) {
      printUsage();
      process.exitCode = 1;
      return;
    }

    const result = await createServerAdminAsync(args);
    console.log(
      result.updated
        ? `Updated admin account ${result.email} (${result.adminId}). Existing sessions revoked.`
        : `Created admin account ${result.email} (${result.adminId}).`
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  } finally {
    if (driver === 'postgres') {
      await closePgPool();
    } else {
      closeDatabase();
    }
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  void runCli();
}
