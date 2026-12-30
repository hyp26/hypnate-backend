# R2 rollout — fresh media start (no schema migration)

The operator confirmed that existing Cloudinary assets are test media and must
not be transferred to R2. Retain all business records, conversation text,
products, orders, accounts and reviewer access. Do not delete Cloudinary objects
or change historical DB references automatically.

## Production invariants

- Existing API routes, tenant access checks, OAuth and webhooks remain intact.
- Standard public bucket: `hypnate-public-media`, custom domain `media.hypnate.in`.
- Standard private bucket: `hypnate-private-media`, no custom domain or r2.dev.
- Scope the R2 object token to these buckets; credentials stay in root-owned
  production environment configuration, never in Git, frontend or logs.

## Configuration

```dotenv
MEDIA_STORAGE_MODE=cloudinary
R2_ACCOUNT_ID=<account-id>
R2_ACCESS_KEY_ID=<access-key-id>
R2_SECRET_ACCESS_KEY=<secret-access-key>
R2_PUBLIC_BUCKET=hypnate-public-media
R2_PRIVATE_BUCKET=hypnate-private-media
R2_PUBLIC_BASE_URL=https://media.hypnate.in
```

- `cloudinary`: default, legacy behavior. Requires Cloudinary credentials.
- `r2-mirror`: new catalog images use R2; new private writes use both providers
  during the short verification window. Private reads prefer R2 and fall back
  only when the object is explicitly absent. Requires both configurations.
  No historical assets are copied.
- `r2`: new public and private writes use R2. Private reads never call Cloudinary
  and Cloudinary credentials are optional. Existing Cloudinary-only objects are
  not readable. Never roll back to the old image after R2-only writes without
  accepting that the old image cannot read those new private attachments.

## Verification and cutover

1. Confirm CI, public domain, private access settings and AWS-to-R2 integration.
2. Read-only inventory: `node dist/scripts/inventoryLegacyMedia.js`. Inspect
   all URL-bearing columns (including JSON/HTML) and legacy attachment states.
3. Take a production database backup and record the exact legacy references and
   attachment state before changing anything. Keep the original backend image,
   Cloudinary account and credentials available until verification is complete.
4. Use mirror mode for the brief rollback-compatible acceptance window, or
   use R2-only with the stated old-image rollback limitation. No old files are
   copied in either mode.
5. Test new media in all four messaging channels, product uploads, tenant
   isolation, existing reviewer login/access and live health. Add fresh test
   media as needed for the reviewer.
6. Clear only reviewed obsolete media references using guarded updates, never
   delete business records. Preserve valid R2 media and other non-Cloudinary
   assets. For expired private attachments, preserve message and attachment
   metadata where appropriate and mark unavailable; never retry/download
   discarded Cloudinary-only bytes as part of cleanup. Inspect non-nullable and
   embedded references separately. Verify there are no unexpected references.
7. Set `MEDIA_STORAGE_MODE=r2`; use the R2-capable image for subsequent
   configuration rollback. Retest new and existing R2 media and reviewer
   access before revoking Cloudinary credentials or deleting legacy storage.

Merging this branch performs no production configuration changes, DB updates, or
media transfer. Cleanup requires a separately reviewed inventory and backup.
