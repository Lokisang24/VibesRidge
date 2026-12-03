import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const ENCRYPTED_MAGIC_HEADER = Buffer.from('EVTFYBAK1', 'ascii'); // 9 bytes
const PKE_MAGIC_HEADER = Buffer.from('EVTFYPKE1', 'ascii'); // 9 bytes
const PKE_MIN_RSA_MODULUS_BITS = 4096;
const PKE_MAX_PUBLIC_KEY_BYTES = 8192;
const PKE_WRAPPED_LEN_BYTES = 2;
const SQLITE_FILE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const SALT_BYTES = 16;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const SHA256_BYTES = 32;
const HEADER_TOTAL_BYTES =
  ENCRYPTED_MAGIC_HEADER.length + SALT_BYTES + IV_BYTES + AUTH_TAG_BYTES + SHA256_BYTES; // 85 bytes
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 } as const;
const MIN_PASSPHRASE_LENGTH = 12;

export interface SqliteBackupResult {
  sourcePath: string;
  backupPath: string;
  integrityCheck: string;
  tableCounts: Record<string, number>;
}

export interface EncryptedBackupResult {
  sourcePath: string;
  encryptedPath: string;
  plaintextRemoved: boolean;
  plaintextBackupPath?: string;
  integrityCheck: string;
  sha256: string;
  sizeBytes: number;
  tableCounts: Record<string, number>;
}

export interface DecryptedBackupResult {
  encryptedPath: string;
  outputPath: string;
  integrityCheck: string;
  sha256: string;
  tableCounts: Record<string, number>;
}

export interface PublicKeyEncryptedBackupResult {
  filename: string;
  encryptedBuffer: Buffer;
  sha256: string;
  plaintextSizeBytes: number;
  encryptedSizeBytes: number;
  tableCounts: Record<string, number>;
}

export interface PublicKeyDecryptedBackupResult {
  integrityCheck: string;
  sha256: string;
  sizeBytes: number;
  tableCounts: Record<string, number>;
  outputPath?: string;
}

function assertValidPassphrase(passphrase: string): void {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(
      `Backup encryption passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters long.`
    );
  }
}

function deriveBackupKey(passphrase: string, salt: Buffer): Buffer {
  return crypto.scryptSync(passphrase, salt, 32, SCRYPT_OPTIONS);
}

function quoteSqliteIdent(ident: string): string {
  return `"${String(ident).replace(/"/g, '""')}"`;
}

function collectSqliteTableCounts(dbConn: DatabaseSync): Record<string, number> {
  const tables = dbConn
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    .all() as Array<{ name: string }>;

  const tableCounts: Record<string, number> = {};
  for (const { name } of tables) {
    const quoted = quoteSqliteIdent(name);
    const row = dbConn.prepare(`SELECT COUNT(*) AS c FROM ${quoted}`).get() as { c: number };
    tableCounts[name] = row.c;
  }
  return tableCounts;
}

export function createConsistentSqliteBackup(
  customSourcePath?: string,
  customOutputDir?: string
): SqliteBackupResult {
  const defaultSource = path.resolve(process.cwd(), 'data', 'vibesridge.db');
  const sourcePath = path.resolve(
    (customSourcePath || process.env.VIBESRIDGE_DB_PATH || process.env.EVENTIFY_DB_PATH || defaultSource).trim()
  );

  if (!fs.existsSync(sourcePath)) {
    throw new Error(`SQLite database not found at ${sourcePath}`);
  }

  const outputDir = path.resolve(customOutputDir || path.join(process.cwd(), 'backups'));
  fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(outputDir, 0o700);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const baseName = path.basename(sourcePath, path.extname(sourcePath));
  const backupPath = path.join(outputDir, `${baseName}-backup-${stamp}.db`);
  if (fs.existsSync(backupPath)) {
    throw new Error(`Refusing to overwrite existing backup at ${backupPath}`);
  }

  const srcDb = new DatabaseSync(sourcePath, { readOnly: true });
  let integrityCheck = 'unknown';
  const tableCounts: Record<string, number> = {};

  try {
    // VACUUM INTO writes a transactionally consistent snapshot including all committed WAL frames.
    const escaped = backupPath.replace(/'/g, "''");
    srcDb.exec(`VACUUM INTO '${escaped}'`);
    fs.chmodSync(backupPath, 0o600);

    const bakDb = new DatabaseSync(backupPath, { readOnly: true });
    try {
      const integ = bakDb.prepare('PRAGMA integrity_check').get() as
        | { integrity_check?: string }
        | undefined;
      integrityCheck = String(integ?.integrity_check || 'failed');
      if (integrityCheck !== 'ok') {
        throw new Error(`Backup integrity check failed: ${integrityCheck}`);
      }

      const tables = srcDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as Array<{ name: string }>;

      for (const { name } of tables) {
        const quoted = quoteSqliteIdent(name);
        const srcCount = (
          srcDb.prepare(`SELECT COUNT(*) AS c FROM ${quoted}`).get() as { c: number }
        ).c;
        const bakCount = (
          bakDb.prepare(`SELECT COUNT(*) AS c FROM ${quoted}`).get() as { c: number }
        ).c;
        if (srcCount !== bakCount) {
          throw new Error(
            `Backup row count mismatch for table "${name}": source=${srcCount}, backup=${bakCount}`
          );
        }
        tableCounts[name] = bakCount;
      }
    } finally {
      bakDb.close();
    }
  } finally {
    srcDb.close();
  }

  return {
    sourcePath,
    backupPath,
    integrityCheck,
    tableCounts,
  };
}

function decryptBufferAndCheckIntegrity(
  encryptedBytes: Buffer,
  passphrase: string
): { plaintext: Buffer; sha256Hex: string } {
  if (encryptedBytes.length <= HEADER_TOTAL_BYTES) {
    throw new Error('Encrypted backup file is corrupted or truncated.');
  }

  let offset = 0;
  const magic = encryptedBytes.subarray(offset, offset + ENCRYPTED_MAGIC_HEADER.length);
  offset += ENCRYPTED_MAGIC_HEADER.length;
  if (!crypto.timingSafeEqual(magic, ENCRYPTED_MAGIC_HEADER)) {
    throw new Error('Invalid encrypted backup header.');
  }

  const salt = encryptedBytes.subarray(offset, offset + SALT_BYTES);
  offset += SALT_BYTES;
  const iv = encryptedBytes.subarray(offset, offset + IV_BYTES);
  offset += IV_BYTES;
  const authTag = encryptedBytes.subarray(offset, offset + AUTH_TAG_BYTES);
  offset += AUTH_TAG_BYTES;
  const expectedSha256 = encryptedBytes.subarray(offset, offset + SHA256_BYTES);
  offset += SHA256_BYTES;
  const ciphertext = encryptedBytes.subarray(offset);

  const key = deriveBackupKey(passphrase, salt);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    const aad = Buffer.concat([ENCRYPTED_MAGIC_HEADER, salt, expectedSha256]);
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);

    let plaintext: Buffer;
    try {
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new Error(
        'Encrypted backup authentication failed: wrong passphrase or tampered ciphertext.'
      );
    }

    const actualSha256 = crypto.createHash('sha256').update(plaintext).digest();
    if (!crypto.timingSafeEqual(actualSha256, expectedSha256)) {
      throw new Error('Decrypted backup SHA-256 digest mismatch.');
    }

    return { plaintext, sha256Hex: actualSha256.toString('hex') };
  } finally {
    key.fill(0);
  }
}

export function decryptAndVerifyEncryptedBackup(
  encryptedPathInput: string,
  outputPathInput: string,
  passphrase: string
): DecryptedBackupResult {
  assertValidPassphrase(passphrase);

  const encryptedPath = path.resolve(encryptedPathInput);
  if (!fs.existsSync(encryptedPath)) {
    throw new Error(`Encrypted backup not found at ${encryptedPath}`);
  }

  const outputPath = path.resolve(outputPathInput);
  if (fs.existsSync(outputPath)) {
    throw new Error(`Refusing to overwrite existing file at ${outputPath}`);
  }

  const encryptedBytes = fs.readFileSync(encryptedPath);
  const { plaintext, sha256Hex } = decryptBufferAndCheckIntegrity(encryptedBytes, passphrase);

  const outDir = path.dirname(outputPath);
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(outputPath, plaintext, { mode: 0o600 });
  fs.chmodSync(outputPath, 0o600);

  let integrityCheck = 'failed';
  let tableCounts: Record<string, number> = {};
  try {
    const restoredDb = new DatabaseSync(outputPath, { readOnly: true });
    try {
      const integ = restoredDb.prepare('PRAGMA integrity_check').get() as
        | { integrity_check?: string }
        | undefined;
      integrityCheck = String(integ?.integrity_check || 'failed');
      if (integrityCheck !== 'ok') {
        throw new Error(`Decrypted SQLite integrity check failed: ${integrityCheck}`);
      }
      tableCounts = collectSqliteTableCounts(restoredDb);
    } finally {
      restoredDb.close();
    }
  } catch (err) {
    fs.rmSync(outputPath, { force: true });
    throw err;
  }

  return {
    encryptedPath,
    outputPath,
    integrityCheck,
    sha256: sha256Hex,
    tableCounts,
  };
}

export function createEncryptedSqliteBackup(
  customSourcePath: string | undefined,
  customOutputDir: string | undefined,
  passphrase: string,
  options: { removePlaintext?: boolean } = {}
): EncryptedBackupResult {
  assertValidPassphrase(passphrase);

  const removePlaintext = options.removePlaintext !== false;
  const plain = createConsistentSqliteBackup(customSourcePath, customOutputDir);
  const encryptedPath = `${plain.backupPath}.enc`;
  if (fs.existsSync(encryptedPath)) {
    throw new Error(`Refusing to overwrite existing encrypted backup at ${encryptedPath}`);
  }

  const verifyTempPath = path.join(
    os.tmpdir(),
    `vibesridge-enc-verify-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.db`
  );

  try {
    const plaintext = fs.readFileSync(plain.backupPath);
    const plaintextSha256 = crypto.createHash('sha256').update(plaintext).digest();
    const salt = crypto.randomBytes(SALT_BYTES);
    const iv = crypto.randomBytes(IV_BYTES);
    const key = deriveBackupKey(passphrase, salt);

    let payload: Buffer;
    try {
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const aad = Buffer.concat([ENCRYPTED_MAGIC_HEADER, salt, plaintextSha256]);
      cipher.setAAD(aad);
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const authTag = cipher.getAuthTag();
      payload = Buffer.concat([
        ENCRYPTED_MAGIC_HEADER,
        salt,
        iv,
        authTag,
        plaintextSha256,
        ciphertext,
      ]);
    } finally {
      key.fill(0);
    }

    fs.writeFileSync(encryptedPath, payload, { mode: 0o600 });
    fs.chmodSync(encryptedPath, 0o600);

    // Verify encrypted artifact round-trip + SQLite PRAGMA integrity_check before removing plaintext.
    const verified = decryptAndVerifyEncryptedBackup(encryptedPath, verifyTempPath, passphrase);
    if (verified.integrityCheck !== 'ok') {
      throw new Error(`Encrypted backup verification failed: ${verified.integrityCheck}`);
    }

    if (removePlaintext) {
      fs.rmSync(plain.backupPath, { force: true });
    }

    return {
      sourcePath: plain.sourcePath,
      encryptedPath,
      plaintextRemoved: removePlaintext,
      plaintextBackupPath: removePlaintext ? undefined : plain.backupPath,
      integrityCheck: verified.integrityCheck,
      sha256: verified.sha256,
      sizeBytes: payload.length,
      tableCounts: plain.tableCounts,
    };
  } catch (err) {
    fs.rmSync(encryptedPath, { force: true });
    if (removePlaintext) {
      fs.rmSync(plain.backupPath, { force: true });
    }
    throw err;
  } finally {
    fs.rmSync(verifyTempPath, { force: true });
  }
}

export class BackupExportValidationError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function validateRsa4096PublicKeyPem(publicKeyPemInput: unknown): crypto.KeyObject {
  if (typeof publicKeyPemInput !== 'string') {
    throw new BackupExportValidationError(400, 'Public key PEM must be a string.');
  }
  const trimmed = publicKeyPemInput.trim();
  if (!trimmed) {
    throw new BackupExportValidationError(400, 'RSA-4096 public key (PEM) is required.');
  }
  if (Buffer.byteLength(trimmed, 'utf8') > PKE_MAX_PUBLIC_KEY_BYTES) {
    throw new BackupExportValidationError(400, 'Public key PEM exceeds maximum allowed size.');
  }
  if (/PRIVATE\s+KEY/i.test(trimmed)) {
    throw new BackupExportValidationError(
      400,
      'Private keys must never be submitted to the server. Supply only a PUBLIC KEY PEM.'
    );
  }
  if (
    !trimmed.includes('-----BEGIN PUBLIC KEY-----') ||
    !trimmed.includes('-----END PUBLIC KEY-----')
  ) {
    throw new BackupExportValidationError(
      400,
      'Public key must be a standard PEM SubjectPublicKeyInfo block (-----BEGIN PUBLIC KEY-----).'
    );
  }

  let keyObj: crypto.KeyObject;
  try {
    keyObj = crypto.createPublicKey({ key: trimmed, format: 'pem' });
  } catch {
    throw new BackupExportValidationError(400, 'Invalid PEM public key format.');
  }

  if (keyObj.type !== 'public' || keyObj.asymmetricKeyType !== 'rsa') {
    throw new BackupExportValidationError(
      400,
      'Only RSA public keys (4096-bit) are accepted for encrypted backup export.'
    );
  }

  const modulusLength = keyObj.asymmetricKeyDetails?.modulusLength ?? 0;
  if (modulusLength < PKE_MIN_RSA_MODULUS_BITS) {
    throw new BackupExportValidationError(
      400,
      `RSA public key must be at least ${PKE_MIN_RSA_MODULUS_BITS} bits.`
    );
  }

  return keyObj;
}

export function createPublicKeyEncryptedSqliteBackupBuffer(
  customSourcePath: string | undefined,
  publicKeyPemInput: unknown
): PublicKeyEncryptedBackupResult {
  const pubKeyObj = validateRsa4096PublicKeyPem(publicKeyPemInput);

  const defaultSource = path.resolve(process.cwd(), 'data', 'vibesridge.db');
  const rawSource = (
    customSourcePath ||
    process.env.VIBESRIDGE_DB_PATH ||
    process.env.EVENTIFY_DB_PATH ||
    defaultSource
  ).trim();
  if (!rawSource || rawSource === ':memory:') {
    throw new BackupExportValidationError(400, 'Active file-backed SQLite database is required.');
  }

  const sourcePath = path.resolve(rawSource);
  if (!fs.existsSync(sourcePath)) {
    throw new BackupExportValidationError(404, 'Active SQLite database file could not be located.');
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const baseName = path.basename(sourcePath, path.extname(sourcePath)).replace(/[^a-zA-Z0-9._-]/g, '_');
  const filename = `${baseName}-backup-${stamp}.db.enc`;
  const tempSnapPath = path.join(
    os.tmpdir(),
    `vibesridge-pke-snap-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.db`
  );

  let plaintext: Buffer | null = null;
  const dek = crypto.randomBytes(32);

  try {
    const srcDb = new DatabaseSync(sourcePath, { readOnly: true });
    let tableCounts: Record<string, number> = {};
    try {
      const escaped = tempSnapPath.replace(/'/g, "''");
      srcDb.exec(`VACUUM INTO '${escaped}'`);
      fs.chmodSync(tempSnapPath, 0o600);

      const bakDb = new DatabaseSync(tempSnapPath, { readOnly: true });
      try {
        const integ = bakDb.prepare('PRAGMA integrity_check').get() as
          | { integrity_check?: string }
          | undefined;
        if (String(integ?.integrity_check || 'failed') !== 'ok') {
          throw new Error('SQLite snapshot integrity check failed.');
        }

        const srcCounts = collectSqliteTableCounts(srcDb);
        const bakCounts = collectSqliteTableCounts(bakDb);
        for (const [tableName, srcCount] of Object.entries(srcCounts)) {
          if (bakCounts[tableName] !== srcCount) {
            throw new Error(`Snapshot table parity mismatch for "${tableName}".`);
          }
        }
        tableCounts = bakCounts;
      } finally {
        bakDb.close();
      }
    } finally {
      srcDb.close();
    }

    plaintext = fs.readFileSync(tempSnapPath);
    if (
      plaintext.length < SQLITE_FILE_MAGIC.length ||
      !plaintext.subarray(0, SQLITE_FILE_MAGIC.length).equals(SQLITE_FILE_MAGIC)
    ) {
      throw new Error('SQLite snapshot header verification failed.');
    }

    const plaintextSha256 = crypto.createHash('sha256').update(plaintext).digest();
    const wrappedDek = crypto.publicEncrypt(
      {
        key: pubKeyObj,
        padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
      },
      dek
    );
    if (wrappedDek.length <= 0 || wrappedDek.length > 0xffff) {
      throw new Error('Unexpected RSA wrapped key length.');
    }

    const wrappedLenBuf = Buffer.alloc(PKE_WRAPPED_LEN_BYTES);
    wrappedLenBuf.writeUInt16BE(wrappedDek.length, 0);

    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv);
    const aad = Buffer.concat([PKE_MAGIC_HEADER, wrappedLenBuf, wrappedDek, plaintextSha256]);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();

    const encryptedBuffer = Buffer.concat([
      PKE_MAGIC_HEADER,
      wrappedLenBuf,
      wrappedDek,
      iv,
      authTag,
      plaintextSha256,
      ciphertext,
    ]);

    return {
      filename,
      encryptedBuffer,
      sha256: plaintextSha256.toString('hex'),
      plaintextSizeBytes: plaintext.length,
      encryptedSizeBytes: encryptedBuffer.length,
      tableCounts,
    };
  } finally {
    dek.fill(0);
    if (plaintext) {
      plaintext.fill(0);
    }
    fs.rmSync(tempSnapPath, { force: true });
    fs.rmSync(`${tempSnapPath}-wal`, { force: true });
    fs.rmSync(`${tempSnapPath}-shm`, { force: true });
  }
}

export function decryptPublicKeyEncryptedBackupBuffer(
  encryptedBytes: Buffer,
  privateKeyPemInput: string,
  outputPathInput?: string
): PublicKeyDecryptedBackupResult {
  const minHeader = PKE_MAGIC_HEADER.length + PKE_WRAPPED_LEN_BYTES;
  if (!Buffer.isBuffer(encryptedBytes) || encryptedBytes.length <= minHeader) {
    throw new Error('Encrypted backup file is corrupted or truncated.');
  }

  let offset = 0;
  const magic = encryptedBytes.subarray(offset, offset + PKE_MAGIC_HEADER.length);
  offset += PKE_MAGIC_HEADER.length;
  if (!crypto.timingSafeEqual(magic, PKE_MAGIC_HEADER)) {
    throw new Error('Invalid public-key encrypted backup header.');
  }

  const wrappedLenBuf = encryptedBytes.subarray(offset, offset + PKE_WRAPPED_LEN_BYTES);
  const wrappedLen = wrappedLenBuf.readUInt16BE(0);
  offset += PKE_WRAPPED_LEN_BYTES;

  const remainingMin = wrappedLen + IV_BYTES + AUTH_TAG_BYTES + SHA256_BYTES + 1;
  if (wrappedLen <= 0 || encryptedBytes.length - offset < remainingMin) {
    throw new Error('Encrypted backup payload is truncated or malformed.');
  }

  const wrappedDek = encryptedBytes.subarray(offset, offset + wrappedLen);
  offset += wrappedLen;
  const iv = encryptedBytes.subarray(offset, offset + IV_BYTES);
  offset += IV_BYTES;
  const authTag = encryptedBytes.subarray(offset, offset + AUTH_TAG_BYTES);
  offset += AUTH_TAG_BYTES;
  const expectedSha256 = encryptedBytes.subarray(offset, offset + SHA256_BYTES);
  offset += SHA256_BYTES;
  const ciphertext = encryptedBytes.subarray(offset);

  const privateKeyObj = crypto.createPrivateKey({ key: privateKeyPemInput.trim(), format: 'pem' });
  let dek: Buffer;
  try {
    dek = crypto.privateDecrypt(
      {
        key: privateKeyObj,
        padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
      },
      wrappedDek
    );
  } catch {
    throw new Error('RSA private key decryption failed: wrong private key or tampered key envelope.');
  }

  let plaintext: Buffer;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', dek, iv);
    const aad = Buffer.concat([PKE_MAGIC_HEADER, wrappedLenBuf, wrappedDek, expectedSha256]);
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    try {
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new Error('AES-256-GCM authentication failed: backup payload was tampered with.');
    }
  } finally {
    dek.fill(0);
  }

  const actualSha256 = crypto.createHash('sha256').update(plaintext).digest();
  if (!crypto.timingSafeEqual(actualSha256, expectedSha256)) {
    throw new Error('Decrypted backup SHA-256 digest mismatch.');
  }

  if (
    plaintext.length < SQLITE_FILE_MAGIC.length ||
    !plaintext.subarray(0, SQLITE_FILE_MAGIC.length).equals(SQLITE_FILE_MAGIC)
  ) {
    throw new Error('Decrypted payload does not have a valid SQLite header.');
  }

  const tempVerifyPath = outputPathInput
    ? path.resolve(outputPathInput)
    : path.join(
        os.tmpdir(),
        `vibesridge-pke-verify-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.db`
      );
  if (outputPathInput && fs.existsSync(tempVerifyPath)) {
    throw new Error(`Refusing to overwrite existing output file at ${tempVerifyPath}`);
  }

  try {
    fs.mkdirSync(path.dirname(tempVerifyPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tempVerifyPath, plaintext, { mode: 0o600 });
    fs.chmodSync(tempVerifyPath, 0o600);

    const dbConn = new DatabaseSync(tempVerifyPath, { readOnly: true });
    let integrityCheck = 'failed';
    let tableCounts: Record<string, number> = {};
    try {
      const integ = dbConn.prepare('PRAGMA integrity_check').get() as
        | { integrity_check?: string }
        | undefined;
      integrityCheck = String(integ?.integrity_check || 'failed');
      if (integrityCheck !== 'ok') {
        throw new Error(`Decrypted SQLite integrity check failed: ${integrityCheck}`);
      }
      tableCounts = collectSqliteTableCounts(dbConn);
    } finally {
      dbConn.close();
    }

    return {
      integrityCheck,
      sha256: actualSha256.toString('hex'),
      sizeBytes: plaintext.length,
      tableCounts,
      outputPath: outputPathInput ? tempVerifyPath : undefined,
    };
  } catch (err) {
    fs.rmSync(tempVerifyPath, { force: true });
    throw err;
  } finally {
    plaintext.fill(0);
    if (!outputPathInput) {
      fs.rmSync(tempVerifyPath, { force: true });
    }
  }
}

async function readHiddenTtyPassphrase(promptLabel: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new Error(
      'Backup passphrase required. Supply BACKUP_PASSPHRASE or --passphrase-stdin.'
    );
  }
  return new Promise<string>((resolve, reject) => {
    const stdin = process.stdin;
    const wasRaw = Boolean(stdin.isRaw);
    let value = '';
    process.stdout.write(promptLabel);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
    };

    const onData = (ch: string) => {
      if (ch === '\r' || ch === '\n') {
        process.stdout.write('\n');
        cleanup();
        resolve(value);
      } else if (ch === '\u0003') {
        process.stdout.write('\n');
        cleanup();
        reject(new Error('Cancelled.'));
      } else if (ch === '\u007f' || ch === '\b') {
        if (value.length > 0) value = value.slice(0, -1);
      } else {
        value += ch;
      }
    };

    stdin.on('data', onData);
  });
}

async function resolveCliPassphrase(useStdin: boolean, promptLabel: string): Promise<string> {
  if (useStdin) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  }
  const envPass = process.env.BACKUP_PASSPHRASE;
  if (envPass && envPass.length > 0) {
    return envPass;
  }
  return readHiddenTtyPassphrase(promptLabel);
}

interface BackupCliArgs {
  mode: 'plain' | 'encrypt' | 'decrypt';
  sourcePath?: string;
  outputDir?: string;
  decryptInput?: string;
  outPath?: string;
  keepPlaintext: boolean;
  passphraseStdin: boolean;
}

function parseBackupCliArgs(argv: string[]): BackupCliArgs {
  let mode: BackupCliArgs['mode'] = 'plain';
  let sourcePath: string | undefined;
  let outputDir: string | undefined;
  let decryptInput: string | undefined;
  let outPath: string | undefined;
  let keepPlaintext = false;
  let passphraseStdin = false;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--encrypt') {
      mode = 'encrypt';
    } else if (arg === '--decrypt' && argv[i + 1]) {
      mode = 'decrypt';
      decryptInput = argv[++i];
    } else if (arg.startsWith('--decrypt=')) {
      mode = 'decrypt';
      decryptInput = arg.slice('--decrypt='.length);
    } else if (arg === '--out' && argv[i + 1]) {
      outPath = argv[++i];
    } else if (arg.startsWith('--out=')) {
      outPath = arg.slice('--out='.length);
    } else if (arg === '--source' && argv[i + 1]) {
      sourcePath = argv[++i];
    } else if (arg.startsWith('--source=')) {
      sourcePath = arg.slice('--source='.length);
    } else if (arg === '--output-dir' && argv[i + 1]) {
      outputDir = argv[++i];
    } else if (arg.startsWith('--output-dir=')) {
      outputDir = arg.slice('--output-dir='.length);
    } else if (arg === '--keep-plaintext') {
      keepPlaintext = true;
    } else if (arg === '--passphrase-stdin') {
      passphraseStdin = true;
    } else if (!arg.startsWith('--')) {
      positional.push(arg);
    }
  }

  if (!sourcePath && positional[0]) sourcePath = positional[0];
  if (!outputDir && positional[1]) outputDir = positional[1];

  return {
    mode,
    sourcePath,
    outputDir,
    decryptInput,
    outPath,
    keepPlaintext,
    passphraseStdin,
  };
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const args = parseBackupCliArgs(process.argv.slice(2));
  (async () => {
    try {
      if (args.mode === 'plain') {
        const result = createConsistentSqliteBackup(args.sourcePath, args.outputDir);
        console.log(
          JSON.stringify(
            {
              ok: true,
              backupPath: path.relative(process.cwd(), result.backupPath),
              integrityCheck: result.integrityCheck,
              tablesVerified: Object.keys(result.tableCounts).length,
              tableCounts: result.tableCounts,
            },
            null,
            2
          )
        );
        return;
      }

      if (args.mode === 'encrypt') {
        const passphrase = await resolveCliPassphrase(
          args.passphraseStdin,
          'Enter backup encryption passphrase (>= 12 chars): '
        );
        const result = createEncryptedSqliteBackup(args.sourcePath, args.outputDir, passphrase, {
          removePlaintext: !args.keepPlaintext,
        });
        console.log(
          JSON.stringify(
            {
              ok: true,
              mode: 'encrypted',
              encryptedPath: path.relative(process.cwd(), result.encryptedPath),
              plaintextRemoved: result.plaintextRemoved,
              integrityCheck: result.integrityCheck,
              sha256: result.sha256,
              sizeBytes: result.sizeBytes,
              tablesVerified: Object.keys(result.tableCounts).length,
              tableCounts: result.tableCounts,
            },
            null,
            2
          )
        );
        return;
      }

      if (!args.decryptInput || !args.outPath) {
        throw new Error('Decrypt mode requires --decrypt <encrypted.db.enc> and --out <output.db>.');
      }
      const passphrase = await resolveCliPassphrase(
        args.passphraseStdin,
        'Enter backup decryption passphrase: '
      );
      const restored = decryptAndVerifyEncryptedBackup(args.decryptInput, args.outPath, passphrase);
      console.log(
        JSON.stringify(
          {
            ok: true,
            mode: 'decrypted',
            outputPath: path.relative(process.cwd(), restored.outputPath),
            integrityCheck: restored.integrityCheck,
            sha256: restored.sha256,
            tablesVerified: Object.keys(restored.tableCounts).length,
            tableCounts: restored.tableCounts,
          },
          null,
          2
        )
      );
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
  })();
}

