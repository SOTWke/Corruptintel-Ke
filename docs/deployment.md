# Deployment foundation

## Render API

Render deploys one free Docker web service from `infrastructure/docker/api.Dockerfile`.
Set `DATABASE_URL`, `AI_DATABASE_URL`, `SESSION_SECRET`, `JWT_SECRET`,
`INTERNAL_JOBS_SECRET`, `ANTHROPIC_API_KEY`, and `CORS_ORIGIN` in the Render
dashboard. Render supplies `PORT`; `/health/live` checks only that the process
is running, while `/health/ready` also checks Postgres and is used as the
deployment health check.

The API and worker use small Postgres pools and finite connection, statement,
and idle-transaction timeouts. Set `DATABASE_SSL_CA` and/or
`AI_DATABASE_SSL_CA` to the PEM CA certificate when your database provider
supplies one. Supabase TLS without a configured CA currently uses
`rejectUnauthorized: false` as a compatibility stopgap; supply the certificate
to enable certificate verification. Do not disable TLS for production.

Supabase free-plan direct database hosts can be IPv6-only. If Render cannot
connect to the direct `db.<project-ref>.supabase.co` host, use the Supabase
**session pooler** connection string in `DATABASE_URL` and `AI_DATABASE_URL`.
Keep each database role's username and password from the Supabase-generated
connection string (pooler usernames include the project reference). Verify
`/health/ready` from Render after configuring the URL; local validation cannot
prove that a Render region can reach the selected Supabase endpoint.

## Scheduled jobs

The optional always-on BullMQ worker remains available for deployments with
Redis. The free Render deployment instead uses `.github/workflows/scheduled-jobs.yml`
to invoke the API's authenticated internal routes. Configure repository
secrets:

| Secret | Value |
| --- | --- |
| `CORRUPTINTEL_API_URL` | Render API origin, without a trailing slash |
| `CORRUPTINTEL_INTERNAL_SECRET` | The same high-entropy value as Render's `INTERNAL_JOBS_SECRET` |

Ingestion runs each hour and extraction every 15 minutes. Each route uses a
Postgres advisory lock; overlapping calls return `409`. Feed failures are
isolated and recorded in `source_monitor_runs`. The HTTP ingestion pass caps
new article fetches at two per feed and uses a 45-second work deadline. URLs
already present for a source are skipped before downloading article bodies.

## Local migration and smoke check

```bash
npm ci
npm run migrate
npm run seed:admin
npm run dev:api
curl -i http://localhost:4000/health/live
curl -i http://localhost:4000/health/ready
```

The API image starts with `npm run start` (tsx, without watch mode) as the
non-root `node` user. The Docker build uses the committed npm lockfile and
production workspace dependencies only.
