# Production deployment checklist

Status reviewed on 2026-12-05 against `main` at `3d2a97a20d2deb4500708b13ffc69878dd86e506`. No production resources or secrets were changed and no deployment was attempted.

## Current gate

- [ ] Authenticate Wrangler with the intended Cloudflare account (`npx wrangler login`, then `npx wrangler whoami`). The current environment is unauthenticated, so account resources, remote migrations, configured secrets, and production routes could not be inspected.
- [ ] Replace the all-zero `d1_databases[0].database_id` in `wrangler.jsonc` with the UUID of the intended production D1 database. It is a placeholder and must not be deployed.
- [ ] Confirm the production hostname and choose the canonical public URL. OAuth callback URLs derive their origin from the incoming request, so use that same hostname consistently for the dashboard and OAuth registrations.
- [ ] Confirm that the chosen R2 public hostname is configured for video ingestion. Instagram must fetch the video over HTTPS; making an R2 bucket public exposes uploaded objects to anyone with their URLs.
- [ ] Review the production secrets by name in Cloudflare. Preserve the existing `APP_API_TOKEN` and `TOKEN_ENCRYPTION_KEY`; do not replace them. Replacing the encryption key would make already stored OAuth tokens unreadable.

## Safe resource discovery and provisioning

After authenticating to the intended account, inventory first:

```sh
npx wrangler whoami
npx wrangler d1 list
npx wrangler r2 bucket list
```

Create a resource only if the inventory confirms it is absent. These names match `wrangler.jsonc`:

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

- `npm test`: 22 tests passed, including the added social route and scheduled-handler coverage.
- `npm run build`: passed.
- `npm run deploy -- --dry-run`: passed as a local bundle/config dry run. Wrangler reported the configured bindings, including the placeholder D1 ID. This does not validate remote resources, secrets, OAuth, or live publishing.
- Local D1 migrations: Wrangler reported no migrations to apply.
- `npm audit`: zero reported vulnerabilities.
- `npx wrangler whoami`: not authenticated. `npx wrangler secret list` could not inspect production state.

## Final deployment sequence

Only after the account gate and production configuration above are complete:

1. Re-run tests, build, and `npm run deploy -- --dry-run`; inspect the output for the real D1 UUID and expected bindings.
2. Confirm the exact account with `npx wrangler whoami`, the D1 and R2 resources by inventory, and remote migrations with `wrangler d1 migrations list`.
3. Apply reviewed remote migrations and verify they are all applied.
4. Confirm the required secret names and `MEDIA_PUBLIC_URL` without changing existing token values.
5. Deploy with `npm run deploy` only after the configuration review and authorization are complete.
6. Smoke-check `/health`, dashboard assets, authenticated content APIs, account connection start, media upload/download, job queue, and analytics. Complete real OAuth, publishing, and analytics checks only with authorized Google/Meta accounts and platform permissions.

The current deployment is blocked before step 1 by the missing Cloudflare authentication and placeholder D1 ID. No production deployment was performed.
