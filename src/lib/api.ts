// Session Bearer & CSRF tokens are kept strictly in JS memory (never localStorage/sessionStorage)
let memoryAuthToken: string | null = null;
let memoryCsrfToken: string | null = null;
let csrfInFlight: Promise<string> | null = null;

export function setAuthToken(token: string | null) {
  memoryAuthToken = token;
}

export function getAuthToken(): string | null {
  return memoryAuthToken;
}

export function setCsrfToken(token: string | null) {
  memoryCsrfToken = token;
}

export async function ensureCsrfToken(forceRefresh = false): Promise<string> {
  if (!forceRefresh && memoryCsrfToken) {
    return memoryCsrfToken;
  }
  if (csrfInFlight && !forceRefresh) {
    return csrfInFlight;
  }
  csrfInFlight = fetch('/api/auth/csrf', {
    method: 'GET',
    credentials: 'include',
    cache: 'no-store',
  })
    .then(async (res) => {
      if (!res.ok) {
        throw new Error(`Failed to fetch CSRF token (${res.status})`);
      }
      const data = (await res.json()) as { csrfToken?: string };
      if (!data.csrfToken || typeof data.csrfToken !== 'string') {
        throw new Error('Server returned invalid CSRF token.');
      }
      memoryCsrfToken = data.csrfToken;
      return data.csrfToken;
    })
    .finally(() => {
      csrfInFlight = null;
    });

  return csrfInFlight;
}

function syncCsrfFromPayload(payload: unknown) {
  if (payload && typeof payload === 'object' && 'csrfToken' in payload) {
    const token = (payload as { csrfToken?: unknown }).csrfToken;
    if (typeof token === 'string' && token.length > 0) {
      memoryCsrfToken = token;
    }
  }
}

export async function apiFetch<T>(
  path: string,
  options: RequestInit & { gateToken?: string } = {}
): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const isMutation =
    method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';

  const headers = new Headers(options.headers);
  if (isMutation && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  } else if (!headers.has('Content-Type') && options.body && typeof options.body === 'string') {
    headers.set('Content-Type', 'application/json');
  }
  if (memoryAuthToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${memoryAuthToken}`);
  }
  if (options.gateToken) {
    headers.set('X-Gate-Token', options.gateToken);
  }
  if (isMutation && !headers.has('X-CSRF-Token')) {
    const csrf = await ensureCsrfToken();
    headers.set('X-CSRF-Token', csrf);
  }

  const res = await fetch(path, {
    ...options,
    method,
    credentials: 'include',
    headers,
  });

  const contentType = res.headers.get('content-type') || '';
  if (!res.ok) {
    if (contentType.includes('application/json')) {
      const errJson = (await res.json()) as { error?: string; csrfToken?: string };
      syncCsrfFromPayload(errJson);
      if (res.status === 403 && errJson.error && /csrf/i.test(errJson.error)) {
        memoryCsrfToken = null;
      }
      throw new Error(errJson.error || `Request failed (${res.status})`);
    }
    throw new Error(`Request failed (${res.status})`);
  }

  if (contentType.includes('application/json')) {
    const json = (await res.json()) as T;
    syncCsrfFromPayload(json);
    return json;
  }
  return (await res.text()) as unknown as T;
}

export interface EncryptedBackupDownloadResult {
  blob: Blob;
  filename: string;
  sha256: string;
  tableCounts: Record<string, number>;
}

export async function apiDownloadEncryptedBackup(params: {
  publicKeyPem: string;
  currentPassword: string;
}): Promise<EncryptedBackupDownloadResult> {
  const headers = new Headers();
  headers.set('Content-Type', 'application/json');
  if (memoryAuthToken) {
    headers.set('Authorization', `Bearer ${memoryAuthToken}`);
  }
  const csrf = await ensureCsrfToken();
  headers.set('X-CSRF-Token', csrf);

  const res = await fetch('/api/admin/backup/encrypted-export', {
    method: 'POST',
    credentials: 'include',
    cache: 'no-store',
    headers,
    body: JSON.stringify({
      publicKeyPem: params.publicKeyPem,
      currentPassword: params.currentPassword,
    }),
  });

  const contentType = res.headers.get('content-type') || '';
  if (!res.ok) {
    if (contentType.includes('application/json')) {
      const errJson = (await res.json()) as { error?: string; csrfToken?: string };
      syncCsrfFromPayload(errJson);
      if (res.status === 403 && errJson.error && /csrf/i.test(errJson.error)) {
        memoryCsrfToken = null;
      }
      throw new Error(errJson.error || `Backup export failed (${res.status})`);
    }
    throw new Error(`Backup export failed (${res.status})`);
  }

  const disposition = res.headers.get('content-disposition') || '';
  const match = /filename="([^"]+)"/i.exec(disposition);
  const filename = match?.[1] || `vibesridge-dev-backup-${Date.now()}.db.enc`;
  const sha256 = res.headers.get('x-backup-sha256') || '';
  let tableCounts: Record<string, number> = {};
  const tablesRaw = res.headers.get('x-backup-tables-json') || '';
  if (tablesRaw) {
    try {
      tableCounts = JSON.parse(tablesRaw) as Record<string, number>;
    } catch {
      tableCounts = {};
    }
  }

  const blob = await res.blob();
  return { blob, filename, sha256, tableCounts };
}

export function saveOfflineTickets(userId: string, tickets: unknown[]) {
  try {
    localStorage.setItem(`vibesridge_tickets_${userId}`, JSON.stringify(tickets));
  } catch {
    // ignore quota errors
  }
}

export function loadOfflineTickets<T>(userId: string): T[] {
  try {
    const raw =
      localStorage.getItem(`vibesridge_tickets_${userId}`) ??
      localStorage.getItem(`eventlink_tickets_${userId}`);
    return raw ? (JSON.parse(raw) as T[]) : [];
  } catch {
    return [];
  }
}
