# Acceptance tests

Status: reviewed 15 Nov 2026 (M1 kept fully local; Supabase checks moved to M2). Requirements: [brief.md](brief.md). Design: [design.md](design.md). Tasks: [plan.md](plan.md).

Every criterion has an ID (`M<milestone>-AC<n>`) and a **proof** of one of three kinds:

- **Automated** — a test in the repo that runs with `npm test` (unit or integration) or Playwright (end-to-end). It runs against recorded, sanitised fixtures unless stated otherwise.
- **Screenshot** — a PNG saved under `docs/evidence/<milestone>/`, taken on the stated viewport and named after the AC ID.
- **Log excerpt** — worker log lines or SQL output pasted into the milestone's evidence file (`docs/evidence/<milestone>/README.md`), with timestamps, **after secrets and share tokens have been removed**.

Thresholds marked *(proposed)* are targets, not measurements. As the brief allows, they can be tightened or relaxed after the M1 spike, with the maintainer's agreement.

## Milestone overview

| Milestone | Name | Data | Relationship to brief milestones |
| --- | --- | --- | --- |
| **M1** | A small test that shows live trains on a map | **Network Rail feeds only** | The brief's milestone 1 ("Spike"), minus Darwin, which is pending |
| **M2** | v1 web app on Network Rail data | Network Rail | The brief's milestone 2, except the Darwin-dependent parts |
| **M3** | Darwin enrichment (when RDM access is approved) | + Darwin | Completes brief milestone 2. **v1 is done when M2 and M3 are both accepted** |
| **M4** | Harden the worker and positions | as above | The brief's milestone 3 |
| M5 | Later, only if wanted | — | The brief's milestone 4. No acceptance criteria yet |

## Mapping of the brief's acceptance tests

The brief's tests are kept verbatim in [brief.md § Acceptance tests](brief.md#acceptance-tests). They map to milestones as follows:

| Brief test | Fully proven in | Partial evidence earlier | Note |
| --- | --- | --- | --- |
| MAP-1 | M2 (M2-AC1) | M1-AC9 (local, M1 geometry) | |
| MAP-2 | M2 (M2-AC2) | M1-AC10 (tooltip, not the full card) | |
| CARD-1 | **M3** (M3-AC2) | M2-AC3 (card from Network Rail data) | Requires Darwin by definition |
| SEARCH-1 | M2 (M2-AC4) | — | Expected times are TRUST-derived until M3 (M3-AC4) |
| SEARCH-2 | M2 (M2-AC5) | — | |
| SHARE-1 | M2 (M2-AC6) | — | |
| SHARE-2 | M2 (M2-AC7) | — | Uses the grace period decided in Q1 |
| SHARE-3 | M2 (M2-AC8) | — | |
| FRESH-1 (proposed) | M2 (M2-AC14) | M1-AC10 (age shown) | |
| LOAD-1 (proposed) | M2 (M2-AC15) | — | |
| POS-1 (proposed) | **M4** (M4-AC2) | M1-AC12, M2-AC17 (SMART-location level) | Needs berth-level coordinates, see design §4.2 |
| PHONE-1 | M2 (M2-AC16) | — | |
| ATTR-1 | **M3** (M3-AC5) | M1-AC14, M2-AC18 (Network Rail / OSM credits, no logos, not official) | Its National Rail credit applies once Darwin data is shown (design Q10) |
| A11Y-1 | M2 (M2-AC19) | — | |

---

## M1 — A small test that shows live trains on a map (Network Rail only)

Scope: the worker runs locally on a laptop, ingests NROD TD + TRUST + VSTP + SCHEDULE + reference data, and writes reference data, schedules and positions to a **local SQLite file** under the git-ignored `data/` directory (built-in `node:sqlite`). **M1 uses no Supabase** (decided 15 Nov 2026; Supabase is wired up in M2). A **local** web page (`next dev` on localhost, no deploy) reads that file through a local `/api/snapshot` route, polled every 10 s, and shows live trains on a GB map. Realtime comes in M2. **No Darwin or Rail Data Marketplace code, config or credentials.**

| ID | Criterion | Proof |
| --- | --- | --- |
| M1-AC1 | **Secrets hygiene.** `.gitignore` excludes `.env*` (except `.env.example`), the worker data directory and raw recordings. `.env.example` contains variable names only. A secret scan over the whole git history finds nothing. | **Automated:** `npm run check:secrets` (gitleaks over history when installed, otherwise the built-in Node scanner over tracked files and the whole history, plus a check that no `.env` file is tracked) passes; the output is pasted as a log excerpt in evidence |
| M1-AC2 | **Network Rail only.** The repo has no Kafka/RDM/Darwin client dependency or env variable, and the worker starts with only NROD settings (no Supabase settings in M1). | **Automated:** a test asserts that no `darwin`/`kafka`/`rdm` dependency is in any `package.json` and that the config schema has no such keys |
| M1-AC3 | **Feed connection.** The worker connects to NROD STOMP and subscribes to `TD_ALL_SIG_AREA` (or the regional topics chosen in Q7), `TRAIN_MVT_ALL_TOC` and `VSTP_ALL`. It receives messages continuously for 30 min (no minute with zero TD or TRUST messages during 07:00–22:00). | **Log excerpt:** 30 consecutive per-minute counters per topic |
| M1-AC4 | **Reconnect.** After the network is dropped (Wi-Fi off for 2 min), the worker reconnects within 60 s of the network returning, resubscribes, and resumes counts. It does not crash or create duplicate connections. | **Log excerpt:** disconnect, backoff attempts, reconnect, resumed counters |
| M1-AC5 | **Parsers.** TD `CA`/`CB`/`CC`/`CT` and TRUST `0001`/`0002`/`0003`/`0005`/`0006`/`0007` messages are parsed into typed events. Malformed messages are counted and skipped, never thrown. | **Automated:** unit tests over sanitised recorded fixtures, including one malformed message per type |
| M1-AC6 | **Reference data.** CORPUS, SMART, NaPTAN and BPLAN are loaded into the local store. At least 98% of GB passenger stations (NaPTAN rail stations with a CRS) have coordinates and a TIPLOC *(proposed)*. The `location` table in the local SQLite store is populated (the Supabase copy is M2-AC21). | **Automated:** a loader test on fixture files. **Log excerpt:** live load counts and coverage percentage |
| M1-AC7 | **Schedule and identity (TRUST).** SCHEDULE is loaded with STP precedence. On fixtures, a permanent schedule plus an overlay plus a cancellation for the same UID resolve to the right variant for each run date, and the run date is derived from the origin departure, not the schedule start date. Live: at least 98% of passenger activations in a 1-hour weekday sample resolve to exactly one schedule *(proposed)*. | **Automated:** unit tests for STP and run-date cases. **Log excerpt:** live resolution rate |
| M1-AC8 | **Identity (TD → service).** On fixtures, the matcher matches a unique headcode, rejects an ambiguous duplicate headcode (two services with the same headcode in different parts of the country, or in the same area at different times), and follows a train berth to berth. Live: in the pilot TD area (Q8), at least 90% of headcode-like berth steps for passenger trains are matched to a single service. When checked against the next TRUST report at a SMART-mapped location, at most 2% of matches are false *(proposed)*. | **Automated:** matcher unit tests. **Log excerpt:** live match, ambiguous, unmapped and false-match rates over 1 hour on a weekday |
| M1-AC9 | **Live trains on a map.** With the worker running at a weekday peak, the local map page shows GB passenger rail lines (from OSM geometry) on a dark basemap, station dots, and running passenger trains as **directional markers** nationwide. At least 500 markers are visible nationally at 08:00–09:00 on a weekday *(proposed)*. Two screenshots of the same area taken 60 s apart show markers moving along the lines. | **Screenshot:** two (T and T+60 s), desktop 1440×900 plus one at 390×844. **Log excerpt:** count of trains positioned by method at the same time |
| M1-AC10 | **Marker information.** Hovering or tapping a marker shows a label with headcode, operator name (text), origin → destination, **live** or **estimated**, position in words, and "last report n min ago". | **Screenshot** of a TD-placed train (live) and of an interpolated train (estimated) |
| M1-AC11 | **Passenger filter.** Freight, empty coaching stock, light engines and bus or ship schedules never appear on the map. | **Automated:** filter unit tests per CIF category and headcode class. **Log excerpt:** counts of filtered activations by reason |
| M1-AC12 | **Positions are plausible.** Interpolated positions lie within 200 m of OSM rail geometry. They never pass a timing point that has not been reported (clamp at 90%). A train standing at a station is placed at that station. In a spot check of 20 live trains in the pilot area, each marker is between the last reported and the next scheduled timing point. | **Automated:** position-engine tests on fixtures. **Log excerpt:** spot-check table (headcode, method, last report, next point, marker position description) |
| M1-AC13 | **Staleness.** A train with no real report for over 10 min is shown faded with its age. Over 30 min, terminated or cancelled trains are removed. If the worker heartbeat is older than 2 min, the page shows "Live data paused". | **Automated:** state-logic unit tests. **Screenshot** of the paused banner (worker stopped) |
| M1-AC14 | **Attribution on the M1 page.** The page shows the Network Rail licence attribution, "© OpenStreetMap contributors", the NaPTAN OGL statement and "Unofficial personal project". It shows **no** Network Rail, National Rail or operator logos. | **Screenshot** |
| M1-AC15 | **Local budget.** After a continuous 24 h run: the local SQLite file stays under 1 GB *(proposed)* and its size is recorded (input for the M2 Supabase budget), the worker makes **no** Supabase connections, the batched position write interval is 5 s or more, and the heartbeat is updated every 60 s or less. | **Automated:** writer tests (batch interval, heartbeat interval) and a test that the worker config has no Supabase keys. **Log excerpt:** `ls -l data/` size, heartbeat timestamps, and `lsof -i -a -p <worker pid>` showing only the Network Rail STOMP connection |
| M1-AC16 | **Worker is outbound-only.** While the worker is running on the laptop, it has no listening TCP ports. | **Log excerpt:** `lsof -iTCP -sTCP:LISTEN -a -p <worker pid>` returns nothing |
| M1-AC17 | **No secrets in logs.** Worker logs from the 24 h run contain no NROD password, DB URL or Supabase keys. | **Automated:** `npm run check:secrets -- --logs` scans the log directory for configured secret values and known patterns. The output is pasted as a log excerpt |
| M1-AC18 | **Spike report.** `docs/spike-report.md` records the measured feed volumes, match and ambiguity rates, coverage of positions by method, DB size per day, observed TRUST lag, a re-estimate of M2–M4, and whether the decided 30 min share grace period (Q1) still looks right. | **Log excerpt:** the report's tables are built from the evidence logs above and cite them |

### M1 demo prototype (mock data, added 15 Nov 2026)

These do not replace the live M1 proofs above; they let anyone review the product with simulated data.

| ID | Criterion | Proof |
| --- | --- | --- |
| M1-D1 | **Deterministic demo.** In mock mode the snapshot for a given time is always the same, trains move over time on their routes, and at any time there are live, estimated, delayed and stale (faded) trains plus a recent cancellation across SWR, LNER, Avanti, GWR and ScotRail. | **Automated:** `packages/shared/src/mock/mock.test.ts` |
| M1-D2 | **Same engine end to end.** The worker's mock feed (VSTP/TRUST/TD messages through the real parsers, store, processor and matcher) resolves every activation, matches TD steps without ambiguity or false matches, and agrees with the stateless web engine. | **Automated:** `apps/worker/src/mock/feed.test.ts` |
| M1-D3 | **Demo share links.** A link to a running train shows only that train and its card; after arrival it shows the final state for 30 min, then "This journey has ended"; malformed or unknown tokens show the same ended page; an accelerated expiry works. | **Automated:** `packages/shared/src/share.test.ts`, `apps/web/lib/share-logic.test.ts` |
| M1-D4 | **Labelled and phone-friendly.** "Demo data — not live" is visible; at 390×844 the card is a bottom sheet, controls are at least 44 px, no horizontal scrolling. `npm run build` passes for a Vercel preview without secrets. | **Screenshot** at 1440×900 and 390×844; build output |

---

## M2 — v1 web app on Network Rail data

Scope: everything in brief v1 that does not need Darwin. Supabase (schema, RLS, publisher; moved from M1 on 15 Nov 2026), Realtime, card, search, share links, mobile layout, attribution, accessibility. Deployed to a **Vercel preview** (a production deploy needs the maintainer's OK). The worker is still on the laptop.

| ID | Criterion (brief test) | Proof |
| --- | --- | --- |
| M2-AC1 | **MAP-1.** Given the app is open and the worker is connected, when the user views a GB area with running passenger trains, those trains appear as directional markers on the line geometry, with station dots. | **Automated:** Playwright against a seeded test database (markers rendered for seeded positions). **Screenshot** on the preview deploy with live data |
| M2-AC2 | **MAP-2.** Tapping or selecting a marker opens the train card for that service. | **Automated:** Playwright (click, then a card with the matching headcode) |
| M2-AC3 | **Card (Network Rail data).** The card shows headcode, service type, operator name (text), origin and destination with scheduled and expected times (scheduled struck through when different), a delay badge, cancelled or part-cancelled state, journey progress along calling points, platform where known, position in words, freshness (live or estimated, age), and the "times from Network Rail train movements" note. | **Automated:** component tests with fixture services (on time, late, cancelled, part-cancelled). **Screenshot** of each state |
| M2-AC4 | **SEARCH-1.** Searching a station by name or CRS (for example "York" or "YRK") and picking it shows a live departure list (scheduled, expected, platform, destination, cancelled) from `service_call`. | **Automated:** Playwright + an API test for the departures query |
| M2-AC5 | **SEARCH-2.** Searching by headcode, or by origin, destination and time, and picking a result opens the matching card. If a headcode is duplicated, the user is shown the candidates. | **Automated:** Playwright + query tests including the duplicate-headcode case |
| M2-AC6 | **SHARE-1.** On a running train, with no account, "Share" produces a link. Opening it in a fresh browser profile (no cookies, no install) shows a read-only live map and card for that train. | **Automated:** Playwright with two browser contexts. **Screenshot** on an iPhone-sized viewport |
| M2-AC7 | **SHARE-2.** When the journey has arrived at its destination (or at the chosen alighting stop, per Q3) and the grace period (Q1) has passed, opening the link shows the "This journey has ended" page with no location, and the `share` row no longer exists. | **Automated:** integration test with a simulated TRUST arrival and a clock advance; it asserts the page content and that the row has been deleted within 1 min of expiry (pg_cron job run) |
| M2-AC8 | **SHARE-3.** A live share view is centred on that train, shows only that journey's card, offers no search or share actions, and needs no account to create or open. | **Automated:** Playwright assertions on the viewer page |
| M2-AC9 | **Share token security.** Tokens are 256-bit random. Only `sha256(token)` is stored. The token is in the URL fragment, so it never appears in a request path, query string or `Referer`. `/s` sends `Referrer-Policy: no-referrer` and `X-Robots-Tag: noindex`. A link-preview fetch of `/s` returns no train data. | **Automated:** RPC tests (stored value ≠ token, length), Playwright network capture (no request contains the token), header test |
| M2-AC10 | **Share expiry, all triggers.** Each of the following makes `resolve_share` return null at the right time: arrival + grace; terminated short + grace; cancellation + grace (and a reinstatement before expiry restores the share); hard maximum (no feed events at all, as when the worker is down); revoke (if Q5 is accepted). | **Automated:** one integration test per trigger |
| M2-AC11 | **Share access control and caps.** The anon role cannot `SELECT`/`INSERT`/`UPDATE`/`DELETE` on `share` directly. `create_share` refuses terminated or cancelled services and enforces the global caps (Q4). | **Automated:** RLS/RPC tests using the anon key against a local or test database |
| M2-AC12 | **Realtime gating.** The worker publishes only to channels with at least one Presence viewer. With no browser open for 10 minutes, the worker's published-message counter stays at 0. | **Automated:** an integration test with a mocked Realtime client. **Log excerpt:** 10 min of zero publishes with no viewers, then non-zero when a tab opens |
| M2-AC13 | **Realtime budget.** The monthly projection, computed from a 1-week run of normal personal use, is under 50% of 2 M messages, and the throttle engages above the 60% threshold. | **Automated:** throttle unit test. **Log excerpt:** the weekly counter and the Supabase usage figure |
| M2-AC14 | **FRESH-1 (proposed).** A new position applied on the server reaches an open map and card within 10 s, and the card shows the age of the last real report and "estimated" when interpolated. | **Automated:** an end-to-end test that writes a position and measures time to DOM update (up to 10 s). **Log excerpt:** live p95 publish-to-receive latency from the client debug log |
| M2-AC15 | **LOAD-1 (proposed).** On a simulated 4G profile (Playwright/Chrome throttling "Fast 4G"), the trains in the current view appear in under 1.5 s from the cached snapshot, then live updates follow. | **Automated:** Playwright performance test with network throttling on the preview deploy |
| M2-AC16 | **PHONE-1.** On a 390×844 viewport, map, card, search and share view are usable. Primary controls are within thumb reach. There is no horizontal scrolling. | **Screenshot** set (map, card, search, share view, ended page) at 390×844. **Automated:** Playwright mobile project smoke run |
| M2-AC17 | **SMART-level positioning.** For trains with a SMART-mapped berth step in the last 3 min, the marker is placed at that location on the track geometry (labelled live), not interpolated between stations. | **Automated:** position-engine test. **Log excerpt:** share of positioned trains by method, nationally and in the pilot area |
| M2-AC18 | **Attribution (Network Rail phase).** App and share pages show the Network Rail licence attribution, OSM and NaPTAN credits, and "Unofficial personal project, not affiliated with Network Rail or National Rail". No logos. Nothing describes the app as official. | **Screenshot** of app footer/about sheet and share page. **Automated:** a test asserting the attribution text is present and no logo image assets are bundled |
| M2-AC19 | **A11Y-1.** Markers and card have text labels (an accessible list of visible trains alongside the map canvas), status is never colour-only (badge text or icon shape), and animations are off under `prefers-reduced-motion`. | **Automated:** axe-core scan in Playwright + a reduced-motion emulation test. **Screenshot** of the status badges |
| M2-AC20 | **£0 and safe deploy.** Only a Vercel preview deploy exists (no production deploy without the maintainer's OK). No paid add-ons. The Vercel env holds only the Supabase URL and anon key. | **Screenshot** of the Vercel deployments and env settings page (values hidden), taken by the maintainer or with their OK |
| M2-AC21 | **Supabase schema and free-tier budget** (moved from M1-AC6/M1-AC15). The `location` table in Supabase is populated from the local store. After a continuous 24 h run: database size under 150 MB *(proposed)*, the worker holds at most 2 Postgres connections, the batched upsert interval is 5 s or more, and the heartbeat is updated every 60 s or less. | **Automated:** schema/RLS tests against a local or test database. **Log excerpt:** SQL output of `pg_database_size`, `pg_stat_activity` count for the worker role, `location` row count, and heartbeat timestamps |

---

## M3 — Darwin enrichment (blocked until RDM access is approved)

| ID | Criterion (brief test) | Proof |
| --- | --- | --- |
| M3-AC1 | **Darwin identity.** At least 98% of running passenger services in a 1-hour sample join to a Darwin RID via `uid` + `ssd` *(proposed)*. | **Automated:** join unit tests. **Log excerpt:** live join rate |
| M3-AC2 | **CARD-1.** Given a train card for a running service, when Darwin has a schedule, predictions or a cancellation for it, the card shows headcode, origin and destination, scheduled and expected times, delay or cancellation, calling points, position in words and freshness, using Darwin forecasts. | **Automated:** component tests with Darwin fixtures. **Screenshot** of on-time, late and cancelled live examples |
| M3-AC3 | **Reason text and platforms.** Delay and cancellation reasons from Darwin reference data appear on the card. Platform alterations are shown. | **Automated:** fixture tests. **Screenshot** |
| M3-AC4 | **Departures use Darwin forecasts** (SEARCH-1 improved): expected times on the departure list come from Darwin when available. | **Automated:** query/merge tests |
| M3-AC5 | **ATTR-1.** App and share pages credit National Rail in plain text (logo rules per Q11), are not described as official, and show no operator, National Rail or Network Rail logos unless permission is confirmed. | **Screenshot** + automated text check |
| M3-AC6 | **Darwin interpolation fallback.** Where TD is unavailable, interpolation uses Darwin forecast times (`method = darwin_interp`) after disruption. | **Automated:** position-engine test |
| M3-AC7 | **Darwin secrets.** RDM credentials exist only in the worker's git-ignored env file. The secret scan still passes. | **Automated:** `npm run check:secrets` (log excerpt) |

---

## M4 — Harden the worker and positions

| ID | Criterion (brief test) | Proof |
| --- | --- | --- |
| M4-AC1 | **Cloud server move only with OK.** The worker runs on a cloud server **only after** the maintainer has given written OK that it is secured. Until then, this AC is not attempted. After the move, the cloud server has no inbound ports open for the worker, and credentials are held only in its env. | **Log excerpt:** a reference to the maintainer's written OK, `ss -ltnp` output, worker heartbeat from the cloud server |
| M4-AC2 | **POS-1.** For a train with a berth that has a berth-level coordinate, a berth step places the marker on that signal section of the track, not on a straight line between stations. Berth-level coverage in the pilot area is at least 80% of the berths stepped by passenger trains *(proposed)*. | **Automated:** position test. **Log excerpt:** coverage report |
| M4-AC3 | **Free tier holds for 30 days.** Over 30 days: DB under 250 MB, Realtime under 1 M messages, no project pause, no Vercel fair-use warnings. | **Screenshot** of the Supabase and Vercel usage pages. **Log excerpt:** weekly figures |
| M4-AC4 | **Uptime.** The worker heartbeat is fresh (under 2 min) for at least 99% of minutes over 7 days on its host *(proposed)*. | **Log excerpt:** heartbeat-gap report |
