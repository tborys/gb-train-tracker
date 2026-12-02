# AGENTS.md

A live map of GB passenger trains with expiring share links. npm workspaces, Node 26, TypeScript run directly by Node (no build step outside the web app).

## Map

| Path | What lives there |
|---|---|
| `apps/worker` | The 24/7 feed worker: STOMP (Network Rail), Kafka (Darwin), matching, positions, SQLite, publishing to Supabase and Realtime |
| `apps/web` | Next.js app (map, cards, search, share pages, `/api/*`). Read `apps/web/AGENTS.md` before writing Next.js code: this Next.js version differs from your training data |
| `packages/shared` | Types, geometry, Realtime channel names, mock timetable. Used by both apps |
| `supabase/migrations` | Schema, RLS, read RPCs, share functions. Applied in file name order |
| `tests` | Cross package and database tests (`tests/db` starts a Supabase Postgres in Docker per file) |
| `e2e` | Playwright: phone and accessibility checks in mock mode, end to end against a local Supabase stack |
| `scripts` | Secret scan, measurement and service scripts |
| `docs` | [Design](docs/design.md), [runbook](docs/runbook.md), [security and free tier limits](docs/security.md), brief, plan, acceptance tests |
| `evidence` | Screenshots and measurements that prove acceptance criteria |

## Checks

- `npm run check` is the gate: typecheck, lint, unit and database tests, web build. `GBTT_SKIP_DB_TESTS=1` skips the Docker database suites.
- `npm run e2e` runs Playwright and starts the local Supabase stack if it is down. `E2E_SKIP_BUILD=1` reuses the last build. The Fast 4G first-marker test is marked as a known failure (`test.fail`).
- `npm run check:personal` (part of `npm run check`) fails on home directory paths, agent thread ids and personal email addresses. Extra patterns, such as names and places, go in the git-ignored `.personal-denylist`, one regex per line, so the public repo never names anyone.
- `npm run check:secrets` scans the tree and the whole git history. `npm run hooks:install` runs it on every commit.

## Data modes

The web app picks its source from `DATA_MODE`: `mock` (default, simulated trains, no credentials), `sqlite` (the local worker's database) or `supabase` (production, read RPCs with the publishable key). The worker runs `live` or `mock`. `GBTT_REALTIME=off` on the web app makes browsers poll instead of opening Realtime sockets.

## Rules

- Secrets live only in the git ignored `.env`. Commit `.env.example` changes, never values.
- A migration that the worker or web app depends on is applied to Supabase before the worker restarts or the web change deploys. Migrations grant what they need explicitly: the hardening migration removed Supabase's default grants, so a new table or function is invisible to anon until a `grant` says otherwise.
- Merging to `main` deploys production on Vercel. Keep web changes tested.
- Commit messages are a single line.
- Writing in docs and UI: British English, short sentences, no em dashes.
- On a machine whose default npm registry is private, install with `npm ci --registry=https://registry.npmjs.org/`.
