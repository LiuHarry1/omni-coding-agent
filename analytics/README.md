# BrickWing Analytics

A standalone Python (FastAPI) backend that collects **usage, cost, and event
telemetry** from the coding agent. The agent POSTs lightweight, fire-and-forget
records; this service stores them and exposes aggregation endpoints for
dashboards and billing.

It is deliberately decoupled from the agent: no shared database, no code
dependency — just an HTTP contract. The agent can run with telemetry off and
nothing changes.

## Why a separate service

- **Isolation** — analytics load/outages never affect the agent.
- **Language fit** — Python for data work; reuse pandas/notebooks/BI later.
- **Multi-tenant aware** — Cloud uses `user_email` + `session_id` for per-user reporting.

## Architecture

```
 coding agent (Node)                analytics (FastAPI)
 ───────────────────                ───────────────────
 logStepCompletion ─┐   POST /v1/usage   ┌─ ingest ─▶ usage_records
 tool/session hooks ┼──────────────────▶ ┤
                    │   POST /v1/events   └─ ingest ─▶ events
                                              │
 dashboard / BI ◀──── GET /v1/stats/* ───────┘ (aggregations)
```

## Data model

| Table | One row per | Key columns |
|-------|-------------|-------------|
| `usage_records` | LLM call / step | `user_email`, `session_id`, `model`, `input/output/cached/reasoning/total_tokens`, `latency_ms`, `tool_calls`, `cost_usd` |
| `events` | anything else | `type`, `user_email`, `session_id`, `payload` (JSON) |

`cost_usd` is computed at ingest from `app/pricing.py` (USD per 1M tokens, model
prefix-matched) and stored, so later price edits don't rewrite history.
`event_id` is unique → safe retries (duplicates are skipped, not errored).

The token fields mirror the agent's `AttachedTokenUsage`
(`src/services/compact/tokens.ts`): `inputTokens`,
`outputTokens`, `totalTokens`, `cachedInputTokens`, `reasoningTokens`.

## Endpoints

### Ingest (write, guarded by `X-API-Key` = `ANALYTICS_INGEST_API_KEY`)

| Method | Path | Body |
|--------|------|------|
| POST | `/v1/usage` | a `UsageIn` object **or** `{ "records": [UsageIn, ...] }` |
| POST | `/v1/events` | an `EventIn` object **or** `{ "events": [EventIn, ...] }` |

### Quota (agent enforcement, same ingest API key)

Daily token cap per user (**UTC calendar day**). The agent checks once per new
`POST /chat`, commits total tokens when the request finishes.

| Method | Path | Notes |
|--------|------|-------|
| GET | `/v1/quota/status?user_email=` | `{ used, limit, remaining, exceeded, reset_at }` |
| POST | `/v1/quota/commit` | `{ user_email, tokens, event_id }` — idempotent |

Set `ANALYTICS_DEFAULT_DAILY_TOKEN_LIMIT` (0 = unlimited). Agent env:
`QUOTA_ENABLED=true`, `ANALYTICS_URL`, `ANALYTICS_INGEST_API_KEY`. `role=super`
bypasses quota.

### Reporting (read, guarded by `ANALYTICS_QUERY_API_KEY`)

| Method | Path | Notes |
|--------|------|-------|
| GET | `/v1/stats/summary` | totals: calls, sessions, users, **questions**, tokens, cost |
| GET | `/v1/stats/usage?group_by=day\|model\|user\|provider` | grouped time series / breakdown |
| GET | `/v1/stats/users` | per-user leaderboard by cost |
| GET | `/v1/stats/questions/users` | per-user count of chat messages (questions asked) |
| GET | `/v1/stats/sessions?user=` | per-session rollups |
| GET | `/healthz` | liveness |

Reports default to Cloud, including rows written before the migration.

### Desktop

Desktop reporting is **off by default** for both standard and SSO builds. No Analytics
service is required. To accept opt-in reports, apply [the MySQL migration](scripts/migrate_desktop_events.sql),
set `ANALYTICS_DESKTOP_ENABLED=true` in the collector environment and redeploy Analytics.
This does not enable clients: each [desktop edition](../deploy/desktop/README.md)
requires explicit consent and an HTTPS destination. Question previews require a
separate opt-in. Both editions use the existing
events and usage endpoints. `client_type` identifies the client; `source` still means agent/subagent.
Desktop clients do not send a shared key. For a protected collector (including both
Compose setups), point clients at a trusted HTTPS gateway that validates desktop
reports and adds `X-API-Key` server-side only for `POST /v1/usage` and `POST /v1/events`.
Do not distribute the ingest key with clients or forward arbitrary routes.

Use `/dashboard?client_type=desktop` or add `client_type=desktop&version=1.2.3` to
`/v1/stats/summary` and `/v1/stats/usage`. The dashboard shows aggregates, not question text.

## Run locally

```bash
cd analytics
python -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env          # optional; defaults work out of the box
uvicorn app.main:app --reload --port 8200
# open http://localhost:8200/docs
```

### Quick smoke test

```bash
# report one call
curl -X POST localhost:8200/v1/usage -H 'Content-Type: application/json' -d '{
  "user_email": "alice@example.com", "session_id": "s1", "model": "gpt-4o",
  "input_tokens": 1200, "output_tokens": 300, "tool_calls": 2
}'

# see the rollup
curl localhost:8200/v1/stats/summary
curl 'localhost:8200/v1/stats/users'
```

## Deploy

Set separate `ANALYTICS_INGEST_API_KEY` and `ANALYTICS_QUERY_API_KEY` values
in the environment. Empty keys disable the corresponding checks outside Compose;
use that only for local development. Compose rejects empty keys and can load
them from a private `.env` alongside `docker-compose.yml`.

The bundled MySQL service requires `MYSQL_PASSWORD` for the application account
(`MYSQL_USER`, default `analytics`, not `root`) and a separate `MYSQL_ROOT_PASSWORD`.
MySQL initializes accounts only on a fresh volume. For existing volumes, provision
the application user and update credentials in MySQL before restarting.

```bash
# Export both API keys first. Do not put secrets in command-line arguments.
: "${ANALYTICS_INGEST_API_KEY:?}" "${ANALYTICS_QUERY_API_KEY:?}"

# SQLite (single container)
docker build -t agent-analytics .
docker run -p 8200:8200 \
  -e ANALYTICS_DATABASE_URL=sqlite:///./analytics.db \
  -e ANALYTICS_INGEST_API_KEY -e ANALYTICS_QUERY_API_KEY agent-analytics

# Compose with bundled MySQL: also set MYSQL_PASSWORD and MYSQL_ROOT_PASSWORD.
docker compose up -d

# External MySQL: export the connection settings before running.
: "${MYSQL_HOST:?}" "${MYSQL_USER:?}" "${MYSQL_PASSWORD:?}"
docker run -p 8200:8200 \
  -e MYSQL_HOST -e MYSQL_PORT -e MYSQL_USER -e MYSQL_PASSWORD -e MYSQL_DATABASE \
  -e ANALYTICS_INGEST_API_KEY -e ANALYTICS_QUERY_API_KEY agent-analytics
```

### Database

The collector creates its own tables, not the database. New installations
default to `brickwing_analytics`. For an existing deployment, set `MYSQL_DATABASE`
to the existing database name before upgrading and use that name in the SQL
commands and bootstrap script below.

The stack is **fully async** (SQLAlchemy 2.0 asyncio) for high concurrency.
The backend is chosen by this order (see `app/config.py`):

1. `ANALYTICS_DATABASE_URL` — explicit SQLAlchemy URL (wins if set). A sync URL
   (e.g. `sqlite:///` or `mysql+pymysql://`) is auto-upgraded to its async
   driver (`aiosqlite` / `aiomysql`).
2. `MYSQL_*` — when `MYSQL_HOST` is set, connects to `MYSQL_DATABASE` (default
   `brickwing_analytics`) via `mysql+aiomysql://...?charset=utf8mb4` with a pre-pinged,
   recycled pool. Set `MYSQL_PASSWORD` and explicitly set `MYSQL_USER` if the
   application account differs from `analytics`.
3. SQLite fallback (`sqlite+aiosqlite:///./analytics.db`) for local dev / tests.

**SQL scripts** (MySQL, mirrors `app/models.py`) live in `analytics/scripts/`:

| Script | Purpose |
|--------|---------|
| `create_database.sql` | Create the default database (skip if it already exists) |
| `init_tables.sql` | Add `usage_records`, `events`, `user_daily_usage`, `quota_commit_log` into `brickwing_analytics` |
| `migrate_cost_usd_to_decimal.sql` | Upgrade existing `cost_usd` column from FLOAT → DECIMAL(18,8) |

Bootstrap example (tables only, existing database):

```bash
mysql -uroot -p brickwing_analytics < scripts/init_tables.sql
```

If the `brickwing_analytics` database does not exist yet:

```bash
mysql -uroot -p < scripts/create_database.sql
mysql -uroot -p brickwing_analytics < scripts/init_tables.sql
```

The app still auto-creates tables on startup via `init_db()`; use the scripts when
you want explicit DDL (prod bootstrap, DBA review, or no app startup yet).

For schema changes after launch, prefer Alembic over ad-hoc ALTER scripts.

## Wiring the agent

`clients/agentTelemetry.ts` is a ready-to-drop reference reporter (batched,
fire-and-forget, never throws). Call `reportUsage(...)` from
`logStepCompletion` in `src/core/agent.ts` — it already has the
model, token usage, and timings — and pass the session's `ownerEmail` / `id`.
Set `ANALYTICS_URL` + `ANALYTICS_INGEST_API_KEY` in the agent's env to enable;
leave unset to disable.

## Configuration

Service settings use `ANALYTICS_` and MySQL connection settings use `MYSQL_` — see `.env.example`.
