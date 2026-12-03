import { getEmailProviderName, isProduction } from './config.ts';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface EmailDeliveryResult {
  delivered: boolean;
  provider: string;
  messageId?: string;
}

export interface EmailTransport {
  readonly providerName: string;
  isConfigured(): boolean;
  send(message: EmailMessage): Promise<EmailDeliveryResult>;
}

export class EmailDeliveryError extends Error {
  readonly provider: string;
  readonly status: number;
  readonly providerCode: string;

  constructor(params: { provider: string; status: number; providerCode?: string; message?: string }) {
    const code = params.providerCode || 'unknown';
    super(
      params.message ||
        `Email delivery failed via ${params.provider} (status=${params.status}, code=${code}).`
    );
    this.name = 'EmailDeliveryError';
    this.provider = params.provider;
    this.status = params.status;
    this.providerCode = code;
  }
}

function sanitizeProviderCode(raw: unknown, fallbackStatus: number): string {
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const cleaned = raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_.-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 64);
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  return fallbackStatus > 0 ? `http_${fallbackStatus}` : 'unknown';
}

async function createSanitizedDeliveryError(provider: string, res: Response): Promise<EmailDeliveryError> {
  let providerCode = `http_${res.status}`;
  try {
    const contentType = String(res.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('application/json')) {
      const rawText = (await res.text()).slice(0, 2048);
      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      const candidate = parsed.code ?? parsed.name ?? parsed.error;
      providerCode = sanitizeProviderCode(candidate, res.status);
    }
  } catch {
    providerCode = `http_${res.status}`;
  }
  return new EmailDeliveryError({
    provider,
    status: res.status,
    providerCode,
  });
}

function createSanitizedNetworkError(provider: string, err: unknown): EmailDeliveryError {
  let code = 'network_error';
  if (err && typeof err === 'object') {
    const record = err as { code?: unknown; cause?: { code?: unknown } };
    const rawCode = record.code ?? record.cause?.code;
    const sanitized = sanitizeProviderCode(rawCode, 0);
    if (sanitized !== 'unknown') {
      code = sanitized;
    }
  }
  return new EmailDeliveryError({
    provider,
    status: 0,
    providerCode: code,
  });
}

export function getSanitizedEmailErrorInfo(
  err: unknown,
  fallbackProvider: string
): { provider: string; status: number; providerCode: string } {
  if (err instanceof EmailDeliveryError) {
    return {
      provider: sanitizeProviderCode(err.provider, 0) || fallbackProvider,
      status: err.status,
      providerCode: sanitizeProviderCode(err.providerCode, err.status),
    };
  }
  const fallback = createSanitizedNetworkError(fallbackProvider, err);
  return {
    provider: fallback.provider,
    status: fallback.status,
    providerCode: fallback.providerCode,
  };
}

class UnconfiguredEmailTransport implements EmailTransport {
  readonly providerName = 'none';

  isConfigured(): boolean {
    return false;
  }

  async send(): Promise<EmailDeliveryResult> {
    return { delivered: false, provider: this.providerName };
  }
}

class ResendEmailTransport implements EmailTransport {
  readonly providerName = 'resend';

  private getApiKey(): string {
    return (process.env.EMAIL_API_KEY || '').trim();
  }

  private getFrom(): string {
    return (process.env.EMAIL_FROM || '').trim();
  }

  isConfigured(): boolean {
    return this.getApiKey().length > 0 && this.getFrom().length > 0;
  }

  async send(message: EmailMessage): Promise<EmailDeliveryResult> {
    if (!this.isConfigured()) {
      return { delivered: false, provider: this.providerName };
    }
    let res: Response;
    try {
      res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.getApiKey()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: this.getFrom(),
          to: [message.to],
          subject: message.subject,
          text: message.text,
          ...(message.html ? { html: message.html } : {}),
        }),
      });
    } catch (err) {
      throw createSanitizedNetworkError(this.providerName, err);
    }
    if (!res.ok) {
      throw await createSanitizedDeliveryError(this.providerName, res);
    }
    const data = (await res.json().catch(() => ({}))) as { id?: string };
    return { delivered: true, provider: this.providerName, messageId: data.id };
  }
}

class BrevoEmailTransport implements EmailTransport {
  readonly providerName = 'brevo';

  private getApiKey(): string {
    return (process.env.EMAIL_API_KEY || '').trim();
  }

  private getFrom(): string {
    return (process.env.EMAIL_FROM || '').trim();
  }

  isConfigured(): boolean {
    return this.getApiKey().length > 0 && this.getFrom().length > 0;
  }

  async send(message: EmailMessage): Promise<EmailDeliveryResult> {
    if (!this.isConfigured()) {
      return { delivered: false, provider: this.providerName };
    }
    let res: Response;
    try {
      res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': this.getApiKey(),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          sender: { email: this.getFrom(), name: 'VibesRidge' },
          to: [{ email: message.to }],
          subject: message.subject,
          textContent: message.text,
          ...(message.html ? { htmlContent: message.html } : {}),
        }),
      });
    } catch (err) {
      throw createSanitizedNetworkError(this.providerName, err);
    }
    if (!res.ok) {
      throw await createSanitizedDeliveryError(this.providerName, res);
    }
    const data = (await res.json().catch(() => ({}))) as { messageId?: string };
    return { delivered: true, provider: this.providerName, messageId: data.messageId };
  }
}

class WebhookEmailTransport implements EmailTransport {
  readonly providerName = 'webhook';

  private getWebhookUrl(): string | null {
    const raw = (process.env.EMAIL_WEBHOOK_URL || '').trim();
    if (!raw) return null;
    try {
      const parsed = new URL(raw);
      if (isProduction() && parsed.protocol !== 'https:') return null;
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
      return parsed.toString();
    } catch {
      return null;
    }
  }

  private getFrom(): string {
    return (process.env.EMAIL_FROM || '').trim();
  }

  isConfigured(): boolean {
    return Boolean(this.getWebhookUrl()) && this.getFrom().length > 0;
  }

  async send(message: EmailMessage): Promise<EmailDeliveryResult> {
    const url = this.getWebhookUrl();
    if (!url || !this.isConfigured()) {
      return { delivered: false, provider: this.providerName };
    }
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const apiKey = (process.env.EMAIL_API_KEY || '').trim();
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          from: this.getFrom(),
          to: message.to,
          subject: message.subject,
          text: message.text,
          ...(message.html ? { html: message.html } : {}),
        }),
      });
    } catch (err) {
      throw createSanitizedNetworkError(this.providerName, err);
    }
    if (!res.ok) {
      throw await createSanitizedDeliveryError(this.providerName, res);
    }
    return { delivered: true, provider: this.providerName };
  }
}

let testEmailTransportOverride: EmailTransport | null = null;

export function setEmailTransportForTests(transport: EmailTransport | null): void {
  if (isProduction() && transport !== null) {
    throw new Error('Test email transport overrides are not permitted in production.');
  }
  testEmailTransportOverride = transport;
}

export function getEmailTransport(): EmailTransport {
  if (testEmailTransportOverride) {
    return testEmailTransportOverride;
  }
  const provider = getEmailProviderName();
  if (provider === 'resend') return new ResendEmailTransport();
  if (provider === 'brevo') return new BrevoEmailTransport();
  if (provider === 'webhook') return new WebhookEmailTransport();
  return new UnconfiguredEmailTransport();
}

export async function sendPasswordResetEmail(params: {
  to: string;
  fullName: string;
  resetUrl: string;
  expiresMinutes: number;
}): Promise<EmailDeliveryResult> {
  const transport = getEmailTransport();
  if (!transport.isConfigured()) {
    return { delivered: false, provider: transport.providerName };
  }

  const safeName = params.fullName.trim() || 'there';
  const subject = 'Reset your VibesRidge password';
  const text = [
    `Hi ${safeName},`,
    '',
    'We received a request to reset the password for your VibesRidge account.',
    `Open the link below within ${params.expiresMinutes} minutes to set a new password:`,
    params.resetUrl,
    '',
    'If you did not request a password reset, you can safely ignore this email.',
  ].join('\n');

  const escapedName = safeName
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const escapedUrl = params.resetUrl
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  const html = `
    <div style="font-family:sans-serif;max-width:520px;margin:0 auto;color:#1F2937;">
      <h2 style="color:#14213D;">Reset your VibesRidge password</h2>
      <p>Hi ${escapedName},</p>
      <p>We received a request to reset the password for your VibesRidge account. This link expires in ${params.expiresMinutes} minutes and can only be used once.</p>
      <p style="margin:24px 0;">
        <a href="${escapedUrl}" style="display:inline-block;background:#14213D;color:#FFFFFF;text-decoration:none;padding:12px 20px;border-radius:10px;font-weight:600;">
          Reset Password
        </a>
      </p>
      <p style="font-size:12px;color:#64748B;">If you did not request a password reset, you can safely ignore this email.</p>
    </div>
  `.trim();

  return transport.send({
    to: params.to,
    subject,
    text,
    html,
  });
}
