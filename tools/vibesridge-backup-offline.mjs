#!/usr/bin/env node
/**
 * VibesRidge — Standalone Offline Verification & Decryption Utility
 *
 * Strictly uses Node.js built-in modules (node:crypto, node:child_process, node:fs,
 * node:os, node:path, node:sqlite, node:url). Zero network calls.
 * Requires Node.js >= 22.18.0 for native SQLite verification.
 *
 * Security notes:
 * - Private keys are protected using encrypted PKCS#8 (AES-256-CBC) with a strong passphrase
 *   entered via a hidden local terminal prompt (never via command-line arguments).
 * - Pre-existing user folder permissions are never modified; keys and retained plaintext files
 *   are stored inside fresh dedicated private subdirectories.
 * - On Windows (win32), private NTFS ACLs are enforced via trusted System32 whoami.exe and
 *   icacls.exe for the current user SID only; POSIX mode bits (0600/0700) are only enforced
 *   on POSIX systems and do not protect Windows files.
 * - Deleting temporary plaintext databases via standard OS unlink removes directory references
 *   but does not guarantee physical media erasure on SSDs or copy-on-write filesystems.
 *
 * Usage:
 *   node vibesridge-backup-offline.mjs keygen --out-dir <folder>
 *   node vibesridge-backup-offline.mjs decrypt --in <backup.db.enc> --key <private.pem> [--expected-sha256 <64-hex>] [--expected-counts <json>] [--expected-roles <json>] [--retain-plaintext --out <restored.db>]
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const PKE_MAGIC_HEADER = Buffer.from('EVTFYPKE1', 'ascii');
const SQLITE_FILE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const WRAPPED_LEN_BYTES = 2;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const SHA256_BYTES = 32;
const MIN_RSA_MODULUS_BITS = 4096;
const MIN_PASSPHRASE_LENGTH = 12;

export const DELETION_ERASURE_NOTE =
  'Temporary plaintext files were unlinked using standard OS deletion, which is not guaranteed secure erasure on SSDs, snapshots, or journaling filesystems.';

function quoteSqliteIdent(ident) {
  return `"${String(ident).replace(/"/g, '""')}"`;
}

function makeFreshSubdirName(prefix) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const rand = crypto.randomBytes(6).toString('hex');
  return `${prefix}-${stamp}-${rand}`;
}

function normalizePathForCompare(p, platform = process.platform) {
  const abs = path.resolve(p);
  let canonical = abs;
  try {
    canonical = fs.realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    const base = path.basename(abs);
    try {
      canonical = path.join(fs.realpathSync(parent), base);
    } catch {
      canonical = abs;
    }
  }
  return platform === 'win32' ? canonical.toLowerCase() : canonical;
}

export function assertValidPassphraseStrength(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(
      `Private-key passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters long.`
    );
  }
  if (/^\s+$/.test(passphrase)) {
    throw new Error('Private-key passphrase cannot consist only of whitespace.');
  }
  if (new Set(passphrase).size < 4) {
    throw new Error('Private-key passphrase is too repetitive. Use a stronger passphrase.');
  }
  let classes = 0;
  if (/[a-z]/.test(passphrase)) classes += 1;
  if (/[A-Z]/.test(passphrase)) classes += 1;
  if (/[0-9]/.test(passphrase)) classes += 1;
  if (/[^a-zA-Z0-9\s]/.test(passphrase)) classes += 1;
  if (passphrase.length < 16 && classes < 3) {
    throw new Error(
      'Passphrases shorter than 16 characters must include at least 3 character classes (upper, lower, digit, symbol).'
    );
  }
}

export function parseOfflineCliArgs(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new Error(
      'Command required ("keygen" or "decrypt"). Run without arguments for usage details.'
    );
  }

  const mode = argv[0];
  if (mode !== 'keygen' && mode !== 'decrypt') {
    throw new Error(`Unknown command "${mode}". Expected "keygen" or "decrypt".`);
  }

  const allowedValueFlags =
    mode === 'keygen'
      ? new Set(['out-dir'])
      : new Set(['in', 'key', 'expected-sha256', 'expected-counts', 'expected-roles', 'out']);
  const allowedBoolFlags =
    mode === 'keygen'
      ? new Set(['passphrase-stdin'])
      : new Set(['retain-plaintext', 'passphrase-stdin']);

  /** @type {Record<string, string | boolean>} */
  const flags = {};
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('-')) {
      throw new Error(`Unexpected positional argument "${token}".`);
    }

    let flagName = '';
    let inlineValue;
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx !== -1) {
        flagName = token.slice(2, eqIdx);
        inlineValue = token.slice(eqIdx + 1);
      } else {
        flagName = token.slice(2);
      }
    } else {
      throw new Error(`Unsupported short flag "${token}".`);
    }

    if (flagName === 'force') {
      throw new Error('Flag "--force" has been removed to prevent overwriting existing files.');
    }
    if (
      flagName === 'passphrase' ||
      flagName === 'password' ||
      flagName === 'pass' ||
      flagName === 'key-passphrase'
    ) {
      throw new Error(
        `Passphrases must never be supplied via command arguments ("--${flagName}" is forbidden).`
      );
    }

    if (allowedBoolFlags.has(flagName)) {
      if (inlineValue !== undefined) {
        throw new Error(`Flag "--${flagName}" does not take a value.`);
      }
      if (flags[flagName] !== undefined) {
        throw new Error(`Duplicate flag "--${flagName}".`);
      }
      flags[flagName] = true;
      continue;
    }

    if (allowedValueFlags.has(flagName)) {
      if (flags[flagName] !== undefined) {
        throw new Error(`Duplicate flag "--${flagName}".`);
      }
      let val = inlineValue;
      if (val === undefined) {
        if (i + 1 >= argv.length) {
          throw new Error(`Missing value for "--${flagName}".`);
        }
        val = argv[++i];
        if (val.startsWith('--')) {
          throw new Error(`Missing value for "--${flagName}" (got "${val}").`);
        }
      }
      if (val.trim().length === 0) {
        throw new Error(`Flag "--${flagName}" cannot have an empty value.`);
      }
      flags[flagName] = val;
      continue;
    }

    throw new Error(`Unknown flag "--${flagName}" for command "${mode}".`);
  }

  if (mode === 'keygen') {
    if (!flags['out-dir']) {
      throw new Error('Missing required flag "--out-dir <folder>" for keygen.');
    }
  } else {
    if (!flags.in || !flags.key) {
      throw new Error('Missing required flags "--in <backup.db.enc>" and "--key <private.pem>".');
    }
    if (Boolean(flags['retain-plaintext']) !== Boolean(flags.out)) {
      throw new Error(
        'Conflicting options: "--retain-plaintext" and "--out <restored.db>" must either both be provided or both omitted.'
      );
    }
  }

  return { mode, flags };
}

export function validateExpectedSha256PreDecrypt(rawSha256) {
  if (rawSha256 === undefined) return undefined;
  if (typeof rawSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(rawSha256.trim())) {
    throw new Error('Invalid "--expected-sha256": expected exactly 64 hexadecimal characters.');
  }
  return rawSha256.trim().toLowerCase();
}

export function validateExpectedCountsPreDecrypt(rawCountsJson) {
  if (rawCountsJson === undefined) return undefined;
  if (typeof rawCountsJson !== 'string' || rawCountsJson.trim().length === 0) {
    throw new Error('Invalid "--expected-counts": cannot be empty.');
  }

  let parsed;
  try {
    parsed = JSON.parse(rawCountsJson);
  } catch {
    throw new Error('Invalid "--expected-counts": malformed JSON.');
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Invalid "--expected-counts": expected a JSON object mapping table names to counts.');
  }

  const entries = Object.entries(parsed);
  if (entries.length === 0) {
    throw new Error('Invalid "--expected-counts": expected-counts object cannot be empty.');
  }

  /** @type {Record<string, number>} */
  const normalized = {};
  for (const [tableName, countVal] of entries) {
    if (
      typeof tableName !== 'string' ||
      tableName.length === 0 ||
      tableName.length > 128 ||
      tableName.includes('\0') ||
      tableName.toLowerCase().startsWith('sqlite_')
    ) {
      throw new Error(`Invalid table name "${tableName}" in "--expected-counts".`);
    }
    if (
      typeof countVal !== 'number' ||
      !Number.isInteger(countVal) ||
      countVal < 0 ||
      !Number.isSafeInteger(countVal)
    ) {
      throw new Error(
        `Invalid count for table "${tableName}" in "--expected-counts": expected a non-negative integer.`
      );
    }
    normalized[tableName] = countVal;
  }

  return normalized;
}

export function validateExpectedRolesPreDecrypt(rawRolesJson, expectedCounts) {
  if (rawRolesJson === undefined) return undefined;
  if (typeof rawRolesJson !== 'string' || rawRolesJson.trim().length === 0) {
    throw new Error('Invalid "--expected-roles": cannot be empty.');
  }

  let parsed;
  try {
    parsed = JSON.parse(rawRolesJson);
  } catch {
    throw new Error('Invalid "--expected-roles": malformed JSON.');
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Invalid "--expected-roles": expected a JSON object mapping roles to counts.');
  }

  const entries = Object.entries(parsed);
  if (entries.length === 0) {
    throw new Error('Invalid "--expected-roles": expected-roles object cannot be empty.');
  }

  /** @type {Record<string, number>} */
  const normalized = {};
  let totalRoles = 0;
  for (const [roleName, countVal] of entries) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(roleName)) {
      throw new Error(`Invalid role name "${roleName}" in "--expected-roles".`);
    }
    if (
      typeof countVal !== 'number' ||
      !Number.isInteger(countVal) ||
      countVal < 0 ||
      !Number.isSafeInteger(countVal)
    ) {
      throw new Error(
        `Invalid count for role "${roleName}" in "--expected-roles": expected a non-negative integer.`
      );
    }
    normalized[roleName] = countVal;
    totalRoles += countVal;
  }

  if (expectedCounts && expectedCounts.profiles !== undefined && totalRoles !== expectedCounts.profiles) {
    throw new Error(
      `Pre-decryption expectation conflict: sum of "--expected-roles" (${totalRoles}) does not equal "--expected-counts.profiles" (${expectedCounts.profiles}).`
    );
  }

  return normalized;
}

export function getTrustedWindowsExecutablePath(exeName, env = process.env) {
  const sysRoot = (env.SystemRoot || env.WINDIR || 'C:\\Windows').trim();
  if (!/^[a-zA-Z]:\\[^<>:"|?*]+$/.test(sysRoot)) {
    throw new Error('Unable to resolve a trusted Windows SystemRoot directory.');
  }
  return path.win32.join(sysRoot, 'System32', exeName);
}

function defaultExecCmd(file, args) {
  return execFileSync(file, args, { encoding: 'utf8', windowsHide: true });
}

function parseWindowsUserAndSid(whoamiCsvLine) {
  const match = /"([^"]+)","(S-1-[0-9-]+)"/.exec(whoamiCsvLine.trim());
  if (!match) {
    throw new Error('Unable to resolve current Windows user account and SID via whoami.exe.');
  }
  return {
    accountLower: match[1].trim().toLowerCase(),
    sid: match[2].trim(),
  };
}

function verifyWindowsAclOutput(icaclsOutput, targetPath, accountLower, sid) {
  const lines = icaclsOutput.split(/\r?\n/);
  const targetLower = path.resolve(targetPath).toLowerCase().replace(/[\\/]+$/, '');
  const sidLower = `*${sid.toLowerCase()}`;
  let ownerAceFound = false;

  for (const rawLine of lines) {
    const aceIdx = rawLine.indexOf(':(');
    if (aceIdx === -1) continue;

    let left = rawLine.slice(0, aceIdx).trim();
    const leftLower = left.toLowerCase();
    if (leftLower.startsWith(targetLower)) {
      left = left.slice(targetLower.length).replace(/^[\\/]+/, '').trim();
    } else if (
      path.basename(targetPath) &&
      leftLower.startsWith(path.basename(targetPath).toLowerCase() + ' ')
    ) {
      left = left.slice(path.basename(targetPath).length).trim();
    }

    const principal = left.toLowerCase();
    if (!principal) {
      throw new Error('Unable to verify Windows ACL principal entry cleanly.');
    }

    const matchesCurrentUser = principal === accountLower || principal === sidLower;
    if (!matchesCurrentUser) {
      throw new Error(
        `Private Windows access verification failed: unexpected ACE principal "${left}" remains on ${targetPath}.`
      );
    }
    ownerAceFound = true;
  }

  if (!ownerAceFound) {
    throw new Error(`Private Windows access verification failed: owner ACE not found on ${targetPath}.`);
  }
}

export function enforcePrivatePathPermissions(targetPath, isDirectory, runtime = {}) {
  const platform = runtime.platform || process.platform;
  const execCmd = runtime.execCmd || defaultExecCmd;
  const env = runtime.env || process.env;
  const checkSysExe =
    runtime.checkSystemExeExists ||
    ((exePath) => {
      const st = fs.lstatSync(exePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Trusted Windows system executable invalid: ${exePath}`);
      }
    });

  if (platform === 'win32') {
    const whoamiExe = getTrustedWindowsExecutablePath('whoami.exe', env);
    const icaclsExe = getTrustedWindowsExecutablePath('icacls.exe', env);

    if (!runtime.execCmd) {
      checkSysExe(whoamiExe);
      checkSysExe(icaclsExe);
    }

    let whoamiOut;
    try {
      whoamiOut = execCmd(whoamiExe, ['/user', '/fo', 'csv', '/nh']);
    } catch (err) {
      throw new Error(
        `Failed to establish private Windows permissions (${whoamiExe} failed): ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
    const { accountLower, sid } = parseWindowsUserAndSid(whoamiOut);
    const grantSpec = isDirectory ? `*${sid}:(OI)(CI)F` : `*${sid}:F`;

    try {
      execCmd(icaclsExe, [targetPath, '/inheritance:r', '/grant:r', grantSpec]);
      const verifiedOut = execCmd(icaclsExe, [targetPath]);
      verifyWindowsAclOutput(verifiedOut, targetPath, accountLower, sid);
    } catch (err) {
      throw new Error(
        `Failed to establish private Windows ACL on "${targetPath}": ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
    return 'windows-owner-acl';
  }

  const desiredMode = isDirectory ? 0o700 : 0o600;
  try {
    fs.chmodSync(targetPath, desiredMode);
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link at "${targetPath}".`);
    }
    if ((st.mode & 0o077) !== 0) {
      throw new Error(`Group/world permissions remain on "${targetPath}".`);
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new Error(`Unexpected file owner uid=${st.uid} on "${targetPath}".`);
    }
  } catch (err) {
    throw new Error(
      `Failed to establish private POSIX permissions on "${targetPath}": ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  return isDirectory ? 'posix-0700' : 'posix-0600';
}

/**
 * Allocates a fresh, never-before-existing private subdirectory without altering
 * permissions on any pre-existing parent directory.
 */
function createFreshDedicatedPrivateSubdir(baseDirInput, prefix, explicitSubdirName, tracker, runtime) {
  const absBase = path.resolve(baseDirInput);
  if (!fs.existsSync(absBase)) {
    throw new Error(`Parent directory does not exist: ${absBase}`);
  }
  const baseStat = fs.lstatSync(absBase);
  if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    throw new Error(`Parent path is not a regular directory: ${absBase}`);
  }

  const subdirName = explicitSubdirName || makeFreshSubdirName(prefix);
  const dedicatedDir = path.join(absBase, subdirName);
  let targetExists = false;
  try {
    fs.lstatSync(dedicatedDir);
    targetExists = true;
  } catch (err) {
    if (!(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT')) {
      throw err;
    }
  }
  if (targetExists) {
    throw new Error(`Target private directory already exists (refusing collision): ${dedicatedDir}`);
  }

  fs.mkdirSync(dedicatedDir, { recursive: false, mode: 0o700 });
  tracker.createdDirs.push(dedicatedDir);
  enforcePrivatePathPermissions(dedicatedDir, true, runtime);
  return dedicatedDir;
}

/**
 * Resolves a fresh target directory for keys or retained plaintext without touching
 * permissions on any pre-existing folder.
 */
function allocatePrivateContainerDirectory(targetOrParentDir, prefix, tracker, runtime) {
  const absTarget = path.resolve(targetOrParentDir);
  if (fs.existsSync(absTarget)) {
    const st = fs.lstatSync(absTarget);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Target path is not a regular directory: ${absTarget}`);
    }
    return createFreshDedicatedPrivateSubdir(absTarget, prefix, undefined, tracker, runtime);
  }

  const parentDir = path.dirname(absTarget);
  const leafName = path.basename(absTarget);
  return createFreshDedicatedPrivateSubdir(parentDir, prefix, leafName, tracker, runtime);
}

function writeExclusivePrivateFile(filePath, content, isSecret, tracker, runtime) {
  const absPath = path.resolve(filePath);
  const mode = isSecret ? 0o600 : 0o644;
  const noFollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const openFlags =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollowFlag;

  let fd = -1;
  try {
    fd = fs.openSync(absPath, openFlags, mode);
    tracker.createdFiles.push(absPath);

    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    try {
      let written = 0;
      while (written < buf.length) {
        written += fs.writeSync(fd, buf, written, buf.length - written);
      }
      fs.fsyncSync(fd);
    } finally {
      if (isSecret && !Buffer.isBuffer(content)) {
        buf.fill(0);
      }
    }
  } finally {
    if (fd !== -1) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure after openSync
      }
    }
  }

  if (isSecret) {
    enforcePrivatePathPermissions(absPath, false, runtime);
  }
  return absPath;
}

export function cleanupCreatedArtifacts(tracker, runtime = {}) {
  const unlinkFile = runtime.unlinkFile || fs.unlinkSync;
  const removeEmptyDir = runtime.removeEmptyDir || fs.rmdirSync;
  /** @type {Array<{ path: string; reason: string }>} */
  const errors = [];

  for (let i = tracker.createdFiles.length - 1; i >= 0; i--) {
    const filePath = tracker.createdFiles[i];
    try {
      unlinkFile(filePath);
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
        continue;
      }
      errors.push({
        path: filePath,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  for (let i = tracker.createdDirs.length - 1; i >= 0; i--) {
    const dirPath = tracker.createdDirs[i];
    try {
      // Strictly non-recursive removal so unexpected files inside are never wiped.
      removeEmptyDir(dirPath);
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
        continue;
      }
      const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
      const reason =
        code === 'ENOTEMPTY' || code === 'EEXIST'
          ? 'Directory is not empty; unexpected contents were left untouched.'
          : err instanceof Error
            ? err.message
            : String(err);
      errors.push({ path: dirPath, reason });
    }
  }

  return errors;
}

function formatCleanupFailureMessage(cleanupErrors) {
  const paths = cleanupErrors.map((e) => e.path).join(', ');
  const details = cleanupErrors.map((e) => `${e.path}: ${e.reason}`).join('; ');
  return `Cleanup failed — remaining temporary artifact(s): ${paths} (${details})`;
}

/**
 * Character-by-character hidden terminal line reader supporting multi-character chunks
 * (pasted input), CRLF/CR/LF normalization, Backspace/DEL, Ctrl+C cancellation, and
 * buffered input preservation across sequential confirmation prompts.
 */
export function createHiddenTtySession(
  inStream = /** @type {any} */ (process.stdin),
  outStream = /** @type {any} */ (process.stdout)
) {
  if (!inStream.isTTY) {
    throw new Error(
      'An interactive local terminal is required for hidden passphrase entry (or use --passphrase-stdin for non-interactive piping).'
    );
  }

  const wasRaw = Boolean(inStream.isRaw);
  let closed = false;
  let buffered = '';
  let ignoreNextLf = false;
  let streamEnded = false;
  /** @type {Error | null} */
  let streamErr = null;
  /** @type {(() => void) | null} */
  let notify = null;

  const onData = (chunk) => {
    buffered += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    if (notify) {
      const fn = notify;
      notify = null;
      fn();
    }
  };

  const onError = (err) => {
    streamErr = err instanceof Error ? err : new Error(String(err));
    if (notify) {
      const fn = notify;
      notify = null;
      fn();
    }
  };

  const onEnd = () => {
    streamEnded = true;
    if (notify) {
      const fn = notify;
      notify = null;
      fn();
    }
  };

  if (typeof inStream.setRawMode === 'function') {
    inStream.setRawMode(true);
  }
  if (typeof inStream.setEncoding === 'function') {
    inStream.setEncoding('utf8');
  }
  inStream.on('data', onData);
  inStream.on('error', onError);
  inStream.on('end', onEnd);
  if (typeof inStream.resume === 'function') {
    inStream.resume();
  }

  const close = () => {
    if (closed) return;
    closed = true;
    buffered = '';
    ignoreNextLf = false;
    notify = null;
    inStream.removeListener('data', onData);
    inStream.removeListener('error', onError);
    inStream.removeListener('end', onEnd);
    try {
      if (typeof inStream.setRawMode === 'function') {
        inStream.setRawMode(wasRaw);
      }
    } catch {
      // best-effort terminal mode restore
    }
    try {
      if (typeof inStream.pause === 'function') {
        inStream.pause();
      }
    } catch {
      // ignore pause errors
    }
  };

  const readHiddenLine = async (promptLabel) => {
    if (closed) {
      throw new Error('Hidden terminal input session is closed.');
    }
    outStream.write(promptLabel);
    /** @type {string[]} */
    const chars = [];

    try {
      while (true) {
        if (buffered.length > 0) {
          const chunk = buffered;
          buffered = '';
          for (let i = 0; i < chunk.length; ) {
            const cp = chunk.codePointAt(i) ?? 0;
            const step = cp > 0xffff ? 2 : 1;
            const ch = chunk.slice(i, i + step);
            i += step;

            if (ch === '\n' && ignoreNextLf) {
              ignoreNextLf = false;
              continue;
            }
            ignoreNextLf = false;

            if (ch === '\u0003') {
              outStream.write('\n');
              throw new Error('Cancelled by user.');
            }
            if (ch === '\r' || ch === '\n') {
              if (ch === '\r') {
                ignoreNextLf = true;
              }
              outStream.write('\n');
              buffered = chunk.slice(i);
              return chars.join('');
            }
            if (ch === '\u007f' || ch === '\b') {
              if (chars.length > 0) chars.pop();
              continue;
            }
            if (ch === '\u0004') {
              throw new Error('Unexpected end of terminal input.');
            }
            if (cp >= 0x20 && cp !== 0x7f) {
              chars.push(ch);
            }
          }
        }

        if (streamErr) {
          throw streamErr;
        }
        if (streamEnded) {
          throw new Error('Terminal input stream ended before passphrase submission.');
        }

        await new Promise((resolve) => {
          notify = () => resolve(undefined);
        });
      }
    } finally {
      chars.fill('');
    }
  };

  return { readHiddenLine, close };
}

async function readStdinLinesBuffer(expectedLines) {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const combined = Buffer.concat(chunks);
  try {
    const lines = combined
      .toString('utf8')
      .replace(/\r\n/g, '\n')
      .split('\n');
    while (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }
    if (lines.length < expectedLines) {
      throw new Error(
        `Expected ${expectedLines} passphrase line(s) from standard input (--passphrase-stdin).`
      );
    }
    return lines.slice(0, expectedLines);
  } finally {
    combined.fill(0);
    for (const c of chunks) c.fill(0);
  }
}

async function promptPassphraseForKeygen(useStdin, runtime = {}) {
  if (useStdin) {
    if (process.stdin.isTTY) {
      throw new Error('--passphrase-stdin is only for non-interactive standard input streams.');
    }
    const [pass1, pass2] = await readStdinLinesBuffer(2);
    if (pass1 !== pass2) {
      throw new Error('Passphrase confirmation does not match.');
    }
    assertValidPassphraseStrength(pass1);
    return pass1;
  }

  const session = createHiddenTtySession(runtime.inStream, runtime.outStream);
  try {
    const pass1 = await session.readHiddenLine(
      `Enter strong private-key passphrase (>= ${MIN_PASSPHRASE_LENGTH} chars): `
    );
    assertValidPassphraseStrength(pass1);
    const pass2 = await session.readHiddenLine('Confirm private-key passphrase: ');
    if (pass1 !== pass2) {
      throw new Error('Passphrase confirmation does not match.');
    }
    return pass1;
  } finally {
    session.close();
  }
}

async function promptPassphraseForDecrypt(useStdin, runtime = {}) {
  if (useStdin) {
    if (process.stdin.isTTY) {
      throw new Error('--passphrase-stdin is only for non-interactive standard input streams.');
    }
    const [pass] = await readStdinLinesBuffer(1);
    if (!pass) {
      throw new Error('Private-key passphrase cannot be empty.');
    }
    return pass;
  }

  const session = createHiddenTtySession(runtime.inStream, runtime.outStream);
  try {
    const pass = await session.readHiddenLine('Enter private-key passphrase: ');
    if (!pass) {
      throw new Error('Private-key passphrase cannot be empty.');
    }
    return pass;
  } finally {
    session.close();
  }
}

/**
 * @param {object} opts
 * @param {string} opts.outDirInput
 * @param {string | undefined} [opts.passphrase]
 * @param {boolean} [opts.passphraseStdin]
 * @param {any} [opts.runtime]
 */
export async function generateEncryptedRsa4096KeyPair({
  outDirInput,
  passphrase = undefined,
  passphraseStdin = false,
  runtime = {},
}) {
  const tracker = { createdFiles: [], createdDirs: [] };
  let resolvedPassphrase = passphrase;

  try {
    if (resolvedPassphrase === undefined) {
      resolvedPassphrase = await promptPassphraseForKeygen(passphraseStdin, runtime);
    } else {
      assertValidPassphraseStrength(resolvedPassphrase);
    }

    const keyDir = allocatePrivateContainerDirectory(
      outDirInput,
      'vibesridge-keys',
      tracker,
      runtime
    );
    const privatePath = path.join(keyDir, 'vibesridge-backup-private.pem');
    const publicPath = path.join(keyDir, 'vibesridge-backup-public.pem');

    if (fs.existsSync(privatePath) || fs.existsSync(publicPath)) {
      throw new Error(`Refusing to overwrite existing key files in "${keyDir}".`);
    }

    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: MIN_RSA_MODULUS_BITS,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: {
        type: 'pkcs8',
        format: 'pem',
        cipher: 'aes-256-cbc',
        passphrase: resolvedPassphrase,
      },
    });

    const privBuf = Buffer.from(privateKey, 'utf8');
    try {
      writeExclusivePrivateFile(privatePath, privBuf, true, tracker, runtime);
    } finally {
      privBuf.fill(0);
    }
    writeExclusivePrivateFile(publicPath, publicKey, false, tracker, runtime);

    const permissionProtection =
      (runtime.platform || process.platform) === 'win32'
        ? 'windows-owner-acl'
        : 'posix-0700/0600';

    return {
      ok: true,
      mode: 'keygen',
      modulusBits: MIN_RSA_MODULUS_BITS,
      privateKeyFormat: 'encrypted-pkcs8-aes-256-cbc',
      permissionProtection,
      keyDir,
      privateKeyPath: privatePath,
      publicKeyPath: publicPath,
      warning:
        'Keep vibesridge-backup-private.pem strictly on your PC. Only paste vibesridge-backup-public.pem.',
    };
  } catch (err) {
    const cleanupErrors = cleanupCreatedArtifacts(tracker, runtime);
    if (cleanupErrors.length > 0) {
      const origMsg = err instanceof Error ? err.message : String(err);
      throw new Error(`${origMsg} | ${formatCleanupFailureMessage(cleanupErrors)}`);
    }
    throw err;
  } finally {
    resolvedPassphrase = undefined;
  }
}

function compareExactMaps(expected, actual, label) {
  const expKeys = Object.keys(expected).sort();
  const actKeys = Object.keys(actual).sort();
  if (expKeys.length !== actKeys.length) {
    const missing = actKeys.filter((k) => !(k in expected));
    const extra = expKeys.filter((k) => !(k in actual));
    throw new Error(
      `${label} mismatch: incomplete or extra keys (missing=[${missing.join(', ')}], extra=[${extra.join(', ')}]).`
    );
  }
  for (let i = 0; i < expKeys.length; i++) {
    const key = expKeys[i];
    if (key !== actKeys[i]) {
      throw new Error(`${label} mismatch: expected key "${key}" vs actual "${actKeys[i]}".`);
    }
    if (actual[key] !== expected[key]) {
      throw new Error(
        `${label} count mismatch for "${key}": expected=${expected[key]}, actual=${actual[key]}.`
      );
    }
  }
}

/**
 * @param {object} opts
 * @param {string} opts.inPath
 * @param {string} opts.keyPath
 * @param {boolean} [opts.retainPlaintext]
 * @param {string | undefined} [opts.outPath]
 * @param {string | undefined} [opts.expectedSha256]
 * @param {string | undefined} [opts.expectedCountsRaw]
 * @param {string | undefined} [opts.expectedRolesRaw]
 * @param {string | undefined} [opts.passphrase]
 * @param {boolean} [opts.passphraseStdin]
 * @param {any} [opts.runtime]
 */
export async function decryptAndVerifyOfflineBackup({
  inPath,
  keyPath,
  retainPlaintext = false,
  outPath = undefined,
  expectedSha256 = undefined,
  expectedCountsRaw = undefined,
  expectedRolesRaw = undefined,
  passphrase = undefined,
  passphraseStdin = false,
  runtime = {},
}) {
  if (Boolean(retainPlaintext) !== Boolean(outPath)) {
    throw new Error(
      'Conflicting options: retainPlaintext and outPath must both be set or both omitted.'
    );
  }

  // 1. Validate expected SHA-256, table counts, and role totals BEFORE any prompt or decryption.
  const validatedSha256 = validateExpectedSha256PreDecrypt(expectedSha256);
  const validatedCounts = validateExpectedCountsPreDecrypt(expectedCountsRaw);
  const validatedRoles = validateExpectedRolesPreDecrypt(expectedRolesRaw, validatedCounts);

  const absIn = path.resolve(inPath);
  const absKey = path.resolve(keyPath);
  const absOut = outPath ? path.resolve(outPath) : undefined;
  const platform = runtime.platform || process.platform;

  const normIn = normalizePathForCompare(absIn, platform);
  const normKey = normalizePathForCompare(absKey, platform);
  if (normIn === normKey) {
    throw new Error('Input backup path and private key path cannot point to the same file.');
  }
  if (absOut) {
    const normOut = normalizePathForCompare(absOut, platform);
    if (normOut === normIn || normOut === normKey) {
      throw new Error('Output path collides with the input backup or private key file.');
    }
    let outExists = false;
    try {
      fs.lstatSync(absOut);
      outExists = true;
    } catch (err) {
      if (!(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT')) {
        throw err;
      }
    }
    if (outExists) {
      throw new Error(`Refusing to overwrite existing output path "${absOut}".`);
    }
  }

  if (!fs.existsSync(absIn) || !fs.statSync(absIn).isFile()) {
    throw new Error(`Encrypted backup file not found: ${absIn}`);
  }
  if (!fs.existsSync(absKey) || !fs.statSync(absKey).isFile()) {
    throw new Error(`Private key file not found: ${absKey}`);
  }

  // 2. Read encrypted payload & header check before prompting for passphrase.
  const encryptedBytes = fs.readFileSync(absIn);
  const minHeader = PKE_MAGIC_HEADER.length + WRAPPED_LEN_BYTES;
  if (encryptedBytes.length <= minHeader) {
    throw new Error('Encrypted backup file is corrupted or truncated.');
  }

  let offset = 0;
  const magic = encryptedBytes.subarray(offset, offset + PKE_MAGIC_HEADER.length);
  offset += PKE_MAGIC_HEADER.length;
  if (!crypto.timingSafeEqual(magic, PKE_MAGIC_HEADER)) {
    throw new Error('Invalid backup magic header (expected EVTFYPKE1).');
  }

  const wrappedLenBuf = encryptedBytes.subarray(offset, offset + WRAPPED_LEN_BYTES);
  const wrappedLen = wrappedLenBuf.readUInt16BE(0);
  offset += WRAPPED_LEN_BYTES;

  const minRemaining = wrappedLen + IV_BYTES + AUTH_TAG_BYTES + SHA256_BYTES + 1;
  if (wrappedLen <= 0 || encryptedBytes.length - offset < minRemaining) {
    throw new Error('Encrypted backup payload is truncated or malformed.');
  }

  const wrappedDek = encryptedBytes.subarray(offset, offset + wrappedLen);
  offset += wrappedLen;
  const iv = encryptedBytes.subarray(offset, offset + IV_BYTES);
  offset += IV_BYTES;
  const authTag = encryptedBytes.subarray(offset, offset + AUTH_TAG_BYTES);
  offset += AUTH_TAG_BYTES;
  const embeddedSha256 = encryptedBytes.subarray(offset, offset + SHA256_BYTES);
  offset += SHA256_BYTES;
  const ciphertext = encryptedBytes.subarray(offset);

  // 3. Acquire passphrase securely and decrypt private key (encrypted PKCS#8).
  const keyPemBuf = fs.readFileSync(absKey);
  let resolvedPassphrase = passphrase;
  let privateKeyObj;
  try {
    const keyText = keyPemBuf.toString('utf8').trim();
    if (!keyText.includes('-----BEGIN ENCRYPTED PRIVATE KEY-----')) {
      throw new Error(
        'Private key must be an encrypted PKCS#8 PEM file (-----BEGIN ENCRYPTED PRIVATE KEY-----).'
      );
    }
    if (resolvedPassphrase === undefined) {
      resolvedPassphrase = await promptPassphraseForDecrypt(passphraseStdin, runtime);
    } else if (!resolvedPassphrase) {
      throw new Error('Private-key passphrase cannot be empty.');
    }

    try {
      privateKeyObj = crypto.createPrivateKey({
        key: keyText,
        format: 'pem',
        passphrase: resolvedPassphrase,
      });
    } catch {
      throw new Error('Failed to unlock encrypted private key: wrong passphrase or corrupted key.');
    }

    if (
      privateKeyObj.type !== 'private' ||
      privateKeyObj.asymmetricKeyType !== 'rsa' ||
      (privateKeyObj.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_MODULUS_BITS
    ) {
      throw new Error(`Private key must be an RSA key of at least ${MIN_RSA_MODULUS_BITS} bits.`);
    }
  } finally {
    keyPemBuf.fill(0);
    resolvedPassphrase = undefined;
  }

  let dek = Buffer.alloc(0);
  let plaintext = Buffer.alloc(0);
  const tempTracker = { createdFiles: [], createdDirs: [] };
  const retainedTracker = { createdFiles: [], createdDirs: [] };
  /** @type {unknown} */
  let mainError = null;
  /** @type {any} */
  let successResult = null;

  try {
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
      throw new Error('Private key decryption failed: wrong private key or corrupted key envelope.');
    }

    const decipher = crypto.createDecipheriv('aes-256-gcm', dek, iv);
    const aad = Buffer.concat([PKE_MAGIC_HEADER, wrappedLenBuf, wrappedDek, embeddedSha256]);
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    try {
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new Error('AES-256-GCM authentication failed: backup payload was tampered with.');
    }

    const actualSha256 = crypto.createHash('sha256').update(plaintext).digest();
    if (!crypto.timingSafeEqual(actualSha256, embeddedSha256)) {
      throw new Error('Decrypted SHA-256 checksum mismatch against embedded digest.');
    }

    const actualSha256Hex = actualSha256.toString('hex');
    if (validatedSha256 && validatedSha256 !== actualSha256Hex) {
      throw new Error(
        `SHA-256 mismatch vs expected checksum: expected=${validatedSha256}, actual=${actualSha256Hex}.`
      );
    }

    if (
      plaintext.length < SQLITE_FILE_MAGIC.length ||
      !plaintext.subarray(0, SQLITE_FILE_MAGIC.length).equals(SQLITE_FILE_MAGIC)
    ) {
      throw new Error('Decrypted payload is not a valid SQLite 3 database file.');
    }

    // 4. Verify exclusively through a fresh private temporary database opened read-only.
    const tempBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibesridge-verify-'));
    tempTracker.createdDirs.push(tempBaseDir);
    enforcePrivatePathPermissions(tempBaseDir, true, runtime);

    const tempVerifyDbPath = path.join(tempBaseDir, 'verify.db');
    writeExclusivePrivateFile(tempVerifyDbPath, plaintext, true, tempTracker, runtime);

    let integrityCheck = 'failed';
    /** @type {Record<string, number>} */
    const tableCounts = {};
    /** @type {Record<string, number>} */
    const actualRoles = {};
    let profileRolesDetail = [];

    const dbConn = new DatabaseSync(tempVerifyDbPath, { readOnly: true });
    try {
      const integ = dbConn.prepare('PRAGMA integrity_check').get();
      integrityCheck = String(integ?.integrity_check || 'failed');
      if (integrityCheck !== 'ok') {
        throw new Error(`SQLite PRAGMA integrity_check failed: ${integrityCheck}`);
      }

      const tables = dbConn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all();
      for (const row of tables) {
        const quoted = quoteSqliteIdent(row.name);
        const countRow = dbConn.prepare(`SELECT COUNT(*) AS c FROM ${quoted}`).get();
        tableCounts[row.name] = Number(countRow.c);
      }

      if (tableCounts.profiles !== undefined) {
        const roleTotals = dbConn
          .prepare('SELECT role, COUNT(*) AS count FROM profiles GROUP BY role ORDER BY role')
          .all();
        for (const r of roleTotals) {
          actualRoles[String(r.role)] = Number(r.count);
        }
        profileRolesDetail = dbConn
          .prepare(
            'SELECT role, host_status, is_suspended, COUNT(*) AS count FROM profiles GROUP BY role, host_status, is_suspended ORDER BY role'
          )
          .all();
      }
    } finally {
      dbConn.close();
    }

    if (validatedCounts) {
      compareExactMaps(validatedCounts, tableCounts, 'Table count parity');
    }

    if (validatedRoles) {
      if (tableCounts.profiles === undefined) {
        throw new Error('Role parity verification failed: "profiles" table is missing.');
      }
      compareExactMaps(validatedRoles, actualRoles, 'Profile role parity');
    }

    // Optional test/hook point after temp verification before cleanup
    if (typeof runtime.beforeTempCleanup === 'function') {
      runtime.beforeTempCleanup({ tempBaseDir, tempVerifyDbPath });
    }

    // 5. Retain plaintext DB only when explicitly requested, inside a fresh dedicated private subdirectory.
    let retainedPlaintextPath;
    if (retainPlaintext && absOut) {
      try {
        const retainedDir = allocatePrivateContainerDirectory(
          path.dirname(absOut),
          'vibesridge-plaintext',
          retainedTracker,
          runtime
        );
        const retainedTargetPath = path.join(retainedDir, path.basename(absOut));
        writeExclusivePrivateFile(retainedTargetPath, plaintext, true, retainedTracker, runtime);
        retainedPlaintextPath = retainedTargetPath;
      } catch (err) {
        const retainedCleanupErrors = cleanupCreatedArtifacts(retainedTracker, runtime);
        if (retainedCleanupErrors.length > 0) {
          const origMsg = err instanceof Error ? err.message : String(err);
          throw new Error(`${origMsg} | ${formatCleanupFailureMessage(retainedCleanupErrors)}`);
        }
        throw err;
      }
    }

    successResult = {
      ok: true,
      mode: 'decrypt',
      sha256: actualSha256Hex,
      sha256ManifestVerified: Boolean(validatedSha256),
      integrityCheck,
      tableCounts,
      tableParityVerified: Boolean(validatedCounts),
      tableParityStatus: validatedCounts ? 'verified' : 'unverified',
      actualRoles,
      profileRolesDetail,
      roleParityVerified: Boolean(validatedRoles),
      roleParityStatus: validatedRoles ? 'verified' : 'unverified',
      plaintextRetained: Boolean(retainedPlaintextPath),
      retainedPlaintextPath: retainedPlaintextPath || null,
      deletionNote: DELETION_ERASURE_NOTE,
    };
  } catch (err) {
    mainError = err;
  } finally {
    if (dek.length > 0) dek.fill(0);
    if (plaintext.length > 0) plaintext.fill(0);
    const cleanupErrors = cleanupCreatedArtifacts(tempTracker, runtime);
    if (cleanupErrors.length > 0) {
      const cleanupMsg = formatCleanupFailureMessage(cleanupErrors);
      if (mainError) {
        const origMsg = mainError instanceof Error ? mainError.message : String(mainError);
        // Preserve original verification error while reporting remaining temporary artifacts.
        mainError = new Error(`${origMsg} | Additional ${cleanupMsg}`);
      } else {
        mainError = new Error(cleanupMsg);
      }
      successResult = null;
    }
  }

  if (mainError) {
    throw mainError;
  }
  return successResult;
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  (async () => {
    try {
      const { mode, flags } = parseOfflineCliArgs(process.argv.slice(2));
      if (mode === 'keygen') {
        const result = await generateEncryptedRsa4096KeyPair({
          outDirInput: String(flags['out-dir']),
          passphraseStdin: Boolean(flags['passphrase-stdin']),
        });
        console.log(JSON.stringify(result, null, 2));
      } else {
        const result = await decryptAndVerifyOfflineBackup({
          inPath: String(flags.in),
          keyPath: String(flags.key),
          retainPlaintext: Boolean(flags['retain-plaintext']),
          outPath: flags.out ? String(flags.out) : undefined,
          expectedSha256: flags['expected-sha256'] ? String(flags['expected-sha256']) : undefined,
          expectedCountsRaw: flags['expected-counts']
            ? String(flags['expected-counts'])
            : undefined,
          expectedRolesRaw: flags['expected-roles'] ? String(flags['expected-roles']) : undefined,
          passphraseStdin: Boolean(flags['passphrase-stdin']),
        });
        console.log(JSON.stringify(result, null, 2));
      }
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
  })();
}
