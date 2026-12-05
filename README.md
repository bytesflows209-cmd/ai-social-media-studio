# AI Social Media Studio

Cloudflare Worker foundation for a cloud-hosted social media automation system.

This app generates short Roblox-style story scripts and scene images with Cloudflare Workers AI. It serves a small browser interface at `/` and authenticated JSON APIs.

## Local development

```sh
npm install
npm run dev
```

The UI opens at `http://localhost:8787`. Configure a local secret in `.dev.vars` (never commit it):

```dotenv
APP_API_TOKEN=replace-with-a-long-random-local-token
```

Enter the same token in the UI. API requests use `Authorization: Bearer <token>`.

## API

- `GET /health` — service and configuration status.
- `POST /api/story` — JSON `{ "idea": "...", "audience": "...", "duration_seconds": 45 }`.
- `POST /api/scene-image` — JSON `{ "prompt": "..." }`; returns a JPEG image.

Both generation endpoints require the bearer token. Errors are returned as JSON `{ "ok": false, "error": "..." }` with an appropriate HTTP status.

## Tests

```sh
npm test
```

Tests use mocked Workers AI and do not require credentials or incur provider charges.

## Cloudflare deployment

1. Install dependencies and authenticate Wrangler with `npx wrangler login` (or provide a Cloudflare API token with Worker deployment permissions in your CI environment).
2. Set the production API token as a Worker secret: `npx wrangler secret put APP_API_TOKEN`.
3. Deploy with `npm run deploy`.
4. Verify `/health`, then open `/` and enter the configured API token.

Workers AI is bound in `wrangler.jsonc`; the account must have Workers AI available. Cloudflare authorization is account-specific and cannot be completed from this workspace. Run `wrangler login` yourself and approve its browser prompt, or configure credentials in your deployment environment. No deployment has been performed here.

Never commit API keys, access tokens, `.dev.vars`, or OAuth client secrets.
