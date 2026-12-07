# Excalidraw Google Drive Auth Worker

Tiny stateless Cloudflare Worker that exchanges Google OAuth authorization codes
for access + refresh tokens and refreshes expired access tokens on demand.

## Deploy

```bash
cd gdrive-auth-worker
npx wrangler login
npx wrangler deploy
```

## Secrets

Set these three secrets once after deploying:

```bash
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
# Generate a random 32-byte secret, e.g. `openssl rand -hex 32`
npx wrangler secret put TOKEN_ENCRYPTION_KEY
```

Then add the deployed Worker URL (e.g. `https://excalidraw-gdrive-auth.<account>.workers.dev`)
as the `GDRIVE_AUTH_URL` repository variable in GitHub Settings → Secrets and variables → Actions → Variables.
