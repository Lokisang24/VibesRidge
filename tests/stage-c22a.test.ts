import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../server/app.ts';
import { createServerAdminAsync } from '../server/create-admin.ts';
import { sha256 } from '../server/crypto.ts';
import { closeDatabase, db, initDatabase } from '../server/db.ts';
import {
  createPublicKeyEncryptedSqliteBackupBuffer,
  decryptPublicKeyEncryptedBackupBuffer,
  validateRsa4096PublicKeyPem,
} from '../server/db-backup.ts';
import {
  assertValidPassphraseStrength,
  cleanupCreatedArtifacts,
  createHiddenTtySession,
  decryptAndVerifyOfflineBackup,
  enforcePrivatePathPermissions,
  generateEncryptedRsa4096KeyPair,
  getTrustedWindowsExecutablePath,
  parseOfflineCliArgs,
  validateExpectedCountsPreDecrypt,
  validateExpectedRolesPreDecrypt,
  validateExpectedSha256PreDecrypt,
} from '../tools/vibesridge-backup-offline.mjs';

class TestCookieJar {
  private readonly cookies = new Map<string, string>();
  csrfToken = '';

  capture(res: Response) {
    const setCookies =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : res.headers.get('set-cookie')
          ? [res.headers.get('set-cookie') as string]
          : [];
    for (const raw of setCookies) {
      const first = raw.split(';')[0] || '';
      const eq = first.indexOf('=');
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const val = first.slice(eq + 1).trim();
      if (val) this.cookies.set(name, val);
      else this.cookies.delete(name);
    }
  }

  header(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }
}

describe('Stage C.2.2A Temporary Encrypted SQLite Backup Export & Offline Utility', () => {
  const tempDirs: string[] = [];
  const origEnv = {
    NODE_ENV: process.env.NODE_ENV,
    DB_DRIVER: process.env.DB_DRIVER,
    DATABASE_URL: process.env.DATABASE_URL,
    EVENTIFY_DB_PATH: process.env.EVENTIFY_DB_PATH,
    SESSION_SECRET: process.env.SESSION_SECRET,
    APP_URL: process.env.APP_URL,
    ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS,
    PAID_PAYMENTS_ENABLED: process.env.PAID_PAYMENTS_ENABLED,
    ENABLE_DEMO_SEED: process.env.ENABLE_DEMO_SEED,
    ADMIN_BOOTSTRAP_ENABLED: process.env.ADMIN_BOOTSTRAP_ENABLED,
  };

  let dbDir = '';
  let dbPath = '';
  let server: http.Server;
  let baseUrl = '';
  let backupsBefore: string[] = [];

  let rsa4096KeyPairA: { publicKey: string; privateKey: string };
  let rsa4096KeyPairB: { publicKey: string; privateKey: string };
  let rsa2048KeyPair: { publicKey: string; privateKey: string };
  let ecKeyPair: { publicKey: string; privateKey: string };

  const adminEmail = 'backup-admin@eventify.ls';
  const adminPassword = 'StrongAdminPassword123!';

  before(async () => {
    backupsBefore = fs.existsSync('backups') ? fs.readdirSync('backups') : [];
    dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eventify-c22a-suite-'));
    tempDirs.push(dbDir);
    dbPath = path.join(dbDir, 'suite.db');

    process.env.NODE_ENV = 'development';
    process.env.DB_DRIVER = 'sqlite';
    delete process.env.DATABASE_URL;
    process.env.EVENTIFY_DB_PATH = dbPath;
    process.env.SESSION_SECRET = 'stage-c22a-test-session-secret-0123456789abcdef';
    process.env.PAID_PAYMENTS_ENABLED = 'false';
    process.env.ENABLE_DEMO_SEED = 'false';
    process.env.ADMIN_BOOTSTRAP_ENABLED = 'false';

    rsa4096KeyPairA = crypto.generateKeyPairSync('rsa', {
      modulusLength: 4096,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    rsa4096KeyPairB = crypto.generateKeyPairSync('rsa', {
      modulusLength: 4096,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    rsa2048KeyPair = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    ecKeyPair = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    initDatabase(dbPath);
    await createServerAdminAsync({
      fullName: 'Backup Admin',
      email: adminEmail,
      password: adminPassword,
    });

    const app = createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl =
      addr && typeof addr === 'object' ? `http://127.0.0.1:${addr.port}` : 'http://127.0.0.1:0';
    process.env.APP_URL = baseUrl;
    process.env.ALLOWED_ORIGINS = baseUrl;
  });

  after(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    closeDatabase();
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function requestRaw(
    jar: TestCookieJar,
    method: string,
    urlPath: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {}
  ) {
    const headers: Record<string, string> = {
      Origin: baseUrl,
      ...extraHeaders,
    };
    const cookieHeader = jar.header();
    if (cookieHeader) headers.Cookie = cookieHeader;
    if (method !== 'GET' && method !== 'HEAD') {
      if (jar.csrfToken && !('x-csrf-token' in headers)) {
        headers['x-csrf-token'] = jar.csrfToken;
      }
      if (body !== undefined && !('Content-Type' in headers)) {
        headers['Content-Type'] = 'application/json';
      }
    }
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    jar.capture(res);
    const ab = await res.arrayBuffer();
    const buf = Buffer.from(ab);
    let json: Record<string, unknown> = {};
    const ctype = res.headers.get('content-type') || '';
    if (ctype.includes('application/json')) {
      try {
        json = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
      } catch {
        json = {};
      }
    }
    if (typeof json.csrfToken === 'string' && json.csrfToken) {
      jar.csrfToken = json.csrfToken;
    }
    return { status: res.status, headers: res.headers, buf, json };
  }

  it('41. rejects unauthorized, attendee, host, CSRF-invalid, untrusted-origin, and expired-session export requests', async () => {
    const anonJar = new TestCookieJar();
    await requestRaw(anonJar, 'GET', '/api/auth/csrf');

    // Unauthenticated rejected (401)
    const unauthRes = await requestRaw(anonJar, 'POST', '/api/admin/backup/encrypted-export', {
      currentPassword: adminPassword,
      publicKeyPem: rsa4096KeyPairA.publicKey,
    });
    assert.equal(unauthRes.status, 401);

    // Register attendee -> rejected (403)
    const attendeeJar = new TestCookieJar();
    await requestRaw(attendeeJar, 'GET', '/api/auth/csrf');
    const regRes = await requestRaw(attendeeJar, 'POST', '/api/auth/register', {
      fullName: 'Attendee User',
      email: 'attendee-c22a@eventify.ls',
      password: 'AttendeePassword123!',
      mobileNumber: '5900 1111',
      consentAccepted: true,
    });
    assert.equal(regRes.status, 201);

    const attendeeExport = await requestRaw(
      attendeeJar,
      'POST',
      '/api/admin/backup/encrypted-export',
      {
        currentPassword: 'AttendeePassword123!',
        publicKeyPem: rsa4096KeyPairA.publicKey,
      }
    );
    assert.equal(attendeeExport.status, 403);

    // Promote user to approved host -> still rejected (403)
    const hostJar = new TestCookieJar();
    await requestRaw(hostJar, 'GET', '/api/auth/csrf');
    const hostReg = await requestRaw(hostJar, 'POST', '/api/auth/register', {
      fullName: 'Approved Host User',
      email: 'host-c22a@eventify.ls',
      password: 'HostPassword123!',
      mobileNumber: '5900 2222',
      consentAccepted: true,
    });
    assert.equal(hostReg.status, 201);
    db.prepare("UPDATE profiles SET role = 'host', host_status = 'approved' WHERE email = ?").run(
      'host-c22a@eventify.ls'
    );

    const hostExport = await requestRaw(hostJar, 'POST', '/api/admin/backup/encrypted-export', {
      currentPassword: 'HostPassword123!',
      publicKeyPem: rsa4096KeyPairA.publicKey,
    });
    assert.equal(hostExport.status, 403);

    // Sign in as Admin
    const adminJar = new TestCookieJar();
    await requestRaw(adminJar, 'GET', '/api/auth/csrf');
    const loginRes = await requestRaw(adminJar, 'POST', '/api/auth/admin-login', {
      email: adminEmail,
      password: adminPassword,
    });
    assert.equal(loginRes.status, 200);

    // Missing/invalid CSRF rejected (403)
    const badCsrf = await requestRaw(
      adminJar,
      'POST',
      '/api/admin/backup/encrypted-export',
      {
        currentPassword: adminPassword,
        publicKeyPem: rsa4096KeyPairA.publicKey,
      },
      { 'x-csrf-token': 'invalid.token.sig' }
    );
    assert.equal(badCsrf.status, 403);

    // Untrusted origin rejected (403)
    const badOrigin = await requestRaw(
      adminJar,
      'POST',
      '/api/admin/backup/encrypted-export',
      {
        currentPassword: adminPassword,
        publicKeyPem: rsa4096KeyPairA.publicKey,
      },
      { Origin: 'https://evil.example.com' }
    );
    assert.equal(badOrigin.status, 403);

    // Expired admin session rejected (401)
    const expiredJar = new TestCookieJar();
    await requestRaw(expiredJar, 'GET', '/api/auth/csrf');
    const expLogin = await requestRaw(expiredJar, 'POST', '/api/auth/admin-login', {
      email: adminEmail,
      password: adminPassword,
    });
    assert.equal(expLogin.status, 200);
    const cookiePair = expiredJar
      .header()
      .split('; ')
      .find((c) => c.startsWith('vibesridge_session='));
    assert.ok(cookiePair);
    const sessionTokenRaw = decodeURIComponent(cookiePair.slice('vibesridge_session='.length));
    db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(
      new Date(Date.now() - 60_000).toISOString(),
      sha256(sessionTokenRaw)
    );
    const expiredExport = await requestRaw(
      expiredJar,
      'POST',
      '/api/admin/backup/encrypted-export',
      {
        currentPassword: adminPassword,
        publicKeyPem: rsa4096KeyPairA.publicKey,
      }
    );
    assert.equal(expiredExport.status, 401);
  });

  it('42. validates RSA-4096 public keys strictly and enforces production endpoint rejection', async () => {
    assert.throws(() => validateRsa4096PublicKeyPem(''), /required/i);
    assert.throws(() => validateRsa4096PublicKeyPem(rsa4096KeyPairA.privateKey), /private keys/i);
    assert.throws(() => validateRsa4096PublicKeyPem(rsa2048KeyPair.publicKey), /4096 bits/i);
    assert.throws(() => validateRsa4096PublicKeyPem(ecKeyPair.publicKey), /only rsa public keys/i);
    assert.throws(() => validateRsa4096PublicKeyPem('not-a-pem'), /SubjectPublicKeyInfo/i);

    const adminJar = new TestCookieJar();
    await requestRaw(adminJar, 'GET', '/api/auth/csrf');
    const loginRes = await requestRaw(adminJar, 'POST', '/api/auth/admin-login', {
      email: adminEmail,
      password: adminPassword,
    });
    assert.equal(loginRes.status, 200);

    // Reject private key submission via API (400)
    const privSubmit = await requestRaw(adminJar, 'POST', '/api/admin/backup/encrypted-export', {
      currentPassword: adminPassword,
      publicKeyPem: rsa4096KeyPairA.privateKey,
    });
    assert.equal(privSubmit.status, 400);
    assert.match(String(privSubmit.json.error), /private keys/i);

    // Reject RSA-2048 key via API (400)
    const weakSubmit = await requestRaw(adminJar, 'POST', '/api/admin/backup/encrypted-export', {
      currentPassword: adminPassword,
      publicKeyPem: rsa2048KeyPair.publicKey,
    });
    assert.equal(weakSubmit.status, 400);
    assert.match(String(weakSubmit.json.error), /4096/i);

    // Production guard disables overview flag & rejects export endpoint (403)
    process.env.NODE_ENV = 'production';
    try {
      const prodOverview = await requestRaw(adminJar, 'GET', '/api/admin/overview');
      assert.equal(prodOverview.status, 200);
      assert.equal(prodOverview.json.devSqliteBackupExportEnabled, false);

      const prodExport = await requestRaw(adminJar, 'POST', '/api/admin/backup/encrypted-export', {
        currentPassword: adminPassword,
        publicKeyPem: rsa4096KeyPairA.publicKey,
      });
      assert.equal(prodExport.status, 403);
      assert.match(String(prodExport.json.error), /disabled in production/i);
    } finally {
      process.env.NODE_ENV = 'development';
    }
  });

  it('43. enforces password reauthentication, rate limiting, unique DEK/IV, round-trip decryption, tamper rejection, DB preservation, and temp cleanup', async () => {
    const adminJar = new TestCookieJar();
    await requestRaw(adminJar, 'GET', '/api/auth/csrf');
    const loginRes = await requestRaw(adminJar, 'POST', '/api/auth/admin-login', {
      email: adminEmail,
      password: adminPassword,
    });
    assert.equal(loginRes.status, 200);

    // Capture baseline record counts before export
    const preProfileCount = (
      db.prepare('SELECT COUNT(*) AS c FROM profiles').get() as { c: number }
    ).c;
    const preRoles = db
      .prepare('SELECT role, COUNT(*) AS c FROM profiles GROUP BY role ORDER BY role')
      .all() as Array<{ role: string; c: number }>;

    // Missing password -> 400
    const missingPwd = await requestRaw(adminJar, 'POST', '/api/admin/backup/encrypted-export', {
      currentPassword: '',
      publicKeyPem: rsa4096KeyPairA.publicKey,
    });
    assert.equal(missingPwd.status, 400);

    // Wrong password -> 403
    const wrongPwd = await requestRaw(adminJar, 'POST', '/api/admin/backup/encrypted-export', {
      currentPassword: 'WrongAdminPassword999!',
      publicKeyPem: rsa4096KeyPairA.publicKey,
    });
    assert.equal(wrongPwd.status, 403);

    // Valid export #1
    const tmpBefore = fs
      .readdirSync(os.tmpdir())
      .filter((f) => f.startsWith('vibesridge-pke-snap-'));
    const export1 = await requestRaw(adminJar, 'POST', '/api/admin/backup/encrypted-export', {
      currentPassword: adminPassword,
      publicKeyPem: rsa4096KeyPairA.publicKey,
    });
    assert.equal(export1.status, 200);
    assert.equal(export1.headers.get('content-type'), 'application/octet-stream');
    assert.match(export1.headers.get('cache-control') || '', /no-store/i);
    assert.equal(export1.headers.get('pragma'), 'no-cache');
    assert.equal(export1.headers.get('x-content-type-options'), 'nosniff');
    const sha1 = export1.headers.get('x-backup-sha256') || '';
    const tablesHeader = JSON.parse(export1.headers.get('x-backup-tables-json') || '{}') as Record<
      string,
      number
    >;
    assert.match(sha1, /^[0-9a-f]{64}$/);
    assert.equal(tablesHeader.profiles, preProfileCount);

    // Valid export #2 -> must generate fresh DEK + fresh IV (different encrypted bytes)
    const export2 = await requestRaw(adminJar, 'POST', '/api/admin/backup/encrypted-export', {
      currentPassword: adminPassword,
      publicKeyPem: rsa4096KeyPairA.publicKey,
    });
    assert.equal(export2.status, 200);
    assert.equal(Buffer.compare(export1.buf, export2.buf) !== 0, true);

    // Verify no lingering temp snapshot files in os.tmpdir() and no files written into backups/
    const tmpAfter = fs
      .readdirSync(os.tmpdir())
      .filter((f) => f.startsWith('vibesridge-pke-snap-'));
    assert.deepEqual(tmpAfter, tmpBefore);
    const backupsAfter = fs.existsSync('backups') ? fs.readdirSync('backups') : [];
    assert.deepEqual(backupsAfter, backupsBefore);

    // Verify /backups/*.enc remains HTTP 404
    const disposition = export1.headers.get('content-disposition') || '';
    const fnameMatch = /filename="([^"]+)"/i.exec(disposition);
    const encFilename = fnameMatch?.[1] || 'backup.db.enc';
    const pubFetch = await requestRaw(adminJar, 'GET', `/backups/${encFilename}`);
    assert.equal(pubFetch.status, 404);

    // Decrypt & verify round-trip
    const restoredPath = path.join(dbDir, 'restored-roundtrip.db');
    const dec = decryptPublicKeyEncryptedBackupBuffer(
      export1.buf,
      rsa4096KeyPairA.privateKey,
      restoredPath
    );
    assert.equal(dec.integrityCheck, 'ok');
    assert.equal(dec.sha256, sha1);
    assert.equal(dec.tableCounts.profiles, preProfileCount);

    const restoredDb = new DatabaseSync(restoredPath, { readOnly: true });
    try {
      const restoredRoles = restoredDb
        .prepare('SELECT role, COUNT(*) AS c FROM profiles GROUP BY role ORDER BY role')
        .all() as Array<{ role: string; c: number }>;
      assert.deepEqual(restoredRoles, preRoles);
    } finally {
      restoredDb.close();
    }

    // Wrong private key rejected
    assert.throws(
      () => decryptPublicKeyEncryptedBackupBuffer(export1.buf, rsa4096KeyPairB.privateKey),
      /decryption failed/i
    );

    // Tampered ciphertext rejected
    const tamperedCipher = Buffer.from(export1.buf);
    tamperedCipher[tamperedCipher.length - 10] ^= 0xff;
    assert.throws(
      () => decryptPublicKeyEncryptedBackupBuffer(tamperedCipher, rsa4096KeyPairA.privateKey),
      /tampered/i
    );

    // Tampered header magic rejected
    const tamperedHeader = Buffer.from(export1.buf);
    tamperedHeader[0] ^= 0xff;
    assert.throws(
      () => decryptPublicKeyEncryptedBackupBuffer(tamperedHeader, rsa4096KeyPairA.privateKey),
      /header/i
    );

    // Verify audit log recorded both reauth failure and successful export (without secret leaks)
    const auditActions = db
      .prepare('SELECT action, metadata_json FROM admin_audit_log ORDER BY created_at DESC')
      .all() as Array<{ action: string; metadata_json: string }>;
    assert.ok(auditActions.some((a) => a.action === 'backup_export_reauth_failed'));
    const exportLog = auditActions.find((a) => a.action === 'export_encrypted_backup');
    assert.ok(exportLog);
    assert.equal(exportLog.metadata_json.includes(adminPassword), false);
    assert.equal(exportLog.metadata_json.includes('PRIVATE KEY'), false);

    // Verify standalone offline Windows CLI utility (encrypted PKCS#8 keygen + decrypt + full parity)
    const cliDir = path.join(dbDir, 'offline-cli');
    const cliKeyPass = 'TestOfflineKeyPass!2026#Strong';
    const cliKeygenOut = execFileSync(
      process.execPath,
      [
        path.resolve('tools/vibesridge-backup-offline.mjs'),
        'keygen',
        '--out-dir',
        cliDir,
        '--passphrase-stdin',
      ],
      { encoding: 'utf8', input: `${cliKeyPass}\n${cliKeyPass}\n` }
    );
    const keygenJson = JSON.parse(cliKeygenOut) as {
      ok: boolean;
      privateKeyFormat: string;
      privateKeyPath: string;
      publicKeyPath: string;
    };
    assert.equal(keygenJson.ok, true);
    assert.equal(keygenJson.privateKeyFormat, 'encrypted-pkcs8-aes-256-cbc');
    const encPrivText = fs.readFileSync(keygenJson.privateKeyPath, 'utf8');
    assert.match(encPrivText, /^-----BEGIN ENCRYPTED PRIVATE KEY-----/);

    const cliPubPem = fs.readFileSync(keygenJson.publicKeyPath, 'utf8');
    const directRes = createPublicKeyEncryptedSqliteBackupBuffer(dbPath, cliPubPem);
    const cliEncPath = path.join(cliDir, directRes.filename);
    const cliRestoredPath = path.join(cliDir, 'cli-restored.db');
    fs.writeFileSync(cliEncPath, directRes.encryptedBuffer);

    const expectedRoleMap: Record<string, number> = {};
    for (const r of preRoles) {
      expectedRoleMap[r.role] = r.c;
    }

    const cliDecOut = execFileSync(
      process.execPath,
      [
        path.resolve('tools/vibesridge-backup-offline.mjs'),
        'decrypt',
        '--in',
        cliEncPath,
        '--key',
        keygenJson.privateKeyPath,
        '--expected-sha256',
        directRes.sha256,
        '--expected-counts',
        JSON.stringify(directRes.tableCounts),
        '--expected-roles',
        JSON.stringify(expectedRoleMap),
        '--retain-plaintext',
        '--out',
        cliRestoredPath,
        '--passphrase-stdin',
      ],
      { encoding: 'utf8', input: `${cliKeyPass}\n` }
    );
    const cliDecJson = JSON.parse(cliDecOut) as {
      ok: boolean;
      integrityCheck: string;
      tableParityVerified: boolean;
      roleParityVerified: boolean;
      plaintextRetained: boolean;
      retainedPlaintextPath: string | null;
      tableCounts: Record<string, number>;
    };
    assert.equal(cliDecJson.ok, true);
    assert.equal(cliDecJson.integrityCheck, 'ok');
    assert.equal(cliDecJson.tableParityVerified, true);
    assert.equal(cliDecJson.roleParityVerified, true);
    assert.equal(cliDecJson.plaintextRetained, true);
    assert.ok(cliDecJson.retainedPlaintextPath);
    assert.equal(path.basename(cliDecJson.retainedPlaintextPath), 'cli-restored.db');
    assert.ok(
      path.basename(path.dirname(cliDecJson.retainedPlaintextPath)).startsWith('vibesridge-plaintext-')
    );
    assert.equal(path.dirname(path.dirname(cliDecJson.retainedPlaintextPath)), path.resolve(cliDir));
    assert.equal(fs.existsSync(cliDecJson.retainedPlaintextPath), true);
    assert.equal(fs.existsSync(cliRestoredPath), false);
    assert.equal(cliDecJson.tableCounts.profiles, preProfileCount);

    // Verify repeated invalid passwords trigger 429 rate limiting (maxAttempts = 5 after reset)
    for (let i = 0; i < 5; i++) {
      const failAttempt = await requestRaw(
        adminJar,
        'POST',
        '/api/admin/backup/encrypted-export',
        {
          currentPassword: 'WrongPasswordLoop!',
          publicKeyPem: rsa4096KeyPairA.publicKey,
        }
      );
      assert.equal(failAttempt.status, 403);
    }
    const rateLimited = await requestRaw(adminJar, 'POST', '/api/admin/backup/encrypted-export', {
      currentPassword: adminPassword,
      publicKeyPem: rsa4096KeyPairA.publicKey,
    });
    assert.equal(rateLimited.status, 429);
    assert.ok(Number(rateLimited.headers.get('retry-after')) >= 1);

    // Verify existing database records preserved intact after all export operations
    const postProfileCount = (
      db.prepare('SELECT COUNT(*) AS c FROM profiles').get() as { c: number }
    ).c;
    assert.equal(postProfileCount, preProfileCount);
  });

  it('44. hardens offline utility against invalid CLI flags, weak passphrases, wrong passphrases/keys, incomplete counts, role mismatches, collisions, ACL failures, and cleanup', async () => {
    // 1. Strict CLI parser rejections (unknown flags, --force removed, --passphrase forbidden, conflicting options)
    assert.throws(() => parseOfflineCliArgs([]), /Command required/i);
    assert.throws(() => parseOfflineCliArgs(['unknown']), /Unknown command/i);
    assert.throws(() => parseOfflineCliArgs(['keygen', '--out-dir', '/tmp/x', '--force']), /removed/i);
    assert.throws(
      () => parseOfflineCliArgs(['keygen', '--out-dir', '/tmp/x', '--passphrase', 'secret']),
      /forbidden/i
    );
    assert.throws(
      () => parseOfflineCliArgs(['decrypt', '--in', 'a', '--key', 'b', '--password', 'secret']),
      /forbidden/i
    );
    assert.throws(() => parseOfflineCliArgs(['keygen', '--out-dir', '/tmp/x', '--bogus']), /Unknown flag/i);
    assert.throws(() => parseOfflineCliArgs(['decrypt', '--in']), /Missing value/i);
    assert.throws(() => parseOfflineCliArgs(['decrypt', '--in', 'a', '--in', 'b', '--key', 'k']), /Duplicate flag/i);
    assert.throws(
      () => parseOfflineCliArgs(['decrypt', '--in', 'a', '--key', 'k', '--out', 'out.db']),
      /Conflicting options/i
    );
    assert.throws(
      () => parseOfflineCliArgs(['decrypt', '--in', 'a', '--key', 'k', '--retain-plaintext']),
      /Conflicting options/i
    );

    // 2. Passphrase strength enforcement
    assert.throws(() => assertValidPassphraseStrength('short'), /12 characters/i);
    assert.throws(() => assertValidPassphraseStrength('aaaaaaaaaaaa'), /repetitive/i);
    assert.throws(() => assertValidPassphraseStrength('onlylowercase1'), /3 character classes/i);

    // 3. Pre-decryption expected SHA-256 / counts / roles validation
    assert.throws(() => validateExpectedSha256PreDecrypt(''), /64 hexadecimal/i);
    assert.throws(() => validateExpectedSha256PreDecrypt('xyz'), /64 hexadecimal/i);
    assert.throws(() => validateExpectedCountsPreDecrypt(''), /cannot be empty/i);
    assert.throws(() => validateExpectedCountsPreDecrypt('{bad json'), /malformed/i);
    assert.throws(() => validateExpectedCountsPreDecrypt('{}'), /cannot be empty/i);
    assert.throws(() => validateExpectedCountsPreDecrypt('[]'), /JSON object/i);
    assert.throws(() => validateExpectedCountsPreDecrypt('{"profiles":-1}'), /non-negative integer/i);
    assert.throws(() => validateExpectedCountsPreDecrypt('{"profiles":"2"}'), /non-negative integer/i);
    assert.throws(() => validateExpectedCountsPreDecrypt('{"profiles":1.5}'), /non-negative integer/i);
    assert.throws(
      () => validateExpectedRolesPreDecrypt('{"admin":2}', { profiles: 1 }),
      /conflict/i
    );

    // 4. Synthetic SQLite DB (including a quoted/spaced table identifier) + disposable encrypted keys
    const synthDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eventify-c22a-synth-'));
    tempDirs.push(synthDir);
    const synthDbPath = path.join(synthDir, 'synthetic.db');
    const synthConn = new DatabaseSync(synthDbPath);
    try {
      synthConn.exec(`
        CREATE TABLE profiles (id TEXT PRIMARY KEY, role TEXT NOT NULL, host_status TEXT NOT NULL, is_suspended INTEGER NOT NULL);
        CREATE TABLE "weird""table" (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
        INSERT INTO profiles VALUES ('u1', 'admin', 'approved', 0);
        INSERT INTO profiles VALUES ('u2', 'attendee', 'none', 0);
        INSERT INTO profiles VALUES ('u3', 'host', 'approved', 0);
        INSERT INTO "weird""table" VALUES (1, 'row1');
      `);
    } finally {
      synthConn.close();
    }

    const keyDir1 = path.join(synthDir, 'keys1');
    const keyDir2 = path.join(synthDir, 'keys2');
    const pass1 = 'SyntheticKeyPass!2026#Alpha';
    const pass2 = 'SyntheticKeyPass!2026#Bravo';
    const k1 = await generateEncryptedRsa4096KeyPair({ outDirInput: keyDir1, passphrase: pass1 });
    const k2 = await generateEncryptedRsa4096KeyPair({ outDirInput: keyDir2, passphrase: pass2 });

    // Re-running keygen on an existing folder creates a fresh dedicated private subdirectory rather than overwriting
    const k1Second = await generateEncryptedRsa4096KeyPair({ outDirInput: keyDir1, passphrase: pass1 });
    assert.notEqual(k1Second.keyDir, k1.keyDir);
    assert.equal(path.dirname(k1Second.keyDir), path.resolve(keyDir1));
    assert.match(path.basename(k1Second.keyDir), /^vibesridge-keys-/);
    assert.equal(fs.existsSync(k1.privateKeyPath), true);

    const pub1 = fs.readFileSync(k1.publicKeyPath, 'utf8');
    const synthBackup = createPublicKeyEncryptedSqliteBackupBuffer(synthDbPath, pub1);
    const encFilePath = path.join(synthDir, 'synthetic.db.enc');
    fs.writeFileSync(encFilePath, synthBackup.encryptedBuffer);

    // 5. Verify without --retain-plaintext -> read-only temp verification, plaintextRetained=false, unverified status when expected-counts/roles omitted
    const tmpBeforeVerify = fs
      .readdirSync(os.tmpdir())
      .filter((n) => n.startsWith('vibesridge-verify-'));
    const verifyOnlyRes = await decryptAndVerifyOfflineBackup({
      inPath: encFilePath,
      keyPath: k1.privateKeyPath,
      passphrase: pass1,
    });
    assert.equal(verifyOnlyRes.ok, true);
    assert.equal(verifyOnlyRes.integrityCheck, 'ok');
    assert.equal(verifyOnlyRes.plaintextRetained, false);
    assert.equal(verifyOnlyRes.retainedPlaintextPath, null);
    assert.equal(verifyOnlyRes.tableParityVerified, false);
    assert.equal(verifyOnlyRes.tableParityStatus, 'unverified');
    assert.equal(verifyOnlyRes.roleParityVerified, false);
    assert.equal(verifyOnlyRes.roleParityStatus, 'unverified');
    assert.equal(verifyOnlyRes.tableCounts['weird"table'], 1);
    assert.deepEqual(
      fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('vibesridge-verify-')),
      tmpBeforeVerify
    );

    // 6. Wrong passphrase & wrong private key & unencrypted key rejection
    await assert.rejects(
      () =>
        decryptAndVerifyOfflineBackup({
          inPath: encFilePath,
          keyPath: k1.privateKeyPath,
          passphrase: 'WrongPassphrase!2026#Oops',
        }),
      /wrong passphrase/i
    );
    await assert.rejects(
      () =>
        decryptAndVerifyOfflineBackup({
          inPath: encFilePath,
          keyPath: k2.privateKeyPath,
          passphrase: pass2,
        }),
      /Private key decryption failed/i
    );
    const unencKeyPath = path.join(synthDir, 'unencrypted.pem');
    fs.writeFileSync(unencKeyPath, rsa4096KeyPairA.privateKey);
    await assert.rejects(
      () =>
        decryptAndVerifyOfflineBackup({
          inPath: encFilePath,
          keyPath: unencKeyPath,
          passphrase: pass1,
        }),
      /encrypted PKCS#8/i
    );

    // 7. Tampered & malformed encrypted backup rejection
    const truncatedPath = path.join(synthDir, 'truncated.db.enc');
    fs.writeFileSync(truncatedPath, synthBackup.encryptedBuffer.subarray(0, 20));
    await assert.rejects(
      () =>
        decryptAndVerifyOfflineBackup({
          inPath: truncatedPath,
          keyPath: k1.privateKeyPath,
          passphrase: pass1,
        }),
      /truncated/i
    );

    const tamperedPath = path.join(synthDir, 'tampered.db.enc');
    const tamperedBytes = Buffer.from(synthBackup.encryptedBuffer);
    tamperedBytes[tamperedBytes.length - 8] ^= 0xff;
    fs.writeFileSync(tamperedPath, tamperedBytes);
    await assert.rejects(
      () =>
        decryptAndVerifyOfflineBackup({
          inPath: tamperedPath,
          keyPath: k1.privateKeyPath,
          passphrase: pass1,
        }),
      /tampered/i
    );

    // 8. Incomplete/partial expected counts & role mismatches fail + clean up temp files without creating output
    const neverCreatedOut = path.join(synthDir, 'should-not-exist.db');
    await assert.rejects(
      () =>
        decryptAndVerifyOfflineBackup({
          inPath: encFilePath,
          keyPath: k1.privateKeyPath,
          passphrase: pass1,
          expectedCountsRaw: JSON.stringify({ profiles: 3 }), // missing weird"table
          retainPlaintext: true,
          outPath: neverCreatedOut,
        }),
      /incomplete or extra keys/i
    );
    assert.equal(fs.existsSync(neverCreatedOut), false);

    await assert.rejects(
      () =>
        decryptAndVerifyOfflineBackup({
          inPath: encFilePath,
          keyPath: k1.privateKeyPath,
          passphrase: pass1,
          expectedCountsRaw: JSON.stringify(synthBackup.tableCounts),
          expectedRolesRaw: JSON.stringify({ admin: 2, attendee: 1, host: 0 }),
          retainPlaintext: true,
          outPath: neverCreatedOut,
        }),
      /role parity/i
    );
    assert.equal(fs.existsSync(neverCreatedOut), false);

    // 9. Output collision rejection & preserving pre-existing files
    await assert.rejects(
      () =>
        decryptAndVerifyOfflineBackup({
          inPath: encFilePath,
          keyPath: k1.privateKeyPath,
          passphrase: pass1,
          retainPlaintext: true,
          outPath: encFilePath,
        }),
      /collides/i
    );
    await assert.rejects(
      () =>
        decryptAndVerifyOfflineBackup({
          inPath: encFilePath,
          keyPath: k1.privateKeyPath,
          passphrase: pass1,
          retainPlaintext: true,
          outPath: k1.privateKeyPath,
        }),
      /collides/i
    );

    const existingSentinel = path.join(synthDir, 'pre-existing.db');
    fs.writeFileSync(existingSentinel, 'KEEP_ME');
    await assert.rejects(
      () =>
        decryptAndVerifyOfflineBackup({
          inPath: encFilePath,
          keyPath: k1.privateKeyPath,
          passphrase: pass1,
          retainPlaintext: true,
          outPath: existingSentinel,
        }),
      /Refusing to overwrite/i
    );
    assert.equal(fs.readFileSync(existingSentinel, 'utf8'), 'KEEP_ME');

    // 10. Simulated Windows (win32) ACL enforcement via trusted System32 paths & fail-safe cleanup
    const winKeyDir = path.join(synthDir, 'win-acl-pass');
    const winOk = await generateEncryptedRsa4096KeyPair({
      outDirInput: winKeyDir,
      passphrase: pass1,
      runtime: {
        platform: 'win32',
        execCmd(cmd: string, args: string[]) {
          if (cmd === 'C:\\Windows\\System32\\whoami.exe') {
            return '"WINPC\\TestUser","S-1-5-21-100-200-300-1001"';
          }
          if (cmd === 'C:\\Windows\\System32\\icacls.exe' && args.length === 1) {
            return `${args[0]} WINPC\\TestUser:(F)\nSuccessfully processed 1 files; Failed processing 0 files.`;
          }
          if (cmd === 'C:\\Windows\\System32\\icacls.exe') {
            return 'processed 1 files';
          }
          throw new Error(`Unexpected executable: ${cmd}`);
        },
      },
    });
    assert.equal(winOk.permissionProtection, 'windows-owner-acl');

    // Simulated Windows ACL leak (unexpected BUILTIN\Users ACE remains) must abort & delete created artifacts
    const winFailDir = path.join(synthDir, 'win-acl-fail');
    await assert.rejects(
      () =>
        generateEncryptedRsa4096KeyPair({
          outDirInput: winFailDir,
          passphrase: pass1,
          runtime: {
            platform: 'win32',
            execCmd(cmd: string, args: string[]) {
              if (cmd === 'C:\\Windows\\System32\\whoami.exe') {
                return '"WINPC\\TestUser","S-1-5-21-100-200-300-1001"';
              }
              if (cmd === 'C:\\Windows\\System32\\icacls.exe' && args.length === 1) {
                return `${args[0]} WINPC\\TestUser:(F)\n              BUILTIN\\Users:(RX)\n`;
              }
              return 'processed 1 files';
            },
          },
        }),
      /unexpected ACE principal/i
    );
    assert.equal(fs.existsSync(winFailDir), false);

    // Pre-existing unrelated directory + file remain untouched if ACL failure happens inside existing folder
    const existingWinFolder = path.join(synthDir, 'win-existing-folder');
    fs.mkdirSync(existingWinFolder, { recursive: true, mode: 0o755 });
    const unrelatedFile = path.join(existingWinFolder, 'unrelated.txt');
    fs.writeFileSync(unrelatedFile, 'UNCHANGED');
    const seenIcaclsTargets: string[] = [];
    await assert.rejects(
      () =>
        generateEncryptedRsa4096KeyPair({
          outDirInput: existingWinFolder,
          passphrase: pass1,
          runtime: {
            platform: 'win32',
            execCmd(cmd: string, args: string[]) {
              if (cmd === 'C:\\Windows\\System32\\whoami.exe') {
                return '"WINPC\\TestUser","S-1-5-21-100-200-300-1001"';
              }
              if (cmd === 'C:\\Windows\\System32\\icacls.exe') {
                seenIcaclsTargets.push(args[0]);
                throw new Error('icacls denied');
              }
              throw new Error(`Unexpected cmd: ${cmd}`);
            },
          },
        }),
      /icacls denied/i
    );
    assert.equal(fs.existsSync(existingWinFolder), true);
    assert.equal(fs.readFileSync(unrelatedFile, 'utf8'), 'UNCHANGED');
    assert.equal(seenIcaclsTargets.includes(path.resolve(existingWinFolder)), false);
  });

  it('45. surfaces temp cleanup failures without reporting ok:true and preserves original verification errors', async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eventify-c22a-cleanup-'));
    tempDirs.push(workDir);
    const synthDb = path.join(workDir, 'synth.db');
    const conn = new DatabaseSync(synthDb);
    try {
      conn.exec(`
        CREATE TABLE profiles (id TEXT PRIMARY KEY, role TEXT NOT NULL, host_status TEXT NOT NULL, is_suspended INTEGER NOT NULL);
        INSERT INTO profiles VALUES ('a1', 'admin', 'approved', 0);
      `);
    } finally {
      conn.close();
    }

    const pass = 'CleanupTestPass!2026#99';
    const keyRes = await generateEncryptedRsa4096KeyPair({
      outDirInput: path.join(workDir, 'keys'),
      passphrase: pass,
    });
    const backup = createPublicKeyEncryptedSqliteBackupBuffer(
      synthDb,
      fs.readFileSync(keyRes.publicKeyPath, 'utf8')
    );
    const encPath = path.join(workDir, 'cleanup.db.enc');
    fs.writeFileSync(encPath, backup.encryptedBuffer);

    // Track remaining leaked verify temp paths so test after-hook can clean them up safely
    const leakedTempPaths: string[] = [];

    // 1. Standalone cleanup failure during otherwise successful verification -> MUST reject, never resolve ok:true
    await assert.rejects(
      () =>
        decryptAndVerifyOfflineBackup({
          inPath: encPath,
          keyPath: keyRes.privateKeyPath,
          passphrase: pass,
          runtime: {
            unlinkFile(p: string) {
              leakedTempPaths.push(p);
              const err = Object.assign(new Error('EACCES simulated lock'), { code: 'EACCES' });
              throw err;
            },
          },
        }),
      (err: Error) => {
        assert.match(err.message, /Cleanup failed/i);
        assert.match(err.message, /verify\.db/);
        return true;
      }
    );
    assert.equal(leakedTempPaths.length, 1);
    assert.equal(fs.existsSync(leakedTempPaths[0]), true);
    const leakedDir = path.dirname(leakedTempPaths[0]);
    fs.rmSync(leakedDir, { recursive: true, force: true });

    // 2. Cleanup failure AFTER a parity verification failure -> MUST preserve original error AND report remaining temp path
    const leakedTempPaths2: string[] = [];
    await assert.rejects(
      () =>
        decryptAndVerifyOfflineBackup({
          inPath: encPath,
          keyPath: keyRes.privateKeyPath,
          passphrase: pass,
          expectedCountsRaw: JSON.stringify({ profiles: 999 }),
          runtime: {
            unlinkFile(p: string) {
              leakedTempPaths2.push(p);
              throw Object.assign(new Error('EBUSY simulated'), { code: 'EBUSY' });
            },
          },
        }),
      (err: Error) => {
        assert.match(err.message, /Table count parity count mismatch/i);
        assert.match(err.message, /Additional Cleanup failed/i);
        assert.match(err.message, /verify\.db/);
        return true;
      }
    );
    assert.equal(leakedTempPaths2.length, 1);
    fs.rmSync(path.dirname(leakedTempPaths2[0]), { recursive: true, force: true });
  });

  it('46. deletes only tracked artifacts with non-recursive directory removal, leaving unexpected contents untouched', async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eventify-c22a-nonrec-'));
    tempDirs.push(workDir);
    const synthDb = path.join(workDir, 'synth.db');
    const conn = new DatabaseSync(synthDb);
    try {
      conn.exec(`
        CREATE TABLE profiles (id TEXT PRIMARY KEY, role TEXT NOT NULL, host_status TEXT NOT NULL, is_suspended INTEGER NOT NULL);
        INSERT INTO profiles VALUES ('a1', 'admin', 'approved', 0);
      `);
    } finally {
      conn.close();
    }

    const pass = 'NonRecTestPass!2026#88';
    const keyRes = await generateEncryptedRsa4096KeyPair({
      outDirInput: path.join(workDir, 'keys'),
      passphrase: pass,
    });
    const backup = createPublicKeyEncryptedSqliteBackupBuffer(
      synthDb,
      fs.readFileSync(keyRes.publicKeyPath, 'utf8')
    );
    const encPath = path.join(workDir, 'nonrec.db.enc');
    fs.writeFileSync(encPath, backup.encryptedBuffer);

    let capturedTempDir = '';
    let unexpectedFilePath = '';
    await assert.rejects(
      () =>
        decryptAndVerifyOfflineBackup({
          inPath: encPath,
          keyPath: keyRes.privateKeyPath,
          passphrase: pass,
          runtime: {
            beforeTempCleanup({ tempBaseDir }: { tempBaseDir: string }) {
              capturedTempDir = tempBaseDir;
              unexpectedFilePath = path.join(tempBaseDir, 'unexpected-keep.txt');
              fs.writeFileSync(unexpectedFilePath, 'DO_NOT_DELETE');
            },
          },
        }),
      (err: Error) => {
        assert.match(err.message, /Cleanup failed/i);
        assert.match(err.message, /unexpected contents were left untouched/i);
        return true;
      }
    );

    assert.ok(capturedTempDir);
    assert.equal(fs.existsSync(path.join(capturedTempDir, 'verify.db')), false);
    assert.equal(fs.existsSync(unexpectedFilePath), true);
    assert.equal(fs.readFileSync(unexpectedFilePath, 'utf8'), 'DO_NOT_DELETE');
    fs.rmSync(capturedTempDir, { recursive: true, force: true });

    // Direct cleanupCreatedArtifacts unit verification
    const customDir = path.join(workDir, 'tracked-dir');
    fs.mkdirSync(customDir);
    const trackedFile = path.join(customDir, 'tracked.tmp');
    const untrackedFile = path.join(customDir, 'user-note.txt');
    fs.writeFileSync(trackedFile, '1');
    fs.writeFileSync(untrackedFile, 'KEEP');
    const cleanupErrs = cleanupCreatedArtifacts({
      createdFiles: [trackedFile],
      createdDirs: [customDir],
    });
    assert.equal(fs.existsSync(trackedFile), false);
    assert.equal(fs.existsSync(untrackedFile), true);
    assert.equal(cleanupErrs.length, 1);
    assert.equal(cleanupErrs[0].path, customDir);
    assert.match(cleanupErrs[0].reason, /unexpected contents were left untouched/i);
  });

  it('47. leaves pre-existing folder permissions untouched, uses fresh dedicated private subdirs, and refuses collisions before ACL changes', async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eventify-c22a-perms-'));
    tempDirs.push(workDir);

    const preExistingKeysBase = path.join(workDir, 'user-documents-keys');
    fs.mkdirSync(preExistingKeysBase, { mode: 0o755 });
    fs.chmodSync(preExistingKeysBase, 0o755);
    const beforeKeyBaseMode = fs.statSync(preExistingKeysBase).mode & 0o777;
    assert.equal(beforeKeyBaseMode, 0o755);

    const pass = 'PreExistingPerms!2026#77';
    const keyRes = await generateEncryptedRsa4096KeyPair({
      outDirInput: preExistingKeysBase,
      passphrase: pass,
    });
    assert.equal(fs.statSync(preExistingKeysBase).mode & 0o777, 0o755);
    assert.equal(path.dirname(keyRes.keyDir), path.resolve(preExistingKeysBase));
    assert.match(path.basename(keyRes.keyDir), /^vibesridge-keys-/);
    assert.equal(fs.statSync(keyRes.keyDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(keyRes.privateKeyPath).mode & 0o777, 0o600);

    // Same invariant under mocked win32: icacls.exe must NEVER be invoked on preExistingKeysBase
    const winIcaclsTargets: string[] = [];
    const winKeyRes = await generateEncryptedRsa4096KeyPair({
      outDirInput: preExistingKeysBase,
      passphrase: pass,
      runtime: {
        platform: 'win32',
        execCmd(cmd: string, args: string[]) {
          if (cmd.endsWith('\\whoami.exe')) {
            return '"WINPC\\Alice","S-1-5-21-1-2-3-1000"';
          }
          if (cmd.endsWith('\\icacls.exe')) {
            winIcaclsTargets.push(path.resolve(args[0]));
            if (args.length === 1) {
              return `${args[0]} WINPC\\Alice:(F)\n`;
            }
            return 'ok';
          }
          throw new Error(`Unexpected cmd: ${cmd}`);
        },
      },
    });
    assert.equal(winIcaclsTargets.includes(path.resolve(preExistingKeysBase)), false);
    assert.equal(winIcaclsTargets.includes(path.resolve(winKeyRes.keyDir)), true);
    assert.equal(winIcaclsTargets.includes(path.resolve(winKeyRes.privateKeyPath)), true);

    // Pre-existing plaintext parent folder permissions also untouched when using --retain-plaintext --out
    const synthDb = path.join(workDir, 'synth.db');
    const conn = new DatabaseSync(synthDb);
    try {
      conn.exec(`
        CREATE TABLE profiles (id TEXT PRIMARY KEY, role TEXT NOT NULL, host_status TEXT NOT NULL, is_suspended INTEGER NOT NULL);
        INSERT INTO profiles VALUES ('a1', 'admin', 'approved', 0);
      `);
    } finally {
      conn.close();
    }
    const backup = createPublicKeyEncryptedSqliteBackupBuffer(
      synthDb,
      fs.readFileSync(keyRes.publicKeyPath, 'utf8')
    );
    const encPath = path.join(workDir, 'perms.db.enc');
    fs.writeFileSync(encPath, backup.encryptedBuffer);

    const preExistingOutBase = path.join(workDir, 'user-documents-out');
    fs.mkdirSync(preExistingOutBase, { mode: 0o755 });
    fs.chmodSync(preExistingOutBase, 0o755);

    const decWinIcaclsTargets: string[] = [];
    const decRes = await decryptAndVerifyOfflineBackup({
      inPath: encPath,
      keyPath: keyRes.privateKeyPath,
      passphrase: pass,
      retainPlaintext: true,
      outPath: path.join(preExistingOutBase, 'restored.db'),
      runtime: {
        platform: 'win32',
        execCmd(cmd: string, args: string[]) {
          if (cmd.endsWith('\\whoami.exe')) {
            return '"WINPC\\Alice","S-1-5-21-1-2-3-1000"';
          }
          if (cmd.endsWith('\\icacls.exe')) {
            decWinIcaclsTargets.push(path.resolve(args[0]));
            if (args.length === 1) {
              return `${args[0]} WINPC\\Alice:(F)\n`;
            }
            return 'ok';
          }
          throw new Error(`Unexpected cmd: ${cmd}`);
        },
      },
    });
    assert.ok(decRes.retainedPlaintextPath);
    assert.equal(path.basename(decRes.retainedPlaintextPath), 'restored.db');
    assert.match(path.basename(path.dirname(decRes.retainedPlaintextPath)), /^vibesridge-plaintext-/);
    assert.equal(
      path.dirname(path.dirname(decRes.retainedPlaintextPath)),
      path.resolve(preExistingOutBase)
    );
    assert.equal(decWinIcaclsTargets.includes(path.resolve(preExistingOutBase)), false);
    assert.equal(decWinIcaclsTargets.includes(path.dirname(decRes.retainedPlaintextPath)), true);
    assert.equal(decWinIcaclsTargets.includes(decRes.retainedPlaintextPath), true);

    // Collision check refuses BEFORE any icacls/chmod is ever attempted
    const existingCollisionFile = path.join(preExistingOutBase, 'collide.db');
    fs.writeFileSync(existingCollisionFile, 'EXISTING');
    let anyAclCalledOnCollision = false;
    await assert.rejects(
      () =>
        decryptAndVerifyOfflineBackup({
          inPath: encPath,
          keyPath: keyRes.privateKeyPath,
          passphrase: pass,
          retainPlaintext: true,
          outPath: existingCollisionFile,
          runtime: {
            platform: 'win32',
            execCmd() {
              anyAclCalledOnCollision = true;
              return '';
            },
          },
        }),
      /Refusing to overwrite/i
    );
    assert.equal(anyAclCalledOnCollision, false);

    // Keygen on a symlink or regular file path refuses BEFORE any permission change
    const targetFileAsDir = path.join(workDir, 'not-a-dir.txt');
    fs.writeFileSync(targetFileAsDir, 'file');
    let anyAclCalledOnBadKeyDir = false;
    await assert.rejects(
      () =>
        generateEncryptedRsa4096KeyPair({
          outDirInput: targetFileAsDir,
          passphrase: pass,
          runtime: {
            platform: 'win32',
            execCmd() {
              anyAclCalledOnBadKeyDir = true;
              return '';
            },
          },
        }),
      /not a regular directory/i
    );
    assert.equal(anyAclCalledOnBadKeyDir, false);
  });

  it('48. handles multi-character pasted hidden TTY input, Backspace, CRLF across confirmations, Ctrl+C cancellation, and terminal state restoration', async () => {
    class MockTtyIn extends EventEmitter {
      isTTY = true;
      isRaw = false;
      encoding = '';
      paused = false;
      resumed = false;
      setRawMode(val: boolean) {
        this.isRaw = val;
      }
      setEncoding(enc: string) {
        this.encoding = enc;
      }
      resume() {
        this.resumed = true;
        this.paused = false;
      }
      pause() {
        this.paused = true;
      }
    }

    const createOutSpy = () => {
      let text = '';
      return {
        write(s: string) {
          text += s;
        },
        get text() {
          return text;
        },
      };
    };

    // 1. Pasted multi-char chunk containing both prompts separated by CRLF + Backspace/DEL editing
    const tty1 = new MockTtyIn();
    const out1 = createOutSpy();
    const session1 = createHiddenTtySession(tty1, out1);
    assert.equal(tty1.isRaw, true);
    assert.equal(tty1.resumed, true);

    const p1Promise = session1.readHiddenLine('Prompt 1: ');
    tty1.emit('data', 'MyPastedX\x7fPass!2026#A\r\nMyPasted\b\b\b\b\b\b\b\bMyPastedPass!2026#A\r\n');
    const line1 = await p1Promise;
    const line2 = await session1.readHiddenLine('Prompt 2: ');
    session1.close();

    assert.equal(line1, 'MyPastedPass!2026#A');
    assert.equal(line2, 'MyPastedPass!2026#A');
    assert.equal(tty1.isRaw, false);
    assert.equal(tty1.paused, true);
    assert.equal(out1.text.includes('MyPasted'), false); // never echoed passphrase

    // 2. Ctrl+C mid-input restores raw mode and pauses stream
    const tty2 = new MockTtyIn();
    const out2 = createOutSpy();
    const session2 = createHiddenTtySession(tty2, out2);
    const pCancel = session2.readHiddenLine('Enter: ');
    tty2.emit('data', 'partial-secret\u0003');
    try {
      await assert.rejects(() => pCancel, /Cancelled by user/i);
    } finally {
      session2.close();
    }
    assert.equal(tty2.isRaw, false);
    assert.equal(tty2.paused, true);
    assert.equal(tty2.listenerCount('data'), 0);

    // 3. Full keygen + decrypt interactive TTY flow (split chunks + CRLF confirmation + wrong confirmation restore)
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eventify-c22a-tty-'));
    tempDirs.push(workDir);
    const synthDb = path.join(workDir, 'synth.db');
    const conn = new DatabaseSync(synthDb);
    try {
      conn.exec(`
        CREATE TABLE profiles (id TEXT PRIMARY KEY, role TEXT NOT NULL, host_status TEXT NOT NULL, is_suspended INTEGER NOT NULL);
        INSERT INTO profiles VALUES ('a1', 'admin', 'approved', 0);
      `);
    } finally {
      conn.close();
    }

    const ttyMismatch = new MockTtyIn();
    const outMismatch = createOutSpy();
    const mismatchPromise = generateEncryptedRsa4096KeyPair({
      outDirInput: path.join(workDir, 'keys-mismatch'),
      runtime: { inStream: ttyMismatch, outStream: outMismatch },
    });
    ttyMismatch.emit('data', 'TtyStrongPass!2026#1\r\nMismatchPass!2026#2\r\n');
    await assert.rejects(() => mismatchPromise, /confirmation does not match/i);
    assert.equal(ttyMismatch.isRaw, false);
    assert.equal(ttyMismatch.paused, true);

    const ttyKeygen = new MockTtyIn();
    const outKeygen = createOutSpy();
    const keygenPromise = generateEncryptedRsa4096KeyPair({
      outDirInput: path.join(workDir, 'keys-tty'),
      runtime: { inStream: ttyKeygen, outStream: outKeygen },
    });
    // Send pasted two-line confirmation chunk with CR-only first line and LF second line after embedded DEL
    ttyKeygen.emit('data', 'TtyStrongPass!2026#Z9\rTtyStrongPass!2026#Z\x7fZ9\n');
    const ttyKeyRes = await keygenPromise;
    assert.equal(ttyKeyRes.ok, true);
    assert.equal(ttyKeygen.isRaw, false);
    assert.equal(ttyKeygen.paused, true);
    assert.equal(outKeygen.text.includes('TtyStrongPass'), false);

    const backup = createPublicKeyEncryptedSqliteBackupBuffer(
      synthDb,
      fs.readFileSync(ttyKeyRes.publicKeyPath, 'utf8')
    );
    const encPath = path.join(workDir, 'tty.db.enc');
    fs.writeFileSync(encPath, backup.encryptedBuffer);

    const ttyDecrypt = new MockTtyIn();
    const outDecrypt = createOutSpy();
    const decPromise = decryptAndVerifyOfflineBackup({
      inPath: encPath,
      keyPath: ttyKeyRes.privateKeyPath,
      runtime: { inStream: ttyDecrypt, outStream: outDecrypt },
    });
    ttyDecrypt.emit('data', 'TtyStrongPass!2026#Z9\r\n');
    const ttyDecRes = await decPromise;
    assert.equal(ttyDecRes.ok, true);
    assert.equal(ttyDecrypt.isRaw, false);
    assert.equal(ttyDecrypt.paused, true);
  });

  it('49. resolves trusted Windows System32 executables rather than PATH or CWD', () => {
    assert.equal(
      getTrustedWindowsExecutablePath('whoami.exe', { SystemRoot: 'C:\\Windows' }),
      'C:\\Windows\\System32\\whoami.exe'
    );
    assert.equal(
      getTrustedWindowsExecutablePath('icacls.exe', { WINDIR: 'D:\\WinSystem' }),
      'D:\\WinSystem\\System32\\icacls.exe'
    );
    assert.throws(
      () => getTrustedWindowsExecutablePath('icacls.exe', { SystemRoot: 'relative\\bad' }),
      /SystemRoot/i
    );

    const seenCommands: string[] = [];
    const modeLabel = enforcePrivatePathPermissions('C:\\Users\\Alice\\secret.pem', false, {
      platform: 'win32',
      env: { SystemRoot: 'E:\\Windows' },
      execCmd(cmd: string, args: string[]) {
        seenCommands.push(cmd);
        if (cmd === 'E:\\Windows\\System32\\whoami.exe') {
          return '"WINPC\\Alice","S-1-5-21-1-2-3-500"';
        }
        if (cmd === 'E:\\Windows\\System32\\icacls.exe' && args.length === 1) {
          return `${args[0]} WINPC\\Alice:(F)\n`;
        }
        return 'ok';
      },
    });
    assert.equal(modeLabel, 'windows-owner-acl');
    assert.deepEqual(seenCommands, [
      'E:\\Windows\\System32\\whoami.exe',
      'E:\\Windows\\System32\\icacls.exe',
      'E:\\Windows\\System32\\icacls.exe',
    ]);
  });
});
