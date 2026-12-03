import crypto from 'node:crypto';

const REF_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // Excludes 0, O, 1, I, L

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 2) return false;
  const [salt, originalHex] = parts;
  if (!salt || !originalHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const original = Buffer.from(originalHex, 'hex');
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
}

export function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function generatePasswordResetToken(): string {
  return crypto.randomBytes(32).toString('base64url'); // 256-bit CSPRNG token
}

export function generateQrToken(): string {
  return crypto.randomBytes(16).toString('hex'); // 128-bit random token
}

export function generateReferenceCode(): string {
  const bytes = crypto.randomBytes(8);
  let chars = '';
  for (let i = 0; i < 8; i++) {
    chars += REF_ALPHABET[bytes[i] % REF_ALPHABET.length];
  }
  return `VR-${chars.slice(0, 4)}-${chars.slice(4, 8)}`;
}

export function generateGatePin(): string {
  const n = crypto.randomInt(100000, 1000000);
  return String(n);
}

export function hashGatePin(pin: string, eventId: string): string {
  return sha256(`gate:${eventId}:${pin}`);
}

export function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}
