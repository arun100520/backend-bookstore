import { Resend } from 'resend';

export type MailSendResult =
  | { outcome: 'accepted'; messageId: string }
  | { outcome: 'retry'; category: 'transient' | 'uncertain'; retryAfterSeconds?: number }
  | { outcome: 'failed'; category: 'permanent' | 'configuration' };

const MAIL_TIMEOUT_MS = 15_000;
const CONFIG_ERROR_NAMES = new Set([
  'missing_api_key',
  'invalid_api_key',
  'restricted_api_key',
  'invalid_from_address',
  'missing_required_field',
]);
const PERMANENT_ERROR_NAMES = new Set([
  'validation_error',
  'not_found',
  'invalid_parameter',
  'invalid_attachment',
]);
const TRANSIENT_ERROR_NAMES = new Set([
  'rate_limit_exceeded',
  'daily_quota_exceeded',
  'monthly_quota_exceeded',
  'application_error',
  'internal_server_error',
]);

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, ch => HTML_ESCAPES[ch]);
}

export function formatInrFromPaise(amountInPaise: number): string {
  return `₹${(amountInPaise / 100).toFixed(2)}`;
}

export function guestAccessUrl(token: string, clientUrl = process.env.CLIENT_URL): string {
  if (!clientUrl) throw new Error('CLIENT_URL is not configured');
  const url = new URL('/guest/access', clientUrl);
  url.hash = token;
  return url.toString();
}

export function renderGuestPurchaseReceipt(input: {
  customerName: string;
  bookTitle: string;
  amountInPaise: number;
  orderNumber: string;
  accessUrl: string;
  kind: 'initial' | 'recovery' | 'correction';
}): { subject: string; html: string; text: string } {
  const amount = formatInrFromPaise(input.amountInPaise);
  const subject =
    input.kind === 'initial'
      ? `Your OwlChapter ebook receipt and download link (${input.bookTitle})`
      : `Your OwlChapter download link (${input.bookTitle})`;

  const intro =
    input.kind === 'initial'
      ? `Thank you for your purchase, ${input.customerName}. Your payment has been confirmed.`
      : `Hello ${input.customerName}, here is your updated access link for your OwlChapter purchase.`;

  const text = [
    intro,
    '',
    `Book: ${input.bookTitle} (PDF)`,
    `Paid amount: ${amount} INR`,
    `Order reference: ${input.orderNumber}`,
    '',
    'Open the protected link below to access and download your PDF (no account needed):',
    input.accessUrl,
    '',
    'This link remains valid for 7 days. If it expires later, you can request a fresh link using your order reference and purchase email on OwlChapter.',
  ].join('\n');

  const safeIntro = escapeHtml(intro);
  const safeBook = escapeHtml(input.bookTitle);
  const safeAmount = escapeHtml(amount);
  const safeOrder = escapeHtml(input.orderNumber);
  const safeUrl = escapeHtml(input.accessUrl);

  const html = `<!doctype html>
<html lang="en">
  <body style="font-family: system-ui, -apple-system, sans-serif; color: #1a1a1a; line-height: 1.5; max-width: 600px; margin: 0 auto; padding: 24px;">
    <h1 style="font-size: 20px; margin: 0 0 12px;">OwlChapter Ebook Receipt</h1>
    <p style="margin: 0 0 16px;">${safeIntro}</p>
    <table style="border-collapse: collapse; width: 100%; margin: 0 0 20px; background: #f7f7f7; border-radius: 6px;">
      <tr><td style="padding: 8px 12px; font-weight: 600;">Book</td><td style="padding: 8px 12px;">${safeBook} (PDF)</td></tr>
      <tr><td style="padding: 8px 12px; font-weight: 600;">Paid amount</td><td style="padding: 8px 12px;">${safeAmount} INR</td></tr>
      <tr><td style="padding: 8px 12px; font-weight: 600;">Order reference</td><td style="padding: 8px 12px; font-family: monospace;">${safeOrder}</td></tr>
    </table>
    <p style="margin: 0 0 20px;">
      <a href="${safeUrl}" style="display: inline-block; background: #1f2937; color: #ffffff; text-decoration: none; padding: 12px 20px; border-radius: 6px; font-weight: 600;">Access your PDF</a>
    </p>
    <p style="font-size: 13px; color: #555; margin: 0 0 8px;">Or copy this link into your browser:</p>
    <p style="font-size: 12px; color: #555; word-break: break-all; margin: 0 0 16px;">${safeUrl}</p>
    <p style="font-size: 13px; color: #555; margin: 0;">This access link stays valid for 7 days and does not require an account. If it expires later, you can request a new link from OwlChapter using your order reference and purchase email.</p>
  </body>
</html>`;

  return { subject, html, text };
}

function parseRetryAfter(headers: Record<string, string> | null | undefined): number | undefined {
  if (!headers) return undefined;
  const raw = headers['retry-after'] ?? headers['Retry-After'];
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds);
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs) && dateMs > Date.now()) return Math.ceil((dateMs - Date.now()) / 1000);
  return undefined;
}

/**
 * Reusable Resend transactional mail sender. Never includes recipient PII,
 * bearer links or API keys in thrown errors or logs.
 */
export async function sendTransactionalEmail(input: {
  to: string;
  subject: string;
  html?: string;
  text: string;
  idempotencyKey?: string;
}): Promise<MailSendResult> {
  const { RESEND_API_KEY, MAIL_FROM } = process.env;
  if (!RESEND_API_KEY || !MAIL_FROM) {
    return { outcome: 'failed', category: 'configuration' };
  }

  try {
    const resend = new Resend(RESEND_API_KEY);
    const payload = input.html
      ? { from: MAIL_FROM, to: input.to, subject: input.subject, html: input.html, text: input.text }
      : { from: MAIL_FROM, to: input.to, subject: input.subject, text: input.text };
    const response = await resend.emails.send(payload, {
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      signal: AbortSignal.timeout(MAIL_TIMEOUT_MS),
    });

    if (response.data?.id) {
      return { outcome: 'accepted', messageId: response.data.id };
    }

    const err = response.error;
    if (!err) {
      return { outcome: 'retry', category: 'uncertain' };
    }

    const retryAfterSeconds = parseRetryAfter((response as { headers?: Record<string, string> | null }).headers);
    if (err.statusCode === 401 || err.statusCode === 403 || CONFIG_ERROR_NAMES.has(err.name)) {
      return { outcome: 'failed', category: 'configuration' };
    }
    if (err.statusCode === 429 || (err.statusCode !== null && err.statusCode >= 500) || TRANSIENT_ERROR_NAMES.has(err.name)) {
      return { outcome: 'retry', category: 'transient', retryAfterSeconds };
    }
    if ((err.statusCode !== null && err.statusCode >= 400 && err.statusCode < 500) || PERMANENT_ERROR_NAMES.has(err.name)) {
      return { outcome: 'failed', category: 'permanent' };
    }
    return { outcome: 'retry', category: 'uncertain', retryAfterSeconds };
  } catch {
    // Network timeouts or aborted HTTP writes leave acceptance uncertain;
    // retries reuse the same idempotencyKey.
    return { outcome: 'retry', category: 'uncertain' };
  }
}
