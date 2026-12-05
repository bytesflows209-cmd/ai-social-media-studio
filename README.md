# AI Social Media Studio

A Cloudflare Worker app for creating Roblox story videos and managing social posts. The creator dashboard uses browser-side FFmpeg and a local IndexedDB library; account credentials, scheduled publishing jobs, and cloud MP4s use Cloudflare D1 and R2.

## Implemented

- Generate scene scripts, hooks, titles, captions, hashtags, artwork, and narration with Workers AI.
- Render 720 × 1280 vertical videos with scene timing, cuts or crossfades, styled/positioned burned-in captions, optional user-supplied licensed music, and a JPEG thumbnail.
- Convert WebM renders to H.264/AAC MP4 in the browser using FFmpeg WebAssembly. Keep a WebM fallback. The core is fetched on first conversion (about 31 MB); encoding can be slow or memory intensive on older devices.
- Save generated story, artwork, narration, thumbnail, MP4, WebM, settings, job state and errors to IndexedDB on the current browser profile. Open, download and delete projects there; failed productions can be retried.
- Save MP4s to a private R2 bucket, connect YouTube with Google OAuth and Instagram/Facebook Pages with Meta OAuth, and store OAuth tokens encrypted with AES-GCM in D1.
- Queue immediate or scheduled YouTube Shorts, Instagram Reels, and Facebook Reels publishing. A five-minute Cron trigger processes jobs, tracks provider confirmation, reports upload progress where the provider exposes resumable progress, retries failures with backoff, and supports manual retry.
- Fetch available video views and engagement metrics from provider APIs, retain snapshots in D1, compare available views/engagement, and generate recommendations with Workers AI.

OAuth, publishing, analytics, cloud storage and scheduling have API/UI implementation, but have **not been exercised against live Google or Meta accounts**. The Worker will return setup/permission errors until Cloudflare resources, credentials, app review and user grants are configured. No upload is marked published until a provider returns a confirmed media ID.

The dashboard's generated content library is browser-local and is not synced. The Cloud media library holds uploaded MP4s only. Publishing automation schedules already-produced videos; automatic recurring story generation is not implemented. Meta/YouTube may omit some metrics or reject API access depending on app review, account type, permissions, or the platform's current metric availability.

## Local development

```sh
npm install
cp .dev.vars.example .dev.vars
# Fill in the local values described below
npm run dev
```

Enter the same `APP_API_TOKEN` in the dashboard. The app currently uses one shared studio token, so it is intended for a single operator rather than multiple isolated users.

### Cloudflare resources and secrets

Create the D1 database and R2 bucket in your Cloudflare account:

```sh
npx wrangler login
npx wrangler d1 create ai-social-media-studio
npx wrangler r2 bucket create ai-social-media-studio-media
```

Copy the D1 UUID returned by Wrangler into `wrangler.jsonc` at `d1_databases[0].database_id` (the committed all-zero UUID is only a local placeholder). Apply migrations locally with `npx wrangler d1 migrations apply ai-social-media-studio --local`, or remotely after replacing the UUID with `--remote`.

For Instagram Reel ingestion, configure a public HTTPS R2 custom domain or `r2.dev` URL and set `MEDIA_PUBLIC_URL` to its base URL. Instagram fetches the selected video from that URL; the media is public to anyone who has the object URL while stored in the public bucket.

Create developer apps, then configure local `.dev.vars` or production Worker secrets:

```dotenv
APP_API_TOKEN=choose-a-long-random-token
TOKEN_ENCRYPTION_KEY=64-hex-characters-generated-randomly
YOUTUBE_CLIENT_ID=your-google-oauth-client-id
YOUTUBE_CLIENT_SECRET=your-google-oauth-client-secret
META_APP_ID=your-meta-app-id
META_APP_SECRET=your-meta-app-secret
MEDIA_PUBLIC_URL=https://your-public-media-domain
```

Generate an encryption key with `openssl rand -hex 32`. Never commit `.dev.vars` or real credentials. For production, set secrets with `npx wrangler secret put APP_API_TOKEN`, `TOKEN_ENCRYPTION_KEY`, `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `META_APP_ID`, and `META_APP_SECRET`; configure `MEDIA_PUBLIC_URL` as a Worker variable.

Register the exact OAuth callback URLs for your deployed Worker in both developer consoles:

- `https://YOUR-WORKER/api/social/callback?provider=youtube`
- `https://YOUR-WORKER/api/social/callback?provider=meta`

Enable the YouTube Data API and configure the Google OAuth consent screen/client. The Meta app needs Facebook Login, Instagram API/Graph API, and permissions for managed Pages, publishing, and insights. Meta Advanced Access/App Review and Google OAuth verification may be required before real users can connect or publish. Users must grant the requested access, and Instagram publishing requires an eligible professional account linked to a managed Page for this integration.

## Run and deploy

```sh
npm test
npm run build
npm run deploy -- --dry-run
npm run deploy
```

The build bundles the dashboard and FFmpeg worker with Vite; Wrangler serves `dist/`. The D1 migration files are in `migrations/`. Do not deploy with the D1 placeholder UUID or before creating the R2 bucket and setting required secrets/variables.

## API overview

All `/api/story`, `/api/scene-image`, `/api/speech`, and `/api/social/*` routes except the one-time OAuth callback require `Authorization: Bearer <APP_API_TOKEN>`.

- `GET /health`
- `POST /api/story`, `POST /api/scene-image`, `POST /api/speech`
- `POST /api/social/connect`, `GET /api/social/callback`
- `GET/DELETE /api/social/accounts`, `GET/POST/DELETE /api/social/media`
- `GET/POST /api/social/jobs`, `POST /api/social/jobs/:id/retry`
- `GET /api/social/analytics`, `POST /api/social/analytics/sync`, `POST /api/social/analytics/recommendations`

The scheduled handler runs every five minutes. Provider API limits, permissions, content policy, and processing delays still apply. Check job status and errors in the dashboard after connecting a real account.
