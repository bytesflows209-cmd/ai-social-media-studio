# Production deployment checklist

The video studio is local-first. D1/R2 and the social publishing stack are optional; they are not prerequisites for local generation, rendering, MP4 export, thumbnails, or the IndexedDB project library. This checklist applies only when enabling cloud features or deploying the Worker.

Account findings reviewed on 2026-12-05 against the authenticated account: no D1 databases were listed; R2 was not enabled; `APP_API_TOKEN` was present in the Worker's secret list. No production resources or secrets were changed and this review did not deploy.

Google Drive is a possible future backup integration only. It is not implemented and no Drive credentials or setup are required.

## Current gate

- [x] Wrangler is authenticated to the Cloudflare account selected by the user. `npx wrangler whoami` succeeded.
- [ ] Create a production D1 database: authenticated inventory returned no D1 databases. The remote migration check therefore failed against the configured all-zero placeholder ID.
- [ ] Enable R2 in the Cloudflare dashboard. Authenticated R2 inventory returned error 10042: R2 must first be enabled for this account. No bucket exists to inspect yet.
- [ ] Replace the all-zero `d1_databases[0].database_id` in `wrangler.jsonc` with the UUID of the intended production D1 database. It is a placeholder and must not be deployed.
- [ ] Confirm the production hostname and choose the canonical public URL. OAuth callback URLs derive their origin from the incoming request, so use that same hostname consistently for the dashboard and OAuth registrations.
- [ ] Confirm that the chosen R2 public hostname is configured for video ingestion. Instagram must fetch the video over HTTPS; making an R2 bucket public exposes uploaded objects to anyone with their URLs.
- [x] Inspected production secret names. `APP_API_TOKEN` is present. `TOKEN_ENCRYPTION_KEY` and the Google/Meta OAuth credential names were not listed as secrets; verify deployed plaintext variables separately and store sensitive OAuth values as secrets. Do not overwrite or regenerate `APP_API_TOKEN`. Replacing the encryption key would make already stored OAuth tokens unreadable.
- [ ] Inspect the deployed Worker configuration and verify its URL and variables after D1/R2 are provisioned. Wrangler reports existing production deployments, but this review did not alter them and has not established the canonical public hostname.

Until these cloud prerequisites are complete, use the dashboard's platform-specific MP4 download buttons and upload the file manually through the official platform app or creator studio. These actions do not require OAuth, D1, or R2.

## Safe resource discovery and provisioning

After authenticating to the intended account, inventory first:

```sh
npx wrangler whoami
npx wrangler d1 list
npx wrangler r2 bucket list
```

The authenticated D1 inventory is empty. R2 inventory cannot run until R2 is enabled in the dashboard. After enabling R2 and re-running both inventories, create a resource only if the inventory confirms it is absent. These names match `wrangler.jsonc`:

```sh
npx wrangler d1 create ai-social-media-studio
npx wrangler r2 bucket create ai-social-media-studio-media
```

Copy the D1 UUID returned by Wrangler into `wrangler.jsonc`; do not use the all-zero placeholder. Confirm the R2 binding bucket name exactly matches the existing or newly created bucket. Do not delete, recreate, or empty existing resources during provisioning.

## Migrations

The repository contains `migrations/0001_social.sql` and `migrations/0002_account_disconnect.sql`. Local Wrangler reports no unapplied migrations in the local database. Remote state is unknown until authenticated. After the D1 UUID is confirmed, inspect and then apply the remote migrations:

```sh
npx wrangler d1 migrations list ai-social-media-studio --remote
npx wrangler d1 migrations apply ai-social-media-studio --remote
```

Review the migration names Wrangler proposes before confirming. Cloudflare's D1 command applies only unapplied migrations and captures a backup on apply; this does not substitute for reviewing the target database first ([D1 Wrangler commands](https://developers.cloudflare.com/workers/wrangler/commands/d1/)).

## Worker configuration and secrets

Worker bindings expected by the application:

| Name | Type | Configured now | Requirement |
| --- | --- | --- | --- |
| `AI` | Workers AI | Yes | Account must support Workers AI use |
| `DB` | D1 | Yes, but placeholder UUID | Valid production D1 UUID and migrations |
| `MEDIA` | R2 | Yes, bucket name configured | Matching bucket must exist |
| `ASSETS` | Static assets | Yes (`./dist`) | Build before deploy |
| `META_GRAPH_VERSION` | Plain variable | `v27.0` | Confirm supported platform API version before production |
| `MEDIA_PUBLIC_URL` | Plain variable | Missing from Wrangler config | Set to the exact public HTTPS base URL; Instagram ingestion depends on it |

The local studio should continue to function when `DB` and/or `MEDIA` are unavailable. Dashboard cloud actions are gated by `/health`; `/api/story`, `/api/scene-image`, and `/api/speech` do not depend on these storage bindings.

Required Worker secrets (values must never be put in this document or source control):

| Secret | Purpose |
| --- | --- |
| `APP_API_TOKEN` | Shared bearer authentication for dashboard API calls. Preserve its current value. |
| `TOKEN_ENCRYPTION_KEY` | 32-byte AES-GCM key encoded as exactly 64 hexadecimal characters. Preserve its current value if encrypted account rows exist. |
| `YOUTUBE_CLIENT_ID` / `YOUTUBE_CLIENT_SECRET` | Google OAuth client |
| `META_APP_ID` / `META_APP_SECRET` | Meta OAuth app |

Inspect configured names without exposing secret values:

```sh
npx wrangler secret list
```

If any OAuth secret is missing, add only that missing secret using `npx wrangler secret put <NAME>` and the account owner's supplied value. Never re-enter or overwrite `APP_API_TOKEN` or `TOKEN_ENCRYPTION_KEY` as part of routine deployment. Wrangler variables in config can replace dashboard-managed variables on deploy; define the final `MEDIA_PUBLIC_URL` in the production configuration before deploying, or deliberately preserve dashboard variables using Wrangler's documented configuration behavior ([Wrangler configuration](https://developers.cloudflare.com/workers/wrangler/configuration/), [Workers variables and secrets](https://developers.cloudflare.com/workers/configuration/environment-variables/)).

## OAuth and public URLs

The callback uses the origin serving the OAuth start request. Register exactly one URL per provider for the chosen production hostname:

```text
https://<production-host>/api/social/callback?provider=youtube
https://<production-host>/api/social/callback?provider=meta
```

Add these exact strings to the Google OAuth authorized redirect URI and Meta Valid OAuth Redirect URIs. The production hostname is not known in this checkout, so these are templates, not verified registered URLs. Ensure the dashboard is accessed on that hostname and test both connect flows only after account owners grant authorization.

## Verification completed locally

- `npm test`: 24 tests passed, including generation with neither D1 nor R2 and clear failure when cloud upload has no R2.
- `npm run build`: passed.
- `npm run deploy -- --dry-run`: passed as a local bundle/config dry run. Wrangler reported the configured bindings, including the placeholder D1 ID. This does not validate remote resources, secrets, OAuth, or live publishing.
- Dashboard local video production and the IndexedDB library do not use D1/R2. The platform-specific export buttons download MP4 files for manual upload; no cloud account is needed for that path.
- Local D1 migrations: Wrangler reported no migrations to apply.
- `npm audit`: zero reported vulnerabilities.
- `npx wrangler whoami`: authenticated successfully.
- `npx wrangler d1 list`: no D1 databases in the authenticated account.
- `npx wrangler r2 bucket list`: Cloudflare error 10042; R2 must be enabled in the dashboard.
- `npx wrangler secret list`: `APP_API_TOKEN` is present; `TOKEN_ENCRYPTION_KEY`, `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `META_APP_ID`, and `META_APP_SECRET` are not listed as secrets. This command does not inspect plaintext Worker variables.
- `npx wrangler d1 migrations list ai-social-media-studio --remote`: fails because the configured all-zero D1 ID does not exist.
- `npx wrangler deployments status`: an existing Worker deployment is active. This review did not change it; exact production hostname and deployed variables still need inspection.

## Final deployment sequence

Only after the account gate and production configuration above are complete:

1. Re-run tests, build, and `npm run deploy -- --dry-run`; inspect the output for the real D1 UUID and expected bindings.
2. Confirm the exact account with `npx wrangler whoami`, the D1 and R2 resources by inventory, and remote migrations with `wrangler d1 migrations list`.
3. Apply reviewed remote migrations and verify they are all applied.
4. Confirm the required secret names and `MEDIA_PUBLIC_URL` without changing existing token values.
5. Deploy with `npm run deploy` only after the configuration review and authorization are complete.
6. Smoke-check `/health`, dashboard assets, authenticated content APIs, account connection start, media upload/download, job queue, and analytics. Complete real OAuth, publishing, and analytics checks only with authorized Google/Meta accounts and platform permissions.

Production deployment is blocked by the missing D1 database, disabled R2, placeholder D1 ID, missing encryption and OAuth secrets, and unresolved production hostname/media URL. No production deployment was performed during this review.
