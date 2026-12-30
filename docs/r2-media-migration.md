# R2 rollout (no schema migration)

## Production invariants

- The existing API/media routes, tenant access checks, OAuth and webhooks remain intact.
- Standard public bucket: `hypnate-public-media`, custom domain `media.hypnate.in`.
- Standard private bucket: `hypnate-private-media`, no custom domain or r2.dev access.
- Scope the R2 S3-compatible object token to these two buckets; keep credentials in root-owned production environment configuration, never in Git, frontend variables or logs.
- Existing Cloudinary configuration remains required while migration is in progress.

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

Modes:
- `cloudinary`: old behavior, no R2 calls.
- `r2-mirror`: validated public product uploads use R2, private attachment writes use both providers. Private reads prefer R2 and fall back only on explicit missing keys. Keep this mode during evaluation and backfill.
- `r2`: both new media flows use R2. Private reads no longer fall back; **do not enable** until all private records have been copied and verified and all remaining Cloudinary references have been handled. The old image will not read new R2-only private keys; rollback must use the R2-capable image in mirror mode.

## Verification and cutover

1. Confirm complete repository-wide Cloudinary usage inventory, green CI, private bucket access disabled, and public custom domain active. Run the candidate in rehearsal first.
2. With candidate image in mirror mode and appropriate DB access, use `node dist/scripts/inventoryLegacyMedia.js` (read-only, counts only). Inspect all URL-bearing columns, including JSON and HTML, and classify public versus private. Treat unknown references as blockers.
3. Run `node dist/scripts/backfillR2PrivateMedia.js inventory`, then `copy`, then `verify`. Private keys are preserved, original and copy bytes compared, and database records untouched. Results contain counts only or failing numeric record IDs.
4. Existing public Cloudinary URLs are deliberately not rewritten in this initial change. Generate a reviewed mapping, copy exact public bytes with verified MIME, verify delivery through the new domain, and update references transactionally with a backup. Never publish private attachments or unknown chat assets.
5. Test new and old attachments on each messaging platform, product upload and listing, seller and admin sign-in, reviewer login, refresh/range/video/document behavior, and cross-tenant denial. Confirm public domain requires no Cloudinary redirect and private bucket has no public access.
6. Before changing to R2-only, repeat private verification after mirror deployment and confirm there are no unhandled Cloudinary references or traffic dependencies. R2-only is a separate controlled configuration change, and Cloudinary removal is a separate final step. Do not delete Cloudinary objects or revoke credentials until verification and rollback readiness are established.

Public migration is not implemented by this initial PR. No production config change is performed by merging this branch.
