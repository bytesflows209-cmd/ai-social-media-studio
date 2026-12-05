# AI Social Media Studio

Cloudflare Worker foundation for a cloud-hosted social media automation system.

## Current status

This is only the deployment foundation. It does not yet generate videos, call AI providers, publish to social platforms, or collect analytics.

## Deploy

Cloudflare Workers Builds:
- Build command: leave blank
- Deploy command: `npx wrangler deploy`
- Root directory: `/`

After deployment, open `/health` on the Worker URL. It should return JSON with `"ok": true`.

## Secrets

Never commit API keys, access tokens, or OAuth client secrets. Add them later through Cloudflare Worker Settings → Variables and Secrets.
