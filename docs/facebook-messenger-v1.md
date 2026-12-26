# Facebook Messenger V1
The integration is optional and uses the Meta Page access token (not an Instagram or WhatsApp credential). Existing channels keep their own ownership and webhook handlers.

## Meta dashboard (test the app before requesting Advanced Access)
1. Add the Messenger use case **Engage with customers on Messenger from Meta**.
2. Configure Facebook Login / Facebook Login for Business for Page delegation. Request only pages_show_list, pages_manage_metadata, pages_messaging, pages_read_engagement; if using a Login for Business configuration, select those permissions and an OAuth user access token response. Set its valid OAuth redirect URI to the backend's exact /api/channels/facebook/callback.
3. Configure a **Page** webhook with callback /api/webhooks/facebook and the configured verify token. Subscribe to messages and message_echoes. Do not replace the WhatsApp or Instagram webhook.
4. Use a Facebook Page the test account can manage and message with. The app needs the permissions and access level required by Meta before unrelated merchants can connect.

Backend environment (never paste credentials into chat):
- FACEBOOK_APP_ID: Meta App ID for the Messenger app.
- FACEBOOK_APP_SECRET: that exact Meta app secret (also verifies signed Page webhooks).
- FACEBOOK_REDIRECT_URI: https://api.hypnate.in/api/channels/facebook/callback
- FACEBOOK_WEBHOOK_VERIFY_TOKEN: a new random token, identical in Meta webhook settings.
- FACEBOOK_GRAPH_VERSION: default v25.0; match the app-supported Graph version.
- FACEBOOK_LOGIN_CONFIG_ID: optional Facebook Login for Business configuration ID, if used.
Existing private media delivery configuration remains unchanged (including Render's origin or INSTAGRAM_MEDIA_BASE_URL). Messenger shares the existing short-lived media capability endpoint; no Cloudinary credential is exposed.

## Connection flow
POST /api/channels/facebook/connect with {returnTo:"settings", pageId?: "numeric Page ID"} starts session-bound OAuth. A single authorized Page can be inferred; if several Pages are accessible, provide its exact numeric ID. Only a page returned by the authorized provider listing can be reserved. GET callback consumes state exactly once. Status, validation, disconnect follow other integrations. Disconnect does not release identity/history; reconnect the same Page.

## Acceptance
Test Business and Pro access; Starter gated. Verify actual Page ID and name; text in/out; customer name, incoming JPEG/PNG and MP4, outgoing JPEG/PNG and MP4; duplicate delivery/echo; disconnect/reconnect/revalidate; 24h standard messaging window; another seller cannot retrieve or send; all three previous channels remain working. Only text/images/video supported in V1. Documents and voice deferred. Photo/video captions are sent separately. Live Meta permissions, webhook reachability and media are not verified by mocked CI.
