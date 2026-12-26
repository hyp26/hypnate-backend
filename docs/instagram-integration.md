# Instagram Login: backend foundation

Instagram supports feature-gated professional-account connection, two-way text DMs, scoped customer names and single image/MP4 video attachments. Automatic token renewal and live provider acceptance testing are separate tasks; unsupported attachment types remain placeholders. Existing WhatsApp/Telegram routes are unchanged.

## Meta configuration (after review)

- Configure Instagram API with Instagram Login in the Meta app. No linked Facebook Page is required for this flow. The account must be a professional Business or Creator account.
- Request `instagram_business_basic` and `instagram_business_manage_messages`. For external merchant accounts, obtain the necessary access level and app review approval. Test with permitted app-role/test accounts first.
- Register the exact OAuth redirect URI `https://api.hypnate.in/api/channels/instagram/callback`.
- Configure webhook callback `https://api.hypnate.in/api/webhooks/instagram`, verification token, and the `messages` field. Enable access to messages in the Instagram account's connected tools.
- Set optional server variables documented in .env.example: Instagram Login App ID and secret, redirect URI, a random webhook verification token, the secret Meta actually uses to sign the webhook (INSTAGRAM_WEBHOOK_APP_SECRET), and the Graph API version. Do not reuse the WhatsApp verification token. Do not expose secrets in frontend variables or screenshots.
- Apply only the additive migration using `prisma migrate deploy` (plus deactivating old unverified Instagram connections). Do not use schema push. Without complete Instagram configuration, connection initiation fails closed; other channels do not require these variables.

## Endpoints

- POST /api/channels/instagram/connect with optional returnTo "settings" or "onboarding": authenticated Pro/Business seller obtains authorizationUrl and a short-lived HTTP-only state cookie. Frontend must navigate to that URL with credentials enabled on the API call.
- GET /api/channels/instagram/callback: same signed-in user and state cookie required. Redirects to the fixed frontend page with ig=connected or ig=error and a safe reason. If the login session expires mid-flow, authenticate and restart.
- GET /api/channels/instagram/status: no credentials returned; status includes username, connected, reserved, webhookState, tokenExpiresAt, and needsAttention.
- POST /api/channels/instagram/validate: verify same account, refresh a still-valid long-lived token within its last seven days, and resubscribe. Reconnect via OAuth if expired. Automatic background renewal is not yet implemented.
- POST /api/channels/instagram/disconnect: durably disable locally before remote unsubscribe. Failed removal retains a disconnect-pending reservation and can be retried. The same account can reconnect; switching/transferring accounts is intentionally not enabled.
- GET and POST /api/webhooks/instagram: Meta verification and delivery. POST requires exact raw-body SHA-256 HMAC.
- POST /api/conversations/:id/messages: existing seller-authorized route, text for Instagram, enforcing the 24-hour customer-initiated window.
- POST /api/conversations/:id/messages/media: JPEG/PNG (5 MB) or MP4 (10 MB), same authorization and reply window. Send captions separately. The backend stores media privately then preflights a five-minute signed HTTPS capability through the configured WEBHOOK_BASE_URL before contacting Meta. The warm cache is bounded and optional; another instance can retrieve private bytes from Cloudinary.
- GET/HEAD /api/webhooks/instagram/media/:file: requires the exact short-lived HMAC capability. Returns verified content type and length, with single-range support. Never share the signed URL or its query parameters; no browser credentials are required for Meta to fetch the capability.

## Outgoing media troubleshooting

- If the preflight fails, the Send API was not called. Confirm WEBHOOK_BASE_URL is the public HTTPS API origin and that Cloudflare/Render permits signed GET/HEAD requests to the Instagram media route (without a browser challenge, login, redirect or rewrite). Do not disable global security controls or make Cloudinary assets public.
- Render logs `Instagram media fetch authorized` distinguish self-checks from external requests and show no URLs/tokens. `Instagram media URL preflight failed` gives a safe reason/HTTP status; `Instagram Send API media request failed` gives only numeric provider codes and outcome. `Outbound media delivery not confirmed` includes the processing stage. Send errors/timeouts are not automatically retried because delivery may be ambiguous.
- Instagram Login uses a one-item `message.attachments` array for images and `message.attachment` for videos, matching the current documented image-collection and video request shapes. No automatic resend with alternate payloads.
- Live tests: send a fresh small JPEG/PNG, then an MP4 from an eligible conversation; verify both the recipient's Instagram inbox and the private Hypnate copy. Collect only HTTP status, Meta code/subcode and safe log lines if a failure remains.

## Security and test notes

Account ownership is unique in the database, including inactive reservations. The opaque OAuth state is stored only as a digest, bound to the initiating session's user and seller, expires after ten minutes, is consumed atomically, and cannot redirect to arbitrary URLs. Account/seller locks and a lifecycle generation fence prevent stale activation/unsubscribe races. The exact account ID comes from authenticated /me user_id (not app-scoped id); incoming entry/recipient IDs must agree. Message keys and account locks deduplicate retries and echoes. Historical reads and realtime authorization require the normalized ownership record. Legacy populated or ambiguous rows need manual review rather than blind rebinding.

The CI suite uses a disposable PostgreSQL database and mocked Instagram network requests. It does not prove real API credentials, Meta permissions or delivery. No production credentials are required for CI.

References:
- https://developers.facebook.com/docs/instagram/platform/instagram-api/changelog/
- https://www.postman.com/meta/instagram/documentation/6yqw8pt/instagram-api
- https://developers.facebook.com/docs/messenger-platform/send-messages/#limits

- https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login/messaging-api (Send Images and Send audio, video or file)
