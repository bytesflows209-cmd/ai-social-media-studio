# AI Social Media Studio

A local-first studio for creating Roblox story videos. Script, image, and narration inference uses the authenticated Cloudflare Worker AI binding; scene composition, narration mixing, subtitles, WebM rendering, MP4 conversion, thumbnails, downloads, and the project library run in the browser. Projects are stored in IndexedDB on the current browser profile.

**D1 and R2 are optional.** Their absence does not block the studio, exports, or local library. OAuth account management, cloud MP4 backup, scheduled publishing, publishing history, and platform analytics are optional cloud features. The dashboard checks `/health`, disables unavailable cloud controls, and explains which binding needs setup.

## Create and export videos

1. Run the Worker and open the dashboard.
2. Enter the existing `APP_API_TOKEN` supplied by the Worker owner.
3. Generate the story, scene artwork, and narration. Rendering and FFmpeg WebAssembly MP4 conversion run on your device. FFmpeg's roughly 31 MB core downloads on first MP4 conversion; encoding can take several minutes and use substantial memory. A WebM fallback is retained if MP4 conversion fails.
4. The project, source assets, status, errors, thumbnail, WebM, and MP4 are saved to browser IndexedDB. Open, retry, download, and delete projects from the local library. Clearing browser site data removes these local projects.
5. Choose **Export for YouTube Shorts**, **Instagram Reels**, or **Facebook Reels** to download a platform-labeled MP4. Then review and upload it manually in the official platform app or creator studio. These export buttons never connect accounts or claim that a platform upload succeeded.

The output is a 720 × 1280 vertical video with configurable scene durations, cuts or crossfades, styled/positioned burned-in captions, optional user-supplied licensed background music, and a JPEG thumbnail. Check the destination platform's current upload requirements before publishing.

## Local development

```sh
npm install
cp .dev.vars.example .dev.vars
# Set APP_API_TOKEN to the existing Worker token. Do not replace the production token.
npm run dev
```

The Worker AI binding and API token are needed for story, image, and speech generation. Local browser rendering, IndexedDB, and downloaded files do not use D1 or R2. Wrangler can run local bindings without provisioning remote databases or buckets; this repository's all-zero D1 ID is a placeholder and must never be used for a production deployment.

The app uses one shared API token and is intended for a single operator. Never commit `.dev.vars` or real credentials.

## Optional cloud mode

Cloud account connections and publishing require D1. Cloud MP4 backup and actual scheduled publishing require D1 and R2. If either binding is missing, the dashboard keeps local production available and disables cloud actions that depend on it.

First authenticate and inventory the intended Cloudflare account. Create resources only when the inventory confirms they do not already exist:

```sh
npx wrangler login
npx wrangler whoami
npx wrangler d1 list
npx wrangler r2 bucket list
# Only if absent:
npx wrangler d1 create ai-social-media-studio
npx wrangler r2 bucket create ai-social-media-studio-media
```

R2 may need to be enabled in the Cloudflare dashboard before bucket commands work. This project does not require enabling paid services or creating remote resources for local video creation.

Copy the D1 UUID into `wrangler.jsonc` at `d1_databases[0].database_id`; replace the all-zero placeholder. Then inspect and apply remote migrations:

```sh
npx wrangler d1 migrations list ai-social-media-studio --remote
npx wrangler d1 migrations apply ai-social-media-studio --remote
```

For Instagram video ingestion, configure an HTTPS public R2 custom domain and set `MEDIA_PUBLIC_URL` to its base URL. A publicly accessible bucket exposes uploaded object URLs; keep this feature off unless that tradeoff is acceptable.

The optional integrations use these Worker secrets (values must stay out of source control):

| Secret | Purpose |
| --- | --- |
| `APP_API_TOKEN` | Existing shared dashboard/API authentication token. Preserve its current value. |
| `TOKEN_ENCRYPTION_KEY` | 32-byte AES-GCM key encoded as exactly 64 hexadecimal characters for OAuth tokens stored in D1. |
| `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET` | Google OAuth client for YouTube |
| `META_APP_ID`, `META_APP_SECRET` | Meta OAuth app for Facebook Pages and Instagram professional accounts |

Keep the same `TOKEN_ENCRYPTION_KEY` while encrypted account records exist. Add only missing OAuth values supplied by the account owner. `MEDIA_PUBLIC_URL` is a non-secret Worker variable.

OAuth callbacks are derived from the request origin. Register the exact production hostname with both providers:

```text
https://<production-host>/api/social/callback?provider=youtube
https://<production-host>/api/social/callback?provider=meta
```

Google OAuth consent setup, YouTube Data API enablement, Meta app review/Advanced Access, eligible managed Pages, linked Instagram professional accounts, and user grants may be required. Platform APIs can restrict publishing and analytics. The dashboard marks a post published only after provider confirmation.

## Publishing options

- **Available without cloud setup:** download a platform-labeled MP4 and upload it manually through YouTube Studio/YouTube, Instagram, or Facebook. Review the result and set caption, audience, and visibility on the platform.
- **Optional cloud publishing:** connect approved accounts, upload the MP4 to R2, and queue immediate or scheduled jobs through the Worker. A five-minute Cron trigger processes jobs, reports provider-confirmed status, and retries eligible failures.
- **Future idea only:** Google Drive could be evaluated later as an optional backup destination. Drive support is not implemented, has no configuration or credential requirement, and is not part of the current workflow.

## Verification and deployment

```sh
npm test
npm run build
npm run deploy -- --dry-run
```

The dry run checks the local bundle and Wrangler configuration, not remote resources, credentials, OAuth, or live platform publishing. Read [DEPLOYMENT_CHECKLIST.md](DEPLOYMENT_CHECKLIST.md) before any cloud setup or production deployment. Do not deploy with the placeholder D1 UUID.

## API overview

Content generation routes and social API routes (except the one-time OAuth callback) require `Authorization: Bearer <APP_API_TOKEN>`.

- `GET /health` reports AI, asset, D1, and R2 binding availability.
- `POST /api/story`, `POST /api/scene-image`, `POST /api/speech` generate production assets without D1/R2.
- `/api/social/*` provides optional OAuth, cloud media, queue, retry, and analytics APIs when their bindings and platform permissions are configured.
