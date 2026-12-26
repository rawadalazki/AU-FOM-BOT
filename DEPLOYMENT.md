# FOMbot Cloud Deployment Guide

This guide covers how to deploy FOMbot as a cloud-native, stateless application.

## Section 1: Environment Variables Reference

| Variable | Description | Required | Example |
|---|---|---|---|
| `PORT` | The port the HTTP server listens on | No (default: 3000) | `3000` |
| `DATABASE_URL` | PostgreSQL connection string | Yes | `postgresql://user:pass@host:5432/db` |
| `S3_ENDPOINT` | The S3 API endpoint URL | For backups | `https://<ID>.r2.cloudflarestorage.com` |
| `S3_REGION` | S3 Region | No (default: auto) | `auto` |
| `S3_BUCKET` | S3 Bucket Name | For backups | `fombot-uploads` |
| `S3_ACCESS_KEY` | S3 Access Key ID | For backups | `...` |
| `S3_SECRET_KEY` | S3 Secret Access Key | For backups | `...` |
| `S3_PUBLIC_URL` | Public URL for the bucket (if public access is enabled) | No | `https://pub-<id>.r2.dev` |
| `WEBHOOK_URL` | The public HTTPS URL where your app is hosted | Yes | `https://fombot.onrender.com` |
| `WEBHOOK_SECRET` | Secret token to verify Telegram webhooks | Yes | `your-random-secret-string` |

## Section 2: Local Development with Docker Compose

1. Install Docker and Docker Compose.
2. Run `docker-compose up --build`
3. The app will be available at `http://localhost:3000`.
4. MinIO console (S3) is at `http://localhost:9001` (login: `minioadmin` / `minioadmin`).
5. To test webhooks locally, use ngrok: `ngrok http 3000` and set `WEBHOOK_URL` to your ngrok URL.

## Section 3: Deploy to Render

See [the Arabic deployment guide](DEPLOY-AR.md) for existing services and Cloudflare DNS. Keep the existing Render service and Neon database when upgrading. The included render.yaml is a new-service template. Its default plan is free and automated backups are disabled. Existing services should retain their current plan and backup settings.

For a new deployment, connect the GitHub repository as a Blueprint, select a region near Neon and supply DATABASE_URL, WEBHOOK_URL (public HTTPS origin), WEBHOOK_SECRET and the initial owner credentials. The server uses Render's PORT and checks readiness at /ready. Automatic deployments wait for CI. Do not mix old and new queue consumers on the first rollout.

## Section 4: Deploy to Railway

1. Install Railway CLI: `npm i -g @railway/cli`
2. Run `railway init` and `railway up`.
3. In the Railway dashboard, add a PostgreSQL plugin.
4. Set the environment variables in the Railway dashboard. Railway automatically provides `DATABASE_URL`.
5. Set `WEBHOOK_URL` to the public domain Railway assigns.

## Section 5: Deploy to Fly.io

1. Install `flyctl`.
2. Run `fly launch` (it will detect the Dockerfile).
3. Run `fly postgres create` and attach it to your app.
4. Set secrets using `fly secrets set S3_ACCESS_KEY=... S3_SECRET_KEY=... WEBHOOK_SECRET=...`
5. Run `fly deploy`.

## Section 6: Deploy to any VPS with Docker

1. Install Docker and Docker Compose on your server.
2. Clone your repository.
3. Copy `.env.example` to `.env` and fill in your production values.
4. Run `docker-compose up -d`.
5. Set up a reverse proxy (like Nginx, Caddy, or Traefik) to handle HTTPS and forward traffic to port 3000. Let's Encrypt can provide free SSL certificates.

## Section 7: Cloudflare R2 Setup

Cloudflare R2 is the recommended S3-compatible storage due to its generous free tier.

1. Go to Cloudflare Dashboard → R2.
2. Create a bucket named `fombot-uploads`.
3. In R2 Settings, click "Manage R2 API Tokens" and create a new token with **Object Read & Write** permissions.
4. Copy the Account ID (from the dashboard URL or R2 overview), Access Key ID, and Secret Access Key.
5. Set `S3_ENDPOINT` to `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`.

## Section 8: Post-Deployment Verification

1. **Health Check** — Open `https://your-app-url/health` and verify that the status is ok. Use `/ready` to check the database.
2. **Webhook Check**: Use Telegram getWebhookInfo from a trusted API client to verify that the webhook URL is correctly set to your application.
3. **App Functionality**: Open the Admin Panel, create a faculty, and verify that the bot responds to messages. Upload a file and verify it can be downloaded.

## Storage and deployment checks

HTTP attachments use temporary disk space and Telegram. Configure S3 for backup archives. Supply the backup encryption key separately. Deployment checks and restore compatibility are documented in README.md. For fresh deployments set INITIAL_ADMIN_USERNAME and INITIAL_ADMIN_PASSWORD.

## Telegram inbox on Render, Neon and Cloudflare

- Start with one Render instance and `TELEGRAM_CONCURRENCY=12` (default, allowed range 1–32). It is a per-process limit. A value of 1 serializes delivery within a single process. More replicas share ownership through PostgreSQL. They also add their own database pools.
- Point every instance at the same Neon database and schema. Keep the database and application regions close. The queue uses atomic SQL claims without session locks. For standard Neon pooler URLs the app derives a direct endpoint for the backup scheduler and its session advisory lock. See [Neon connection pooling](https://neon.com/docs/connect/connection-pooling).
- On the first rollout drain old workers before mixing versions. Older workers do not understand ownership tokens. Startup adds a nullable UUID column and concurrent indexes. The database role must be able to alter the inbox and create indexes. Confirm readiness before resuming webhooks.
- Keep the public HTTPS webhook URL on Cloudflare. Forward POST bodies and the Telegram secret header unchanged. Avoid caching or interstitial challenges on the webhook path. No new Cloudflare worker or additional Render background service is required.
- For each faculty, pending events with a common sender or chat are ordered by update ID. This includes button callbacks. A previously unseen lower ID arriving after processing has begun cannot be inserted retroactively. A 10 ms collection window groups nearby requests.
- Completed IDs remain for seven days with daily pruning. A five-minute claim is renewed every minute. A crash between an external send and the completion write can still result in a repeated send. Failed updates back off. A terminal failure blocks later messages sharing the sender or chat until reviewed. Inspect the following query before requeuing anything.

```sql
SELECT faculty_id, update_id, attempts, available_at
FROM telegram_inbox
WHERE payload IS NOT NULL AND attempts >= 10 AND lease_id IS NULL;
```

Monitor time to reply as well as HTTP response time. Telegram can request a retry delay through [retry_after](https://core.telegram.org/bots/api#responseparameters). The benchmark simulates successful sends and does not model flood control.
