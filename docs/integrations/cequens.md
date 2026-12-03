# Cequens SMS and WhatsApp

Contract confirmed against developer.cequens.com (Signing In, Sending SMS, DLR Webhook) and with real sends to a
handset from the staging account (sender `HealthPay`), December 2026.

- Adapter: `apps/api/src/integrations/messaging.ts` (`CequensProvider`), used when `CEQUENS_MODE=http`.
- Sign-in: `POST https://apis.cequens.com/auth/v1/tokens/` with `{ "userName", "apiKey" }` returns `data.access_token`
  (a JWT whose lifetime is set on the Cequens account). The API caches it and signs in again once if a send gets 401.
  Variables: `CEQUENS_USERNAME`, `CEQUENS_API_KEY`; or a pre-issued JWT in `CEQUENS_ACCESS_TOKEN`.
- Send SMS: `POST https://apis.cequens.com/sms/v1/messages`, `Authorization: Bearer <JWT>`, body `messageText`,
  `senderName`, `messageType` (`text` for GSM-7, `unicode` for Arabic and other text; unicode `messageText` must be
  hex-encoded UCS-2 big-endian, raw Arabic is refused with -17 "Invalid Unicode data"), `recipients` (international
  digits without `+`), `dlrUrl`. Success: `replyCode: 0`, id in `data.SentSMSIDs[0].SMSId`; recipients Cequens rejects
  come back in `data.InvalidRecipients`. Errors carry `error.internalErrors[].code`, e.g. -12 invalid sender name,
  -17 not enough credits, -6 no valid recipient; the API logs and records them as `cequens_<code>`.
- Sender IDs by language: `CEQUENS_SENDER_AR`, `CEQUENS_SENDER_EN` (must be approved by Cequens/NTRA).
- Segments: GSM-7 160/153, UCS-2 70/67 (`smsSegments`); cost per segment is `SMS_COST_PER_SEGMENT` until the contract price is known.
- Delivery receipts: Cequens calls the `dlrUrl` sent with each message as `POST /v1/webhooks/cequens?msgid=…&statusid=…`
  (1 Delivered, 2 UnDelivered). Receipts are not signed, so the URL carries `token=<CEQUENS_WEBHOOK_SECRET>`, checked in
  constant time. Signed JSON receipts (HMAC-SHA256 in `X-Cequens-Signature`) are still accepted.
- WhatsApp: `/whatsapp/v1/messages` with an approved template per event (`message_templates.provider_template_id`);
  the WhatsApp request shape is not yet confirmed against the Cequens WhatsApp Business v2 reference.
- Staging only: `OTP_TEST_NUMBERS` + `OTP_TEST_CODE` let listed numbers sign in with a fixed code and no SMS; refused in production.
