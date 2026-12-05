# AI Social Media Studio

A Cloudflare Worker application for creating Roblox story scripts, scene images, narration, and 9:16 captioned videos. The hosted dashboard lives in `public/`; generation requests run through authenticated Worker APIs and Workers AI. Browser rendering keeps the video encoding workload on the creator's device.

## Current capabilities

- Generate original scene-by-scene stories, hooks, captions, hashtags, titles, and descriptions with configurable audience, duration, and language.
- Generate a scene image for every script scene with Workers AI.
- Generate MP3 narration per scene with Cloudflare Workers AI Deepgram Aura.
- Render a vertical 720 × 1280 video in the browser with narration and scene captions; download as WebM.
- Show generation progress and API/model errors.
- Keep the API token in the browser tab and require `Authorization: Bearer <APP_API_TOKEN>` for generation endpoints.

The current renderer exports WebM in browsers that support `MediaRecorder` and WebM encoding. It does not yet create MP4, add music, store a media library, schedule production, or publish to social platforms. No platform upload is simulated. Those features require additional implementation and, for publishing, approved platform apps, OAuth credentials, and granted account permissions.

## Local development

```sh
npm install
cp .dev.vars.example .dev.vars
# Edit .dev.vars and set a strong random APP_API_TOKEN
npm run dev
```

Open `http://localhost:8787`. The configured token is entered in the dashboard and is not saved to local storage.

## API

All generation routes require a configured `APP_API_TOKEN` and a bearer token.

- `GET /health` — safe service and binding status.
- `POST /api/story` — `{ "idea": "...", "audience": "...", "duration_seconds": 45, "language": "English" }`.
- `POST /api/scene-image` — `{ "prompt": "..." }`; responds with JPEG bytes.
- `POST /api/speech` — `{ "text": "...", "speaker": "athena" }`; responds with MPEG audio bytes.

JSON API errors use `{ "ok": false, "error": "..." }`. Requests have a 12 KB JSON body limit. Provider details are not returned to clients.

## Tests and build

```sh
npm test
npm run deploy -- --dry-run
```

Tests mock the Workers AI binding and do not require account credentials or incur model usage. A deploy dry run validates Worker bundling and assets without deploying.

## Cloudflare setup

1. Install dependencies, then authenticate Wrangler: `npx wrangler login`.
2. Configure Workers AI access for the account and set the production token: `npx wrangler secret put APP_API_TOKEN`.
3. Deploy: `npm run deploy`.
4. Verify `/health`, visit the Worker URL, and enter the same token in the dashboard.

Wrangler serves `public/` through its assets binding. Workers AI is bound as `AI`. The account must have access to the configured text, image, and speech models; model usage may be subject to current account limits and charges.

## Platform integrations and credentials

YouTube, Instagram, and Facebook publishing require platform developer applications, app review where applicable, user authorization, and permissions accepted by each platform. No API can publish until those account-specific approvals and credentials exist. Do not paste OAuth secrets into source code. The repository does not yet implement OAuth, encrypted token storage, upload queues, scheduled publishing, or analytics. These remain implementation work; see the dashboard notice before treating this as a publishing system.

Never commit API keys, OAuth credentials, `.dev.vars`, or access tokens.
