import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { smsSegments } from '@hf/shared';
import { CONFIG, type Config } from '../config';

export interface OutboundMessage {
  channel: 'sms' | 'whatsapp' | 'email' | 'push';
  to: string;
  locale: 'ar' | 'en';
  body: string;
  subject?: string;
  providerTemplateId?: string | null;
  templateVars?: Record<string, string>;
  data?: { path: string };
}
export interface SendResult {
  providerMessageId: string;
  segments?: number;
  cost?: number; // piastres
}
export interface ChannelProvider {
  send(m: OutboundMessage): Promise<SendResult>;
}

export const SMS_COST_PER_SEGMENT = 25; // piastres, configurable per contract
export const WHATSAPP_COST = 40;

/**
 * Cequens SMS + WhatsApp (FR-COM-1), per developer.cequens.com: sign in with the service username and API key for a
 * JWT (POST /auth/v1/tokens/), send with POST /sms/v1/messages and `Authorization: Bearer <JWT>`. Arabic and other
 * non-GSM text goes as messageType "unicode". Delivery receipts come back to dlrUrl (see the webhook in comms.ts).
 */
@Injectable()
export class CequensProvider implements ChannelProvider {
  private readonly log = new Logger('Cequens');
  private token: string | null = null;
  constructor(@Inject(CONFIG) private readonly cfg: Config) {}

  /** The JWT to send. Cached; signed in again once when Cequens answers 401. */
  private async accessToken(refresh = false): Promise<string> {
    if (this.cfg.CEQUENS_ACCESS_TOKEN) return this.cfg.CEQUENS_ACCESS_TOKEN;
    if (this.token && !refresh) return this.token;
    if (!this.cfg.CEQUENS_USERNAME || !this.cfg.CEQUENS_API_KEY) throw new Error('cequens_not_configured');
    const res = await fetch(`${this.cfg.CEQUENS_BASE_URL}/auth/v1/tokens/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: this.cfg.CEQUENS_API_KEY, userName: this.cfg.CEQUENS_USERNAME }),
      signal: AbortSignal.timeout(15000),
    });
    const json = (await res.json().catch(() => ({}))) as { data?: { access_token?: string } };
    if (!res.ok || !json.data?.access_token) {
      this.log.warn(`Cequens sign-in failed ${res.status}`);
      throw new Error(`cequens_signin_${res.status}`);
    }
    this.token = json.data.access_token;
    return this.token;
  }

  /** Delivery receipts URL. Cequens does not sign receipts, so the URL carries a secret the webhook checks. */
  dlrUrl() {
    return `${this.cfg.API_PUBLIC_URL}/v1/webhooks/cequens?token=${encodeURIComponent(this.cfg.CEQUENS_WEBHOOK_SECRET)}`;
  }

  async send(m: OutboundMessage): Promise<SendResult> {
    const recipient = m.to.replace(/^\+/, '');
    const isWa = m.channel === 'whatsapp';
    const seg = smsSegments(m.body);
    const body = isWa
      ? { recipient, type: 'template', template: { name: m.providerTemplateId, language: m.locale, parameters: Object.values(m.templateVars ?? {}) } }
      : {
          // Cequens rejects raw Arabic as "unicode" (code -17 "Invalid Unicode data"): unicode text goes hex-encoded as
          // UCS-2 big-endian. Verified on a real handset, December 2026.
          messageText: seg.encoding === 'GSM-7' ? m.body : Buffer.from(m.body, 'utf16le').swap16().toString('hex').toUpperCase(),
          senderName: m.locale === 'ar' ? this.cfg.CEQUENS_SENDER_AR : this.cfg.CEQUENS_SENDER_EN,
          messageType: seg.encoding === 'GSM-7' ? 'text' : 'unicode',
          recipients: recipient,
          // Ask for delivery receipts (acknowledgement 0|1); Push DLR must also be enabled on the Cequens account.
          acknowledgement: 1,
          dlrUrl: this.dlrUrl(),
        };
    const post = async (token: string) =>
      fetch(`${this.cfg.CEQUENS_BASE_URL}${isWa ? '/whatsapp/v1/messages' : '/sms/v1/messages'}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
    let res = await post(await this.accessToken());
    if (res.status === 401 && !this.cfg.CEQUENS_ACCESS_TOKEN) res = await post(await this.accessToken(true));
    const json = (await res.json().catch(() => ({}))) as {
      replyCode?: number;
      data?: { SentSMSIDs?: { SMSId: string }[]; InvalidRecipients?: string; messageId?: string };
      error?: { internalErrors?: { code: number; details: string }[] };
    };
    if (!res.ok || (json.replyCode !== undefined && json.replyCode !== 0)) {
      // e.g. -12 invalid sender name, -17 not enough credits, -6 no valid recipient (developer.cequens.com).
      const code = json.error?.internalErrors?.[0]?.code;
      this.log.warn(`Cequens ${m.channel} failed ${res.status}${code !== undefined ? ` (code ${code}: ${json.error?.internalErrors?.[0]?.details})` : ''}`);
      throw new Error(`cequens_${code ?? res.status}`);
    }
    if (!isWa && json.data?.InvalidRecipients) throw new Error('cequens_invalid_recipient');
    const id = json.data?.SentSMSIDs?.[0]?.SMSId ?? json.data?.messageId ?? randomUUID();
    const segments = isWa ? 1 : seg.segments;
    return { providerMessageId: id, segments, cost: isWa ? WHATSAPP_COST : segments * SMS_COST_PER_SEGMENT };
  }
}

export function verifyCequensSignature(secret: string, header: string | undefined, raw: Buffer): boolean {
  if (!header) return false;
  const expected = createHmac('sha256', secret).update(raw).digest('hex');
  const a = Buffer.from(header, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Records messages in memory; used in dev and tests. */
@Injectable()
export class FakeProvider implements ChannelProvider {
  readonly sent: (OutboundMessage & { id: string })[] = [];
  private readonly log = new Logger('FakeMessaging');
  async send(m: OutboundMessage): Promise<SendResult> {
    const id = `fake_${randomUUID()}`;
    this.sent.push({ ...m, id });
    // Never log message bodies (they may contain OTPs or PHI) - SEC-11.
    this.log.debug(`would send ${m.channel} to ${m.to.slice(0, 6)}…`);
    return { providerMessageId: id, segments: m.channel === 'sms' ? smsSegments(m.body).segments : 1, cost: m.channel === 'sms' ? smsSegments(m.body).segments * SMS_COST_PER_SEGMENT : 0 };
  }
}

/** SMTP email via nodemailer. */
@Injectable()
export class SmtpProvider implements ChannelProvider {
  private transport: import('nodemailer').Transporter | null = null;
  constructor(@Inject(CONFIG) private readonly cfg: Config) {}
  async send(m: OutboundMessage): Promise<SendResult> {
    if (!this.transport) {
      const nm = await import('nodemailer');
      this.transport = nm.createTransport(this.cfg.SMTP_URL!);
    }
    const info = await this.transport.sendMail({ from: this.cfg.MAIL_FROM, to: m.to, subject: m.subject ?? 'HealthFlow', text: m.body, html: `<div dir="${m.locale === 'ar' ? 'rtl' : 'ltr'}">${m.body.replace(/</g, '&lt;').replace(/\n/g, '<br>')}</div>` });
    return { providerMessageId: info.messageId, cost: 0 };
  }
}

/** FCM HTTP v1 with a service-account OAuth token (FR-COM-7: per-device tokens only). */
@Injectable()
export class FcmProvider implements ChannelProvider {
  private token: { value: string; exp: number } | null = null;
  constructor(@Inject(CONFIG) private readonly cfg: Config) {}

  private async accessToken(sa: { client_email: string; private_key: string; project_id: string }) {
    if (this.token && this.token.exp > Date.now() + 60000) return this.token.value;
    const { SignJWT, importPKCS8 } = await import('jose');
    const key = await importPKCS8(sa.private_key, 'RS256');
    const assertion = await new SignJWT({ scope: 'https://www.googleapis.com/auth/firebase.messaging' })
      .setProtectedHeader({ alg: 'RS256' }).setIssuer(sa.client_email).setAudience('https://oauth2.googleapis.com/token').setIssuedAt().setExpirationTime('1h').sign(key);
    const res = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }) });
    const json = (await res.json()) as { access_token: string; expires_in: number };
    this.token = { value: json.access_token, exp: Date.now() + json.expires_in * 1000 };
    return json.access_token;
  }

  async send(m: OutboundMessage): Promise<SendResult> {
    const sa = JSON.parse(this.cfg.FCM_SERVICE_ACCOUNT_JSON!);
    const res = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${await this.accessToken(sa)}` },
      // Push payloads carry no PHI: a generic title, body text, and a deep link.
      body: JSON.stringify({ message: { token: m.to, notification: { title: m.subject ?? 'HealthFlow', body: m.body }, data: m.data ? { path: m.data.path } : undefined } }),
    });
    if (!res.ok) throw new Error(`fcm_${res.status}`);
    const json = (await res.json()) as { name: string };
    return { providerMessageId: json.name, cost: 0 };
  }
}

export const CHANNELS = Symbol('CHANNELS');
export type ChannelRegistry = Record<OutboundMessage['channel'], ChannelProvider>;
