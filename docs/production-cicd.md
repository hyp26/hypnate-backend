# Backend CI and image publication

The legacy workflow name (`Telegram integration checks`) and job ID
(`telegram`) are retained to avoid disrupting existing required checks.
It validates every pull request and main push, and retains the previous
feature-branch push triggers. Manual workflow runs validate only.

## What a successful run means

1. The Docker candidate builds from the lockfile on Node 22 (Linux amd64).
2. Prisma applies all repository migrations to an isolated PostgreSQL 17
   container and confirms migration status.
3. The candidate starts using its default application-only command and a
   restricted database role. The health endpoint and a real Prisma read pass.
4. The same image runs the 15 pre-existing integration regression files
   sequentially through `npm test`.
5. Only a successful push to main can publish the tested image to
   `ghcr.io/hyp26/hypnate-backend:sha-<full-commit-sha>`. The publish job loads
   the image from the same workflow run, verifies the archive checksum and
   revision label, and records the registry digest in the job summary.

The tests use placeholder provider credentials and a private Docker network
with no published ports or external network access. They do not exercise live
third-party providers. `.github/ci/test.env` is a disposable test fixture, not
a production configuration. `npm test` requires an explicitly configured test
environment and refuses other database names/roles/hosts; never run destructive
fixture tests or migrations through a tunnel to a real database.

## Production boundary

The workflow never SSHs into Lightsail, changes Render, runs a production
migration, reads production credentials or replaces an application container.
It uses the default scoped GitHub Actions token only in the publication job.
Keep the GHCR package private unless deliberately approved otherwise; repository
and package visibility are separate settings. Configure only read access for the
Lightsail pull credential. Do not add deployment secrets to this workflow.

The next deployment phase must use the registry **digest**, not the mutable
commit tag. Retain the previous running image and validate the current database
migration status, backup/restore readiness, restricted-role connectivity and
runtime configuration. Apply any reviewed and backward-compatible migrations
separately with the dedicated migrator role before starting the application.
If a migration is not backward-compatible, do not assume container rollback
will work. Never revert the database or switch traffic to a stale source
database as part of automatic application rollback.

The new image runs as the built-in non-root `node` user. Before deployment,
verify that the current uploads bind mount is writable by this UID/GID and that
mounted CA certificates are readable. The existing production container and its
config remain unchanged until deployment is explicitly approved.

## Review and enablement

- Require the validation check on main before merging other pull requests.
- Verify this workflow's first successful PR run before merging.
- Confirm the first main run and published digest; then verify package visibility
  and configure a pull-only credential if needed.
- Separately implement and rehearse the controlled deployment/rollback procedure.
- The current image contains Prisma CLI, dev dependencies and compiled tests so
  the same candidate can be migrated and validated. Runtime-only dependency
  minimization, vulnerability scanning, signing/attestation, complete test-suite
  discovery and automated deployment are follow-up work.
