# Runbook (M1, the demo prototype, milestone 2 and milestone 3)

In M1 everything ran on one machine. Milestone 2 adds an optional Supabase publisher in the worker ([§9](#9-supabase-publisher-milestone-2)); without `SUPABASE_DB_URL` there is no Supabase and no deploy. The feed worker makes outbound connections only and opens no listening ports. The only listening port is the local web dev server on `127.0.0.1:3000`.

## 1. Setup

- Node 26 and npm 11 (`node --version`).
- `npm install` in the repo root. If npm reports `EPERM` on `~/.npm/_cacache` (root-owned cache files from an old npm), either fix the ownership as npm suggests, or use a separate cache: `npm_config_cache=/tmp/npm-cache npm install`.
- Optional: `npm run hooks:install` sets `core.hooksPath` to `.githooks`, so every commit runs the secret scan.

## 2. Credentials (`.env`)

Credentials live **only** in the git-ignored `.env` at the repo root. Type them in yourself with an editor. Never paste them into chat, docs or issues. Check what is set without showing any values:

```sh
scripts/check-env.sh        # prints SET / MISSING per key
```

| Key | Needed for | Notes |
| --- | --- | --- |
| `NR_USERNAME`, `NR_PASSWORD` | live worker, `npm run refdata` | Network Rail Open Data account. The platform gives access to every feed; there is no per-feed subscription step |
| `SUPABASE_DB_URL` | milestone 2 Supabase publisher (optional) | session pooler connection string; unset = the worker behaves exactly as in M1. See [§9](#9-supabase-publisher-milestone-2) |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | milestone 2 Realtime publishing (optional) | project URL and the secret key (`sb_secret_...`). Both set = the worker opens one Realtime WebSocket and reads `live_watched` every 5 s; either unset = no Realtime. See [§10](#10-realtime-publishing-milestone-2) |
| `SUPABASE_ANON_KEY` | not used by the worker | the web app's keys live in its own env |
| `DARWIN_*` | not used in M1 | M3, after RDM approval |

Optional settings (environment or `.env`, no secrets):

| Key | Default | Meaning |
| --- | --- | --- |
| `DATA_MODE` | worker: `live`; web: `mock` | worker: `live` or `mock`. Without NR credentials the worker exits with a config error; it never falls back to mock. Mock seeding refuses a database that holds real reference data. Web: `mock` (default, computes demo data in-process) or `sqlite` (reads the worker's local database) |
| `GBTT_DB_PATH` | `data/gbtt.sqlite` | local SQLite store (git-ignored `data/`) |
| `GBTT_LOG_DIR` / `GBTT_LOG_LEVEL` | `logs` / `info` | JSON-lines logs (git-ignored `logs/`) |
| `GBTT_RECORD_RAW` / `GBTT_RECORDINGS_DIR` | `false` / `recordings` | hourly gzip recordings of raw messages, kept 24 h (git-ignored) |
| `NR_STOMP_HOST`, `NR_STOMP_PORT`, `NR_STOMP_TLS` | `publicdatafeeds.networkrail.co.uk`, `61618`, `false` | STOMP endpoint |
| `NR_TOPICS` | `TRAIN_MVT_ALL_TOC,TD_ALL_SIG_AREA,VSTP_ALL` | comma-separated |
| `NR_STOMP_CLIENT_ID` | `gbtt-feed-worker` | durable-subscription client id; run only one worker per id |
| `GBTT_PILOT_TD_AREAS` | unset | TD area ids for the pilot-area match rate (M1-AC8, design Q8), comma-separated. Unset: the areas where South Western Railway trains are at least half of 100 or more matched steps (the Wessex areas) |
| `GBTT_REALTIME_PUBLIC` | off | `1` also serves browser tabs from before private Realtime channels, over public `viewers` Presence and public channels. Only during the switch in [§10](#switching-to-private-channels-one-off-november-2026) |
| `TRUST_TIMESTAMPS_ARE_LOCAL` | `true` | TRUST timestamps encode UK local time (verify against live data in BST) |

## 3. Commands

| Command | What it does | Needs credentials |
| --- | --- | --- |
| `npm run demo` | Web app in **demo mode** on http://127.0.0.1:3000: simulated trains, no worker, no database | no |
| `npm run demo:fixtures` | Worker in mock mode: replays recorded-style TRUST/TD/VSTP messages through the real pipeline into `data/demo.sqlite` (Ctrl-C to stop) | no |
| `npm run web:demo-db` | Web app reading `data/demo.sqlite` (run `demo:fixtures` alongside) | no |
| `npm run refdata` | Downloads CORPUS, SMART, SCHEDULE (full) and NaPTAN into `data/raw/`, loads them (plus `data/raw/bplan.txt` if present) into `data/gbtt.sqlite`, prints station coverage. `-- --skip-download` reloads existing files | yes |
| `npm run schedule:update` | Downloads today's SCHEDULE update file (`toc-update-<day>`) into `data/raw/` and applies it to `data/gbtt.sqlite`: new and changed schedules, `Delete` transactions, short-term overlays and cancellations. Safe while the worker runs. Checks the file's sequence against the last one applied (`meta.schedule_sequence`): already applied → no-op (exit 0); a day missed → refuses, exit 2, run `npm run refdata`; file older than the store (today's not published yet) → exit 3. `-- --day mon` picks another day's file, `-- --file <path>` applies a file on disk | yes (not with `--file`) |
| `npm run schedule:planned-stock` | One-off, after the upgrade that added the planned train type: copies `CIF_power_type` and `CIF_timing_load` from `data/raw/schedule-full.json.gz` onto the stored schedules (by uid, start date and STP, VSTP rows untouched), then onto the services already materialised, bumping `updated_at` so the publisher sends them. About 36 s on the live store. Safe while the worker runs and safe to repeat. If daily updates were applied after that extract, list the files after it, oldest first: `-- data/raw/schedule-full.json.gz data/raw/schedule-update-tue.json.gz` | no |
| `npm run worker` | Feed worker, live (needs NR credentials; `DATA_MODE=mock` for demo data) | for live |
| `npm run web` | Web app reading `data/gbtt.sqlite` (the live worker's output) | no |
| `npm run smoke -- --minutes 10` | Runs the worker for N minutes (default 10), logs to `logs/smoke-<time>.jsonl`, then prints per-topic message counts and positioned trains by method | for live |
| `npm run geometry -- --input rail.geojsonseq` | Offline OSM build: `apps/web/public/geo/rail-lines.geojson`, `stations.geojson`, TIPLOC path cache (see below) | no |
| `npm run track-paths` | Track path shards for along-the-line marker motion: `apps/web/public/geo/paths/` (reads the local database, read-only) | no |
| `npm run check` | typecheck + lint + tests + web production build | no |
| `npm run e2e` | Browser suite (Playwright): accessibility and phone checks in mock mode, and the end to end suite against a local Supabase stack in Docker. See section 11 | no |
| `npm run check:secrets` | Secret scan over tracked files and the whole git history; `-- --logs` also scans `logs/` for patterns and the current secret values (prints only `file:line`) | no |

## 4. Demo prototype (no credentials)

```sh
npm run demo
```

- Map: http://127.0.0.1:3000
- Sample share link: http://127.0.0.1:3000/s/demo (creates a link for a train running now and redirects to `/s#<token>`)
- Sample share link with a 60-second expiry: http://127.0.0.1:3000/s/demo?demoExpiry=60s

What to look at:
- "Demo data — not live" in the header and in the About sheet.
- Filled green arrows = **live** (train describer berth in the last 3 min, SWR/Wessex pilot area). Hollow amber arrows = **estimated** (between timing-point reports). Faded = no report for over 10 min (the ScotRail 2Rxx service stops reporting after Linlithgow).
- **Demo guide** lists a live, an estimated, a delayed, a stale and a cancelled train right now. Tap one to open its card.
- Card: headcode, operator, origin → destination, status/delay badges, live/estimated with report age, position in words, calling points (scheduled time struck through when the expected/actual time differs), cancellations.
- Search: a station name or CRS (for example `York` or `YRK`) gives departures; a headcode (for example `1B`) lists trains.
- Share: on a running train's card, **Share this journey** creates `/s#<token>`. The viewer shows only that train and its card. After arrival it shows the final state ("Arrived at …") for the 30-minute grace period, then "This journey has ended". Choose "Demo expiry: 60 seconds" on the card (or add `?demoExpiry=60s` to the viewer URL) to see the ended page quickly.
- Phone layout: at widths under 768 px the card is a bottom sheet; all controls are at least 44 px.

Demo share tokens are **stateless and unsigned** (`demo.` + base64url of the service id and creation time). They are not secrets and grant nothing beyond public demo data. Real mode (M2) uses the design's 256-bit random tokens, stores only `sha256(token)` in Supabase, resolves them through `SECURITY DEFINER` RPCs and deletes the row at expiry (design §7).

## 5. Live run (after `NR_USERNAME` / `NR_PASSWORD` are in `.env`)

```sh
scripts/check-env.sh            # NR_USERNAME: SET, NR_PASSWORD: SET
npm run refdata                 # full load; afterwards the daily update keeps SCHEDULE current
npm run worker                  # terminal 1 (Ctrl-C to stop)
npm run web                     # terminal 2, then open http://127.0.0.1:3000
```

BPLAN is not downloaded automatically. Get it from the Rail Data Marketplace (product **NWR BPLAN Geography**, Data files tab). There are three files a week, one per timetable period; the `PIF` header line shows the dates. Save the current period's file as `data/raw/bplan.txt` (gzipped is fine), then stop the service, run `npm run refdata -- --skip-download --no-schedule` and start it again (about 15 s; running trains are restored). Refresh it at each timetable change (mid May and mid December).

The `location` table is rebuilt only by `npm run refdata`, so a change to how it is built (for example the station CRS codes on the TIPLOCs timetables call at, such as `WATRLMN` for London Waterloo) takes effect after the same rebuild: `npm run service -- stop`, `npm run refdata -- --skip-download --no-schedule`, `npm run service -- install`. It reuses the files in `data/raw/` and leaves SCHEDULE and the daily update sequence alone. The worker publishes the changed `location` rows to Supabase when it starts. Check: `sqlite3 data/gbtt.sqlite "select crs from location where tiploc = 'WATRLMN'"` prints `WAT`.

### Smoke test

```sh
npm run smoke -- --minutes 10
npm run check:secrets -- --logs   # must print "check:secrets OK"
```

The summary prints messages per topic (`TRAIN_MVT_ALL_TOC`, `TD_ALL_SIG_AREA`, `VSTP_ALL`), positioned trains (live TD vs estimated), TD match %, activation resolution %, reconnects and errors. It also prints the TD match % in the pilot areas and which areas those are. The heartbeat (`worker_heartbeat.stats`) carries `td_match_pct_pilot`, `td_headcode_steps_pilot` and `td_area.<id>.steps` / `.match_pct` for each pilot area; the log has a `"msg":"td match per area"` line every hour with the counters for every TD area (cumulative since the worker started). The per-minute counters are in the log file as `"msg":"feed counts per minute"` (M1-AC3 evidence).

To show the worker listens on nothing (M1-AC16), while it runs:

```sh
lsof -iTCP -sTCP:LISTEN -a -p "$(pgrep -f apps/worker/src/main.ts)"   # prints nothing
```

### Stopping

- Ctrl-C (SIGINT) or SIGTERM: the worker disconnects from STOMP, writes a final position batch and exits. It does not write a last heartbeat, so the map shows "Live data paused" within about 2 minutes. The banner also shows when the worker is running but no feed message has arrived for over 2 minutes (the heartbeat stores the time of the last one as `stats.last_feed_at`).
- Stop the web dev server with Ctrl-C.
- Under launchd, use `npm run service -- stop` (see below); a plain `kill` is restarted by `KeepAlive`.

### Always-on worker on a Linux server (systemd)

This is the recommended setup: a small cloud server (2 vCPU, 2 to 4 GB RAM, 10 GB free disk is plenty; the worker uses about 300 MB RAM and 5% of a core). The unit files are in [`deploy/systemd/`](../deploy/systemd/).

1. Create an unprivileged user with no shell: `useradd --system --create-home --home-dir /srv/gbtt --shell /usr/sbin/nologin gbtt`.
2. Install Node 26 for that user only, from the official tarball into `/srv/gbtt/node` (check its SHA-256). On Ubuntu it needs `libatomic1`.
3. Clone the repo to `/srv/gbtt/app` as `gbtt` and run `npm ci`. For a private fork, use a read-only deploy key.
4. Put `.env` in `/srv/gbtt/app` (mode 600, owned by `gbtt`) and create `data/` and `logs/` (mode 700).
5. Copy the units to `/etc/systemd/system/`, then `systemctl daemon-reload`, `systemctl enable --now gbtt-worker gbtt-schedule-update.timer gbtt-logprune.timer`.

- `systemctl status gbtt-worker`, `journalctl -u gbtt-worker` (crashes) and `logs/worker-<London date>.jsonl` (the worker's own log).
- The service is sandboxed: `ProtectSystem=strict`, write access only to `data/` and `logs/`, no capabilities, no new privileges, `MemoryMax=1G`, `CPUQuota=100%`. It restarts 10 s after any exit.
- The timers run the SCHEDULE update at 05:30 and the log prune at 04:15, London time. The notes on missed updates below apply unchanged.
- The firewall needs no new rule: the worker opens no ports.
- **Moving the worker between machines.** Only one worker may use the Network Rail account and the Darwin consumer group at a time. Stop the old one, run `PRAGMA wal_checkpoint(TRUNCATE)` on `data/gbtt.sqlite`, copy the file and `.env` across (check the SHA-256), then start the new one. Running trains are restored from SQLite, so the gap is a couple of minutes.

### Always-on worker on macOS (launchd)

For the 24 h soak run and day-to-day use, run the worker as a launchd user agent instead of in a terminal (M1-T13):

```sh
npm run service -- install     # writes ~/Library/LaunchAgents/uk.gbtt.worker.plist, uk.gbtt.logprune.plist and uk.gbtt.schedule-update.plist, starts the worker
npm run service -- status      # launchd state, worker pid, "listening ports: none" (M1-AC16), the two daily jobs and the last schedule update
npm run service -- logs        # follows logs/worker-<London date>.jsonl
npm run service -- stop        # SIGTERM: final position batch, then exit; the agent stays unloaded until the next install or login
npm run service -- restart
npm run service -- uninstall   # stops the worker and removes all three plists
```

- `install` refuses to run until `NR_USERNAME` and `NR_PASSWORD` are both set, because without them the live worker exits with a config error and launchd restarts it every 30 s. `-- install --allow-mock` overrides this for testing and sets `DATA_MODE=mock` in the plist. Mock seeding still refuses a database that holds real reference data, so point `GBTT_DB_PATH` at a separate file for that.
- The worker runs as `caffeinate -is node …`: no idle sleep, and no system sleep while on mains power. Keep the laptop plugged in with the lid open, or use it in clamshell mode with an external display (design Q13). On battery, macOS can still sleep and the map shows "Live data paused".
- launchd starts it at login (`RunAtLoad`) and restarts it 30 s after any exit (`KeepAlive`). Credentials are read from `.env` by node itself; nothing secret is written into the plist.
- Logs: the worker writes one JSON-lines file per London day. stdout goes to `/dev/null` (it duplicates the file); crashes land in `logs/worker.stderr.log`. The `uk.gbtt.logprune` agent runs daily at 04:15 and deletes `worker-*.jsonl`, `smoke-*.jsonl` and `schedule-update-*.jsonl` older than 14 days (`GBTT_LOG_KEEP_DAYS` at install time), and trims `worker.stderr.log` and `schedule-update.log` to their last 1000 lines once one passes 5 MB.
- **Daily SCHEDULE update.** The `uk.gbtt.schedule-update` agent runs `npm run schedule:update` every day at 05:30 local time. Network Rail publishes each day's update file overnight, and the worker keeps running: the update commits in batches of 500 lines and both sides wait up to 5 s for the other's write lock (`busy_timeout`). The worker resolves each TRUST activation against the store, so new schedules apply from the next activation without a restart. Output goes to `logs/schedule-update.log` (one line per run) and `logs/schedule-update-<date>.jsonl`. If a run was missed (laptop asleep at 05:30, two days in a row, or a failed download), the next run logs `SCHEDULE UPDATE MISSED` and exits 2 without applying anything, because update files are sequential and only kept for a week. Fix it with a full reload: `npm run service -- stop`, `npm run refdata`, `npm run service -- install`. Exit 3 means today's file was not published yet; run `npm run schedule:update` again later. A full `refdata` load records the extract's sequence, so the next daily update continues from it.
- Run only one worker per `NR_STOMP_CLIENT_ID`: stop the service before `npm run worker` or `npm run smoke` in a terminal.
- If you move the repo or upgrade node to a different path, run `install` again.

## 6. Offline geometry build (optional)

The basemap's own railway layer is used until this is run. With [osmium](https://osmcode.org/osmium-tool/) and a Geofabrik GB extract (several GB):

```sh
osmium tags-filter great-britain-latest.osm.pbf w/railway=rail -o rail.osm.pbf
osmium export rail.osm.pbf -f geojsonseq -o rail.geojsonseq
npm run geometry -- --input rail.geojsonseq
```

This writes `apps/web/public/geo/rail-lines.geojson` (drawn when the web app runs with `NEXT_PUBLIC_RAIL_LINES=1`), `stations.geojson`, and cached TIPLOC-to-TIPLOC track paths that the position engine then follows.

Then `npm run track-paths` writes those paths to `apps/web/public/geo/paths/` as small shard files. The map loads the shards for the area in view (zoom 9 and closer) so trains glide along the line. Without them, markers move in straight lines.

## 7. Vercel preview (prepared, not deployed)

To deploy your own copy of the demo:

1. Connect your fork to Vercel yourself (Hobby, no paid add-ons).
2. Project settings: **Root Directory** `apps/web`; framework Next.js. `apps/web/vercel.json` sets the install command (`cd ../.. && npm ci`, so the workspace installs) and the build command (`npm run build`, which copies the MapLibre worker into `public/` first). Node.js version: 24.x (the web app needs Node 22 or later; the worker's Node 26 requirement does not apply).
3. Environment variables: `DATA_MODE=mock` (also the default). **No secrets are needed**, and none should be added.
4. Turn on Deployment Protection (Vercel Authentication) for previews so only invited people can open them.
5. Pushing the PR branch then creates a protected preview URL. In mock mode the API computes positions from the demo timetable and the current time: no database, no background process, read-only filesystem is fine.
6. Promote to production only once the preview has been checked.

## 8. Known limits

- Demo coordinates are hand-entered approximations of real station positions; trains move on straight lines between timing points, so a marker can sit up to about 1 km off a curving line. The live build uses NaPTAN/BPLAN coordinates and, once built, OSM track paths.
- Bank-holiday running (`CIF_bank_holiday_running`) is not modelled in M1.
- TRUST local-time timestamps, STOMP durable-subscription retention and TLS on port 61618 are to be verified with live data.

## 9. Supabase publisher (milestone 2)

With `SUPABASE_DB_URL` set, the worker mirrors what the web app reads into Supabase over **one** Postgres connection. It keeps writing local SQLite exactly as before; Supabase is a copy.

| What | When | How |
| --- | --- | --- |
| `location` | on start and hourly | only when the local content hash (`meta.supabase_location_hash`) or the remote row count differs; rows gone locally are deleted |
| `service` + `service_call` | every 10 s | services whose local `updated_at` changed, and only the calls whose content changed. Calls are public stops plus origin and destination. Writes are upserts, so `UPDATE` triggers (share end of journey) fire. Services the Supabase cleanup deletes (yesterday's, once they can no longer be running) are never sent, so a restart or a late update does not re-upload them; `stats.supabase.retired_skipped` counts them |
| not-yet-activated services | every 10 min | passenger services departing in the next 3 h are materialised locally as `scheduled` and published; activation turns the same `<uid>:<run date>` row into `activated`. A `scheduled` row never overwrites an activated one in Supabase |
| `train_position` | every 5 s | changed positions with `tile = z8/<x>/<y>`; trains that left the map are deleted |
| `worker_heartbeat` | every 60 s | `last_seen`, `last_feed_at`, `mode`, `stats` including `supabase.rows_sent`, `supabase.failures`, `supabase.last_cycle_ms`, `supabase.ok` |

If Supabase is unreachable or paused, the message pipeline is not affected. The publisher logs `supabase publish failed, will retry`, backs off (5 s doubling to 5 min) and keeps the pending changes; once Supabase answers it logs `supabase publisher recovered` and catches up. A step that hangs for 60 s is abandoned and the connection replaced, so there is never more than one. On start it reads which services Supabase already has, so a restart sends only what changed (the first start against an empty project sends about 630k rows in roughly 25 s).

### Env key

`SUPABASE_DB_URL` in the git-ignored `.env`, entered by the operator. Use the **session pooler** string from the Supabase dashboard (Connect, then Session pooler): it is IPv4, while the free tier's direct connection is IPv6 only. It looks like `postgresql://postgres.<project ref>:<password>@aws-<n>-eu-west-2.pooler.supabase.com:5432/postgres?sslmode=require` (port 5432 is session mode; do not use the transaction pooler on 6543). The redacting logger masks the URL and its password. `scripts/check-env.sh` shows only SET or MISSING.

### Restoring a paused free-tier project

Free projects can be paused by Supabase after a period of inactivity. Then the worker logs connection failures every 5 min at most and the web app has no data.

1. Supabase dashboard, open the project, press **Restore project**. It takes a few minutes.
2. Nothing to do on the laptop: the worker reconnects on its next retry and catches up. Check the log for `supabase publisher recovered`, or the heartbeat below.
3. If the restore fails or the project was deleted, create a new project, apply `supabase/migrations/` in order, put the new session pooler string in `.env` and restart the worker; it republishes everything from local SQLite.

### Checks (read-only SQL, for M2-AC21 evidence)

```sql
-- the worker's connection, as Supabase sees it through the session pooler
select usename, application_name, client_addr, backend_start, state
from pg_stat_activity where application_name = 'Supavisor' and usename = 'postgres';  -- 1 row
select pg_size_pretty(pg_database_size(current_database()));                        -- under 150 MB after 24 h
select count(*) from public.location;                                               -- 12,451 on 17 Nov 2026
select last_seen, last_feed_at, stats->>'supabase.ok', stats->>'supabase.failures' from public.worker_heartbeat;
```

The worker sets `application_name = gbtt-worker`, but the session pooler (Supavisor) opens the server side connection itself, so Postgres shows `application_name = 'Supavisor'` and `usename = 'postgres'` (checked on the live project on 17 Nov 2026). Other rows are not the worker: PostgREST is `authenticator`, the dashboard and MCP SQL are `mgmt-api`, and Supavisor's own password lookup is `pgbouncer` with `Supavisor (auth_query)`. Expect exactly one row while the worker runs. A second row means another pooler client is connected as `postgres` (a `psql` session, a script); close it and check again. `backend_start` of the worker's row moves to the restart time after `npm run service -- restart`. The `gbtt-worker` name only shows on a direct connection, as in the Docker tests.

`node scripts/measure-supabase-size.ts <copy of gbtt.sqlite>` publishes a **copy** of the local store into a throwaway Docker Postgres and prints the size per table (make the copy with `sqlite3 -readonly "file:data/gbtt.sqlite?mode=ro" ".backup /tmp/gbtt-copy.sqlite"`; never point it at the live file).

### Deploying the publisher to the always-on worker (operator)

This restarts the live worker. Run it only after the PR is merged into the branch the live checkout runs, and after the migrations in `supabase/migrations/` are applied to the project.

1. Add `SUPABASE_DB_URL` (session pooler, above) to the worker checkout's `.env`, then `scripts/check-env.sh` shows `SUPABASE_DB_URL: SET`.
2. In the worker checkout: `git status` is clean, then `git pull --ff-only`.
3. `npm ci --registry=https://registry.npmjs.org/`
4. `npm run service -- restart` (running trains are restored from SQLite).
5. `npm run service -- logs` shows, within a minute: `supabase publisher started`, `supabase publisher seeded`, `supabase locations published`, `scheduled window materialised`, and no `supabase publish failed`.
6. Run the checks above: one `Supavisor` / `postgres` connection, `location` populated, `last_seen` under a minute old and moving.

To turn the publisher off, remove `SUPABASE_DB_URL` from `.env` and restart; Supabase keeps its rows until retention removes them.

## 10. Realtime publishing (milestone 2)

With `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` set, the worker pushes train movements to open maps over Supabase Realtime Broadcast (design §6.4). It opens **one** WebSocket (`@supabase/supabase-js`), its second and last connection next to the Postgres publisher, and makes one small REST call every 5 s.

- The channels are **private** (migration `20261120100000_private_realtime.sql`). The browser, with the publishable key, may receive on `tile:*` and `svc:*` and nothing else; it cannot send. The worker sends as the service role.
- Browsers join up to 6 `tile:z8/<x>/<y>` channels and 1 `svc:<service_id>`, then announce the ones they joined with the RPC `watch_live(viewer, channels)`: one row per tab, kept 150 s, renewed every 60 s. Announcing costs no Realtime messages.
- Every 5 s the worker reads `live_watched(since)`: the number of tabs and the distinct channels they announced (left out when unchanged). It publishes **only** to those channels. With nobody looking it sends nothing. The worker joins its own private channel `worker` only to know its socket is up.
- `watch_live` answers 0 unless the worker read `live_watched` in the last 30 s, and also when 1000 tabs are already announced. On 0 the browser treats nothing as live, keeps polling the CDN and asks again after 20 s. So a stopped worker, a worker without the Realtime keys or one on older code never leaves a map waiting for pushes.
- After each 5 s position computation it sends one `pos` message per watched channel that has news: `{ t, trains: [{ id, lat, lon, brg, m, obs, d }], gone: [ids] }`. `svc:` messages also carry `status` and `delay`. A newly watched channel gets its full current state on the poll that first sees it. The contract is in `packages/shared/src/realtime.ts`.
- If Realtime is unreachable, the pipeline and the Postgres publisher carry on. supabase-js reconnects the socket; if the `worker` join fails the worker retries with backoff (2 s doubling to 5 min) and logs `realtime channel failed, will rejoin`. While disconnected it stops reading `live_watched`, so browsers fall back to polling. After a reconnect every watched channel gets its full state again. A failed `live_watched` read keeps the last list and logs `realtime could not read watched channels` once. The secret key is masked in every log line (by value, and any `sb_secret_...` token).
- `GBTT_REALTIME_PUBLIC=1` (default off) also serves tabs opened before private channels: the worker follows the old public Presence channel `viewers` on a second socket and publishes to the public twins of the channels those tabs track. Private and public channels of one name are separate topics, so nothing crosses. Use it only during the switch below.

### Switching to private channels (one off, November 2026)

Order matters so that old and new browsers both keep live updates. Each step is safe on its own if the next one is late.

1. **Operator: apply the migration** `supabase/migrations/20261120100000_private_realtime.sql` to the hosted database over the database URL ([§9](#9-supabase-publisher-milestone-2)). Policies on `realtime.messages` only bind private channels, so the current site and worker carry on unchanged.
2. **Operator: merge the PR.** Vercel deploys the new web app. New tabs join private channels and announce; `watch_live` answers 0 because the old worker never reads it, so they poll every 10 s as on the national view. Old tabs still get pushes from the old worker.
3. **Operator: restart the worker on the new code with the legacy switch.** In the worker checkout: `git pull`, add `GBTT_REALTIME_PUBLIC=1` to `.env`, `npm ci --registry=https://registry.npmjs.org/`, `npm run service -- restart`. The log shows `realtime publisher started` with `legacyPublic: true`, then `realtime connected`. Within about 20 s new tabs go live over private channels; old tabs keep their public pushes.
4. **Operator: turn off public channels in the Supabase dashboard.** Project Settings, Realtime, Settings: switch **Allow public access** off and save. This needs a dashboard login. From then on a public join fails with `PrivateOnly: This project only allows private channels`. Old tabs that are still open lose Realtime and poll every 10 s; nobody can join a public channel to send fake positions. Best done a few hours after step 3, when few old tabs are left, but any time is safe.
5. **Operator: remove `GBTT_REALTIME_PUBLIC` from `.env` and restart the worker.** If this is forgotten the worker only logs `realtime channel failed, will rejoin` for `viewers`, at most every 5 minutes.

Rolling back: before step 4, revert the PR and restart the worker on the old code; the migration can stay. After step 4, switch **Allow public access** back on first.

### Counter and throttle

Every message sent is counted in a calendar month counter (UTC), stored in local SQLite `meta` under `realtime_msgs_month`, so a restart keeps counting. Above **1.2 M** (60% of the free 2 M a month) batches go from 5 s to 15 s and the worker logs `realtime throttle engaged` once. Above **1.9 M** (95%) it stops publishing and stops reading `live_watched`, logs `realtime stopped for the month`, and browsers poll. It resets on the 1st of the month.

The counter only covers what the worker sends. Supabase bills each broadcast as 1 message sent plus 1 per subscriber that receives it. So the Supabase usage page shows more than this counter. Compare the two weekly (M2-AC13). `node scripts/realtime-estimate.ts 10 100 500` prints the expected messages an hour for that many concurrent viewers.

```sh
# the counter, read-only
sqlite3 -readonly "file:data/gbtt.sqlite?mode=ro" "select value from meta where key = 'realtime_msgs_month'"
# the same numbers in the 60 s stats log line
grep '"msg":"stats"' logs/worker-$(date +%F).jsonl | tail -1 | grep -o '"realtime\.[a-z_]*":[0-9]*'
```

Supabase also mirrors them in `worker_heartbeat.stats` (`select stats->>'realtime.msgs_month' from public.worker_heartbeat`).

| Stat | Meaning |
| --- | --- |
| `realtime.msgs_month` | messages sent this calendar month (the throttle input) |
| `realtime.msgs_sent` | messages sent since the worker started |
| `realtime.send_failures` | sends or joins that failed (retried next batch) |
| `realtime.watch_failures` | `live_watched` reads that failed (the last list is kept) |
| `realtime.viewers` | tabs with a live announcement, plus old tabs on `viewers` with the legacy switch |
| `realtime.legacy_viewers`, `realtime.public_channels` | old tabs on `viewers` and the public channels served for them (0 without the legacy switch) |
| `realtime.watched_tiles`, `realtime.watched_svcs` | channels being published |
| `realtime.connected` | 1 when the worker's private `worker` channel is joined |
| `realtime.throttled`, `realtime.batch_ms` | 1 and 15000 when throttled |
| `realtime.month_stop` | 1 when publishing has stopped for the rest of the month (95%) |

### Confirming gating from logs (M2-AC12 log excerpt)

1. Close every browser tab on the app. Note the time.
2. After 10 minutes, take the stats lines for that window. `realtime.viewers` is 0 and `realtime.msgs_sent` does not move:

   ```sh
   grep '"msg":"stats"' logs/worker-$(date +%F).jsonl | tail -11 \
     | node -e 'for (const l of require("fs").readFileSync(0,"utf8").trim().split("\n")) { const j = JSON.parse(l); console.log(j.t, "viewers", j.stats["realtime.viewers"], "sent", j.stats["realtime.msgs_sent"], "month", j.stats["realtime.msgs_month"]) }'
   ```

3. Open the map at zoom 9 or closer. Within about 5 s the log shows `realtime watched channels changed` with `viewers: 1`, and the next stats line shows `realtime.msgs_sent` rising.
4. Close the tab: `realtime watched channels changed` with `viewers: 0` on the next poll (the tab removes its announcement as it closes; a crashed tab expires after 150 s), and `msgs_sent` stops again.

The log names counts only, never which channels or services are watched.

### Turning it on (operator)

Same steps as the publisher deploy above, after the PR is merged: both keys in the worker checkout's `.env` (`scripts/check-env.sh` shows SET), `npm ci --registry=https://registry.npmjs.org/`, `npm run service -- restart`. The log shows `realtime publisher started` then `realtime connected`, and no `realtime channel failed`. To turn it off, remove either key and restart; browsers fall back to polling within about a minute.

## 11. End to end suite (milestone 2)

`npm run e2e` builds the web app once, starts it twice (mock mode on port 3648 and Supabase mode on port 3647; `E2E_PORT` and `E2E_SUPABASE_PORT` change them) and runs Playwright. It needs Docker. It is not part of `npm test`.

- **Local Supabase stack.** `supabase/config.toml` runs the Supabase CLI stack on ports 55420 to 55422 (API on 55421, Postgres on 55422) with project id `gbtt-e2e`, so it does not clash with another stack. The first run starts it (`npx supabase start`, a few minutes the first time while images download) and applies `supabase/migrations/`. Keys are the CLI's shared local defaults, read from `npx supabase status`. Nothing touches the hosted project.
- **Data.** `e2e/support/seed.ts` replaces everything in the local database before each spec file: seven stations and six services around York, times relative to now (a live train, a late one, a cancelled one, two services sharing headcode 2D89, one Guildford to Waterloo).
- **Realtime.** `e2e/live.spec.ts` runs the worker's own `RealtimePublisher` on its real supabase-js transport against the local Realtime, so reading the announcements, private channels and the `pos` payload are the worker's code. One test sends fake positions with the publishable key, over the socket and over REST, and checks that neither the map nor a second listener receives them while the worker's move still arrives.
- **Public access off locally.** The local stack allows public channels. To try the dashboard switch, run `update _realtime.tenants set private_only = true` as `supabase_admin` (not `postgres`) and wait a few seconds; restarting the Realtime container resets it to false.
- **Projects.** `desktop` and `mobile` (task T9 specs, mock mode); `e2e-desktop`, `e2e-mobile` (390x844) and `e2e-fast-4g` (Chrome's Fast 4G profile through CDP) for the end to end specs.
- **Hermetic.** Every request that is not to 127.0.0.1 is refused, so the map shows its plain background instead of the OpenFreeMap basemap.

```sh
npm run e2e                                      # everything
E2E_SKIP_BUILD=1 npx playwright test --project=e2e-desktop   # reuse the last build, one project
npx playwright show-report                       # the HTML report from playwright-report/
npm run e2e:stop                                 # stop the local stack (other work uses Docker too)
```

Outputs: `test-results/e2e/timings.jsonl` (AC14 and AC15 numbers), `test-results/e2e-report.json`, screenshots in `evidence/m2/e2e-mobile/`. `localStorage.gbttDebug = '1'` exposes the map as `window.gbttMap`; the specs use it to find the pixel a train's marker is drawn at.

## 12. Darwin Push Port (milestone 3, part 1)

With `DARWIN_ENABLED=1` the worker also reads Darwin Push Port from the Rail Data Marketplace Kafka topic (`apps/worker/src/darwin/`). Unset, the worker behaves exactly as before. It keeps compact per-call state in two worker-only SQLite tables and never stores raw messages (about 5 GB a day). Section 13 covers how that state reaches Supabase and the web app.

- **Tables.** `darwin_service` maps each Darwin train (`rid`) to our `service_id` (`<uid>:<ssd>`, design 4.1) and holds the train's late and cancel reason codes. `darwin_call` holds one row per public call: forecast and actual arrival and departure (epoch ms), platform, whether the platform is hidden from passengers, "Delayed", cancelled. Passing points and operational stops are dropped. Rows for run dates before yesterday are pruned hourly.
- **Writes.** Messages are parsed as they arrive and queued; the queue is written in one short transaction every 2 s (sooner when it passes 2,000 events, as after a restart). The consumer yields to the event loop every 200 messages, so TRUST and TD keep flowing.
- **Offsets.** Committed in the subscription's consumer group, only after the data they carry is written. A crash replays a few seconds of messages; the writes are idempotent.
- **Consumer group.** The marketplace ACL allows only the group in `DARWIN_KAFKA_GROUP`; any other group fails with "Group authorization failed". A dev run therefore joins the same group with `DARWIN_COMMIT=0` (never commits). Do not run a dev consumer while the live worker consumes Darwin: the two would split the partitions.
- **Reason codes** arrive as numbers (`LateReason` on train status, `cancelReason` on schedules); the text comes from the Darwin reference data (section 13).

### Stats

The 60 s `stats` line (and the heartbeat row) gains:

| Key | Meaning |
| --- | --- |
| `darwin.msgs_per_min` | Darwin messages in the last minute (also `msgs_total.DARWIN` and the `DARWIN` count in `feed counts per minute`) |
| `darwin.ts_join_pct_min`, `darwin.ts_join_pct` | share of train status messages whose `<uid>:<ssd>` is a service we hold (last minute, since start). Buses, empty stock and trains outside the scheduled window do not join, so this is below 100 by design |
| `darwin.running_with_rid_pct` | share of our running services with a report in the last 30 min that have a Darwin RID (M3-AC1, target 98%). It climbs over the first half hour, as each train's first status message arrives |
| `darwin.lag`, `darwin.age_s` | messages behind the end of the topic; age of the newest message handled |
| `darwin.parse_errors`, `darwin.pending` | malformed messages since start; events queued for the next write |

The stats line also carries `darwin: { state, restarts, lastFlushMs }`. Hourly, `darwin rows` logs the table sizes and how many trains were pruned.

### Capturing fixtures

`node --env-file=.env apps/worker/src/cli/darwin-capture.ts 60 recordings/darwin-sample.jsonl` writes the inner Push Port JSON of a minute of messages to the git-ignored `recordings/` (about 1.6 MB). Pick small messages by hand into `apps/worker/fixtures/darwin-pushport.jsonl`. It uses the subscription's group without committing; do not run it while the live worker consumes Darwin.

### Turning it on (operator)

1. `.env` in the live checkout has `DARWIN_KAFKA_USERNAME`, `DARWIN_KAFKA_PASSWORD` and `DARWIN_KAFKA_GROUP` (`grep -c '^DARWIN_KAFKA_GROUP=.' .env` prints 1). Add the line `DARWIN_ENABLED=1`. Leave `DARWIN_COMMIT` unset.
2. `git pull --ff-only`, `npm ci --registry=https://registry.npmjs.org/` (adds `kafkajs`), then `npm run service -- restart`.
3. Within about a minute the log shows `"darwin":true` on `worker starting`, then `darwin consumer joined group`. From the next `stats` line: `darwin.msgs_per_min` around 1,800 to 2,100, `darwin.parse_errors` 0, `darwin.lag` near 0 once caught up, and `darwin.running_with_rid_pct` climbing towards 98 or more as status messages arrive. No `darwin consumer crashed` or `darwin flush failed`.
4. The first start replays from the group's last committed offset (the connection probe on 18 Nov), so the first minutes show a high `darwin.lag` and a burst of messages while it catches up.

To turn it off, remove `DARWIN_ENABLED` and restart. The Darwin tables stay until the hourly prune empties them, or drop them by hand: `DROP TABLE darwin_call; DROP TABLE darwin_service;`.

## 13. Darwin on the card and departures (milestone 3, part 2)

The publisher (section 9) merges the Darwin tables into what it sends Supabase, and the web app's local SQLite source does the same merge when it reads the worker's file (`packages/shared/src/darwin.ts`).

- **Matching.** A `darwin_call` row belongs to our call at the same TIPLOC whose working time of day matches Darwin's `wt` (nearest within 30 min, each Darwin call used once). On live data 99.9% of Darwin calls match.
- **What changes in Supabase** (migration `20261118140000_darwin.sql`). `service_call` gains `arr_expected`, `dep_expected` (Darwin forecasts), `delayed` ("Delayed", no estimate), `platform_live` (Darwin's platform) and `platform_hidden`. `arr_actual`, `dep_actual` and `cancelled` are filled TRUST first, then Darwin. `service` gains `darwin_rid`, `cancel_reason` and `late_reason` (codes). A service's `updated_at` is now the newest of its own and its Darwin rows', so a Darwin update alone republishes it; only calls whose content changed are sent, in the same 10 s batches as before.
- **Reads.** `departures` and `service_card` prefer Darwin's forecast and platform and fall back to scheduled + TRUST delay and the booked platform. A platform Darwin hides is not shown at all. The card shows "Plat 4 (changed from 1)", "Delayed" without a time, and the reason text; its small print says the times come from National Rail Enquiries when Darwin knows the train, and keeps the Network Rail estimate note otherwise.
- **Reason text.** Darwin sends codes; the text is in its reference data, the `<timestamp>_ref_v<n>.xml.gz` file of the **Darwin Timetable Files** product on the Rail Data Marketplace (lists `LateRunningReasons` and `CancellationReasons`, `<Reason code="..." reasontext="..."/>`). Until it is loaded no reason is shown, never a bare code. To load: `npm run darwin:reasons -- <file or a directory holding it>` (the newest ref file in a directory is used). It writes the worker table `darwin_reason` in one short transaction, safe while the worker runs; the publisher copies it to Supabase `darwin_reason` on its next hourly location check, or at the next restart. Reasons change rarely: reload when the marketplace publishes a new ref file.

### Checks (read-only SQL)

```sql
-- share of today's calls with a Darwin forecast or platform, and of services with a RID
select count(*) filter (where dep_expected is not null or arr_expected is not null) as with_forecast,
       count(*) filter (where platform_live is not null) as with_platform, count(*) as calls
from service_call c join service s using (service_id) where s.run_date = (now() at time zone 'Europe/London')::date;
select count(*) filter (where darwin_rid is not null) as with_rid, count(*) from service where status in ('activated', 'running');
select kind, count(*) from darwin_reason group by 1;
select pg_size_pretty(pg_total_relation_size('public.service_call')), pg_size_pretty(pg_database_size(current_database()));
```

### Deploying it (operator)

1. Apply `supabase/migrations/20261118140000_darwin.sql` (and nothing older) with the Supabase CLI or `psql` over the database URL, before the worker restart: the publisher names the new columns and fails until they exist.
2. Pull, `npm ci --registry=https://registry.npmjs.org/`, `npm run service -- restart`.
3. In the log: `supabase publisher seeded`, then no `supabase publish failed`; the first cycles republish every service Darwin knows (a few thousand rows). In SQL: the checks above show forecasts and RIDs.


## 14. Positions from Darwin forecasts (milestone 3, part 3)

With `DARWIN_ENABLED=1` the position engine also uses Darwin's forecasts (`method = darwin_interp`, design 4.2 item 3). Unset, every estimated train stays `trust_interp`, exactly as before.

- **How.** Before each 5 s position batch the worker copies Darwin's times from `darwin_call` onto its in-memory calls (`apps/worker/src/darwin/forecasts.ts`). It reads a service once when it first appears, then again each time its `darwin_service.updated_at` moves. The first batch after a start reads every live service (about 0.2 s for 4,400); after that a batch reads the couple of hundred services Darwin touched in the last 10 s or so (about 10 ms).
- **Rule.** A train with no fresh TD berth that has departed A (TRUST) runs towards its next timing point at the pace Darwin forecasts for its next public stop, instead of the booked pace. No usable forecast ("Delayed", cancelled stop, none, or a pace outside 0.5 to 4 times booked) falls back to `trust_interp`. TD keeps priority, and a train standing at a station stays `trust_at`. The label is "estimated" either way.
- **Local file.** `train_position` gains `run_ms` (added on open, like the other added columns), so the web app's local SQLite mode glides `darwin_interp` trains at Darwin's pace too. Supabase already had `run_ms` and allows `darwin_interp`: no migration.
- **Comparing on a copy.** `node apps/worker/src/cli/darwin-interp-compare.ts <copy.sqlite> [later-copy.sqlite]` restores the live state from a copy of `data/gbtt.sqlite` (copy the `-wal` file with it), places every estimated train with and without Darwin and prints how many switch and by how much. Given a second copy taken 15 to 30 min later, it also compares each switched train's predicted arrival at its next stop with the actual one. It writes to the copy; never point it at the live file.

### Stats

The 60 s `stats` line and the heartbeat gain `darwin_interp` (trains placed by a Darwin forecast, next to `td_berth`, `trust_interp` and `trust_at`) and `darwin_interp_pct`, the share of interpolated trains (`darwin_interp` + `trust_interp`) that Darwin timed. With Darwin flowing in a busy hour expect `darwin_interp_pct` around 85 (86 to 88 on the 18 Nov evening copies). `darwin.forecast_errors` counts batches where reading the Darwin tables failed (a busy lock); positions carry on with the times already held.

### Deploying it (operator)

1. No Supabase migration. `git pull --ff-only`, `npm ci --registry=https://registry.npmjs.org/`, `npm run service -- restart`.
2. In the log: `worker starting` with `"darwin":true`, `live state restored from SQLite`, then the usual `darwin consumer joined group`. No `position batch failed`, and no `slow position batch` after the first.
3. On the next `stats` line: `darwin_interp` above 0 and `darwin_interp_pct` well above 50 within a minute or two of the start (the first batch already has every train's stored forecasts); `trust_interp` drops by about as much; `td_berth` and `trust_at` unchanged; `darwin.forecast_errors` absent or 0.
4. In Supabase: `select method, count(*) from public.train_position group by 1;` lists `darwin_interp`.
