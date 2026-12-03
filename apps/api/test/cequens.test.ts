import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { Client } from 'pg';
import { loadConfig } from '../src/config';
import { CequensProvider } from '../src/integrations/messaging';
import { startHarness, type Harness } from './harness';

/** The Cequens contract as documented at developer.cequens.com (sign-in, Sending SMS, DLR Webhook). */
describe('Cequens SMS client', () => {
  const cfg = loadConfig({ CEQUENS_MODE: 'http', CEQUENS_USERNAME: 'svc-user', CEQUENS_API_KEY: 'api-key', CEQUENS_SENDER_AR: 'عيادة', CEQUENS_SENDER_EN: 'Clinic', API_PUBLIC_URL: 'https://api.example', CEQUENS_WEBHOOK_SECRET: 's3cret' } as NodeJS.ProcessEnv);
  const calls: { url: string; init: RequestInit }[] = [];
  let tokenCalls = 0;
  let expireNextSend = false;
  beforeAll(() => {
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
      if (url.endsWith('/auth/v1/tokens/')) {
        tokenCalls++;
        return json({ replyCode: 0, data: { access_token: `jwt-${tokenCalls}` } });
      }
      if (expireNextSend) {
        expireNextSend = false;
        return json({ replyCode: -1 }, 401);
      }
      const b = JSON.parse(String(init.body));
      if (b.senderName === 'bad') return json({ replyCode: -1, error: { status: 400, internalErrors: [{ code: -12, details: 'Invalid Sender Name' }] } }, 400);
      return json({ replyCode: 0, data: { SentSMSIDs: [{ SMSId: 'cq-123' }], InvalidRecipients: '' } });
    });
  });
  afterEach(() => (calls.length = 0));
  afterAll(() => vi.unstubAllGlobals());

  it('signs in once, then sends with the JWT, unicode for Arabic and a tokenised DLR URL', async () => {
    const p = new CequensProvider(cfg);
    const r = await p.send({ channel: 'sms', to: '+201001234567', body: 'رمز الدخول 123456', locale: 'ar' } as never);
    expect(r.providerMessageId).toBe('cq-123');
    const signin = calls.find((c) => c.url.endsWith('/auth/v1/tokens/'))!;
    expect(JSON.parse(String(signin.init.body))).toEqual({ apiKey: 'api-key', userName: 'svc-user' });
    const send = calls.find((c) => c.url.endsWith('/sms/v1/messages'))!;
    expect((send.init.headers as Record<string, string>).authorization).toBe('Bearer jwt-1');
    const body = JSON.parse(String(send.init.body));
    expect(body.messageText).toBe(Buffer.from('رمز الدخول 123456', 'utf16le').swap16().toString('hex').toUpperCase());
    expect(body.messageText.startsWith('0631')).toBe(true); // ر = U+0631
    expect(body).toMatchObject({ acknowledgement: 1, messageType: 'unicode', recipients: '201001234567', senderName: 'عيادة', dlrUrl: 'https://api.example/v1/webhooks/cequens?token=s3cret' });
    await p.send({ channel: 'sms', to: '+201001234567', body: 'Your code is 123456', locale: 'en' } as never);
    expect(JSON.parse(String(calls.at(-1)!.init.body)).messageType).toBe('text');
    expect(tokenCalls).toBe(1); // the JWT is reused
  });

  it('signs in again once after a 401 and reports Cequens error codes', async () => {
    const p = new CequensProvider(cfg);
    await p.send({ channel: 'sms', to: '+201001234567', body: 'hi', locale: 'en' } as never);
    expireNextSend = true;
    await p.send({ channel: 'sms', to: '+201001234567', body: 'hi', locale: 'en' } as never);
    expect((calls.at(-1)!.init.headers as Record<string, string>).authorization).toMatch(/^Bearer jwt-\d+$/);
    const bad = new CequensProvider({ ...cfg, CEQUENS_SENDER_EN: 'bad' });
    await expect(bad.send({ channel: 'sms', to: '+201001234567', body: 'hi', locale: 'en' } as never)).rejects.toThrow('cequens_-12');
  });
});

describe('Cequens delivery receipts', () => {
  let h: Harness;
  let msgId: string;
  const sql = async (q: string, p: unknown[] = []) => {
    const c = new Client({ connectionString: h.env.adminUrl });
    await c.connect();
    try {
      return (await c.query(q, p)).rows;
    } finally {
      await c.end();
    }
  };
  beforeAll(async () => {
    h = await startHarness('hf_test_api_cequens');
    const rows = await sql(`insert into messages (organisation_id, event, channel, recipient, locale, status, provider_message_id) values ($1, 'otp', 'sms', '+201001234567', 'ar', 'sent', 'cq-dlr-1') returning id`, [h.env.demo.orgId]);
    msgId = rows[0].id;
  }, 180000);
  afterAll(async () => {
    await h?.close();
  });

  it('accepts the documented query-parameter receipt only with the URL token', async () => {
    const secret = h.cfg.CEQUENS_WEBHOOK_SECRET;
    expect((await h.http().post('/v1/webhooks/cequens?msgid=cq-dlr-1&statusid=1&token=wrong')).status).toBe(403);
    const ok = await h.http().post(`/v1/webhooks/cequens?msgid=cq-dlr-1&statusid=1&to=201001234567&token=${encodeURIComponent(secret)}`);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await sql('select status from messages where id = $1', [msgId]))[0].status).toBe('delivered');
    // statusid 2 (UnDelivered) on another message is a failure, not a delivery.
    await sql(`insert into messages (organisation_id, event, channel, recipient, locale, status, provider_message_id) values ($1, 'otp', 'sms', '+201001234568', 'ar', 'sent', 'cq-dlr-2')`, [h.env.demo.orgId]);
    await h.http().post(`/v1/webhooks/cequens?msgid=cq-dlr-2&statusid=2&token=${encodeURIComponent(secret)}`);
    expect((await sql(`select status from messages where provider_message_id = 'cq-dlr-2'`))[0].status).toBe('failed');
  });

  it('still accepts signed JSON receipts', async () => {
    await sql(`update messages set status = 'sent' where id = $1`, [msgId]);
    const raw = JSON.stringify({ messageId: 'cq-dlr-1', status: 'UnDelivered' });
    const sig = createHmac('sha256', h.cfg.CEQUENS_WEBHOOK_SECRET).update(raw).digest('hex');
    const r = await h.http().post('/v1/webhooks/cequens').set('content-type', 'application/json').set('x-cequens-signature', sig).send(raw);
    expect(r.status).toBe(200);
    expect((await sql('select status from messages where id = $1', [msgId]))[0].status).toBe('failed');
  });
});

describe('staging OTP test numbers', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness('hf_test_api_otptest', { OTP_DEV_ECHO: 'false', OTP_TEST_NUMBERS: '+201000000099', OTP_TEST_CODE: '246810' });
  }, 180000);
  afterAll(async () => {
    await h?.close();
  });

  it('accepts the fixed code for a test number without sending an SMS, and only for that number', async () => {
    const before = h.sms.sent.length;
    const req = await h.http().post('/v1/auth/otp/request').set('x-org', 'demo').send({ phone: '01000000099' });
    expect(req.status, JSON.stringify(req.body)).toBe(200);
    expect(h.sms.sent.length).toBe(before);
    const ok = await h.http().post('/v1/auth/otp/verify').set('x-org', 'demo').send({ phone: '01000000099', code: '246810' });
    expect(ok.body.accessToken).toBeTruthy();
    await h.http().post('/v1/auth/otp/request').set('x-org', 'demo').send({ phone: '01000000098' });
    expect(h.sms.sent.length).toBe(before + 1);
    const other = await h.http().post('/v1/auth/otp/verify').set('x-org', 'demo').send({ phone: '01000000098', code: '246810' });
    expect(other.body.accessToken).toBeUndefined();
  });

  it('is refused in production', () => {
    expect(() => loadConfig({ NODE_ENV: 'production', OTP_TEST_NUMBERS: '+201000000099', OTP_TEST_CODE: '246810' } as NodeJS.ProcessEnv)).toThrow();
  });
});
