# Build plan

Status: reviewed 15 Nov 2026 (decisions taken; M1 kept fully local, Supabase moved to M2). Requirements: [brief.md](brief.md). Design: [design.md](design.md). Done criteria: [acceptance-tests.md](acceptance-tests.md).

Each task below is meant to be **one PR** into a feature branch. Nothing is pushed to `main`, and nothing is deployed publicly, without the maintainer's OK (brief). Task IDs are `M<milestone>-T<n>`. "Deps" lists the tasks that must be merged first. "ACs" lists the acceptance criteria the task contributes to.

**How this differs from the brief's milestones.** The brief's spike included ingesting Darwin. Darwin access through the Rail Data Marketplace is still pending, so M1 uses Network Rail feeds only, and Darwin moves to its own milestone (M3). v1 is done when M2 and M3 are both accepted. The brief's other milestone content is unchanged; see [acceptance-tests.md → Milestone overview](acceptance-tests.md#milestone-overview).

---

## Blocked on data access

Updated 15 Nov 2026. Everything in M1 can now be built and tested on hand-made fixtures. Running it against real data needs one step that **only the account holder can do**. Agents must not sign up, log in or handle the credential values.

### A. Network Rail Open Data — needed for M1

1. **The NROD account already exists** (`publicdatafeeds.networkrail.co.uk`).
2. **There is no per-feed subscription step.** The current platform grants every account global access to all feeds: MOVEMENT/TRUST, TD, VSTP, SCHEDULE, CORPUS, SMART and the rest. M1 uses:

   | Feed | Choice | STOMP topic / file | Why M1 needs it |
   | --- | --- | --- | --- |
   | **Train Movements (TRUST)** | All TOCs | `TRAIN_MVT_ALL_TOC` | Activations (identity), movements (last report, delay), cancellations, termination |
   | **TD (Train Describer)** | All signalling areas (Q7, decided 15 Nov 2026) | `TD_ALL_SIG_AREA` | Berth steps: the freshest position signal |
   | **VSTP** | All | `VSTP_ALL` | Same-day schedules, so those activations resolve |
   | **SCHEDULE** | Daily full extract, all TOCs (JSON), plus daily updates | HTTP download | Service identity, origin/destination, calling points, run times for interpolation |
   | **CORPUS**, **SMART** | Reference | HTTP download | Location codes; berth → location mapping |

3. **No account needed** (the worker downloads these; licences to be confirmed in M1-T4): **NaPTAN** rail references (DfT, OGL v3), **BPLAN** (Network Rail public download, placed by hand under `data/raw/`), **OpenStreetMap GB extract** (for example from Geofabrik, ODbL).
4. **Not needed for M1:** RTPPM, TSR, per-TOC movement topics, regional TD topics, and anything from the Rail Data Marketplace.
5. **Remaining blocker for live data: the account holder types `NR_USERNAME` and `NR_PASSWORD` into the git-ignored `.env` at the repo root** (directly, so the values are never shown to an agent). `scripts/check-env.sh` shows SET/MISSING per key without printing values. `.gitignore` and `.env.example` are already in place.

### B. Supabase — needed from M2 (not used in M1)

6. **Done:** a free Supabase project exists (London `eu-west-2`, Free plan, no billing). `SUPABASE_URL` is in `.env`. M1 keeps everything in local SQLite (decided 15 Nov 2026); the schema, publisher and remaining Supabase keys are M2 work (M2-T0). The operator adds the anon key and worker DB credentials to the git-ignored env files before M2-T0.

### C. Darwin via Rail Data Marketplace — needed for M3 (pending approval)

7. RDM registration has been submitted and is **pending approval**. When it is approved, request: **Darwin Push Port** (Kafka) and **Darwin Timetable files**. Later and optional: **Passenger Train Allocation and Consist**, **NR Track Model**. Check each product's licence and redistribution terms, and the logo rules (design Q11).
8. M3 cannot start until this is approved. M1 and M2 do not depend on it.

### D. Decisions

All open decisions in design §11 (Q1–Q15, Q18) were taken on 15 Nov 2026, using the proposed defaults. Notably: Q1 grace = 30 min; Q2 hard cap = min(scheduled arrival + 3 h, created + 24 h); Q7 national TD; Q8 Wessex/SWR pilot area; Q9 MapLibre + OpenFreeMap (no key); Q12 Supabase London, used from M2; Q13 laptop always-on; Q14 keep the repo private. The spike report (M1-T14) still reports whether the 30 min grace period looks right.

---

## M1 — A small test that shows live trains on a map (Network Rail only)

Goal: prove feed access, identity matching and positioning, and see live trains on a local map. **Fully local: no Supabase in M1** — reference data, schedules and positions live in a local SQLite file under `data/` (`node:sqlite`), and the local map page reads it through `/api/snapshot`. The output is a working local spike plus `docs/spike-report.md` with measurements and a re-estimate.

| ID | Task (one PR each) | Deps | ACs |
| --- | --- | --- | --- |
| M1-T0 | **(Account holder)** Enter `NR_USERNAME` / `NR_PASSWORD` into `.env` (step A5). Account, feed access and decisions are done | — | — |
| M1-T1 | **Repo hygiene:** `.gitignore` (`.env*` except `.env.example`, `data/`, `recordings/`, logs), `.env.example` with names only, `check:secrets` script (gitleaks if installed, otherwise a built-in scanner over tracked files and history; tracked-env check; `--logs` mode), pre-commit hook, `NOTICE` with attribution texts (placeholders until verified) | — | M1-AC1, M1-AC17 |
| M1-T2 | **Scaffold:** npm workspaces `apps/web` (Next.js), `apps/worker` (Node/TS), `packages/shared` (types, codes); lint, typecheck, `npm test`; a "no Darwin deps" test | T1 | M1-AC2 |
| M1-T3 | **Local SQLite schema v0** (`node:sqlite`, under `data/`): `location`, `service`, `service_call`, `train_position`, `worker_heartbeat`, plus the worker-only reference and schedule tables. *(The Supabase schema moved to M2-T0.)* | T2 | M1-AC15 (partial) |
| M1-T4 | **Reference loader:** CORPUS, SMART, NaPTAN, BPLAN into local SQLite. TIPLOC→coordinate table; `location` table in local SQLite; coverage report; confirm licences of NaPTAN and BPLAN | T2, T3, T0 | M1-AC6 |
| M1-T5 | **SCHEDULE store:** download plus daily update, parse JSON into SQLite, STP precedence, run-date logic, passenger filter; unit tests from fixtures | T2, T0 | M1-AC7, M1-AC11 |
| M1-T6 | **STOMP client:** connect, durable subscriptions, heartbeats, reconnect with backoff, per-topic counters, redacted logging, optional raw recorder (local, 24 h, git-ignored); sanitised fixture extraction script | T2, T0 | M1-AC3, M1-AC4, M1-AC16, M1-AC17 |
| M1-T7 | **Parsers:** TD C-class and TRUST 0001–0008 into typed events; malformed-message handling | T6 | M1-AC5 |
| M1-T8 | **TRUST processor:** activation → `service_id` (via T5), materialise `service` + `service_call` (local SQLite), movements → actuals and delay, cancel, reinstate, change of identity/origin/location; VSTP merged into the store | T5, T7, T3 | M1-AC7 |
| M1-T9 | **TD identity matcher:** candidate selection via SMART area→STANOX, time-margin rule, berth-to-berth following, ambiguity metrics, false-match check against TRUST | T4, T8 | M1-AC8 |
| M1-T10 | **Geometry build (offline script):** OSM GB extract → `rail-lines.geojson`, `stations.geojson`; TIPLOC snapping; path cache between timing points | T4 | M1-AC9, M1-AC12 |
| M1-T11 | **Position engine + publisher:** TD placement, TRUST interpolation with clamp and hold, fallback, bearing, position text, staleness; 5 s batched write to the local `train_position` table; heartbeat every 60 s | T8, T9, T10 | M1-AC12, M1-AC13, M1-AC15 |
| M1-T12 | **Local map page:** MapLibre dark basemap (OpenFreeMap, no key), lines and station dots, directional markers from a 10 s snapshot poll, hover/tap label (live/estimated, age), paused banner, attribution footer | T10, T11 | M1-AC9, M1-AC10, M1-AC13, M1-AC14 |
| M1-T13 | **launchd setup for the worker** (user agent, `caffeinate`, log rotation) and a short runbook (setup, start, stop, smoke test). Restoring a paused Supabase project is added in M2 | T11 | M1-AC15, M1-AC16 |
| M1-T14 | **24 h soak run + spike report:** collect evidence for every M1 AC, measured volumes, match rates, DB size, TRUST lag, re-estimate M2–M4, confirm or challenge the decided 30 min grace period (Q1) | T12, T13 | M1-AC18 (+ evidence for all) |
| M1-T15 | **Shareable demo prototype** (added 15 Nov 2026, while credentials are pending): `DATA_MODE=mock` demo timetable (stateless web path for Vercel + worker replay through the real pipeline), train card, station/headcode search, demo share links with accelerated expiry, phone bottom sheet, Vercel-ready build (not deployed). See [runbook.md](runbook.md) | T2 | M1-AC9/AC10/AC13/AC14 (demo screenshots); M2 previews of M2-AC3/AC4/AC6–AC8/AC16 |

Critical path for live evidence: T0 → T14. T1–T13 are built and tested on fixtures without credentials (`npm run demo:fixtures` shows the map without them). T10 needs only the public OSM extract, plus NaPTAN for snapping; in M1 the basemap's railway layer stands in until the full extract is processed.

---

## M2 — v1 web app on Network Rail data

| ID | Task (one PR each) | Deps | ACs |
| --- | --- | --- | --- |
| M2-T0 | **Supabase schema v0 + publisher** (moved from M1-T3 on 15 Nov 2026): SQL migrations for `location`, `service`, `service_call`, `train_position`, `worker_heartbeat`, RLS policies and the `freshness` view; local test DB for integration tests; the worker upserts `location`, today's services and positions to Supabase and writes the heartbeat; runbook for restoring a paused project | M1 | M2-AC21 |
| M2-T1 | **Snapshot API** on Supabase (`/api/snapshot`, CDN cache headers) and tile keys in `train_position`; national view polling | T0 | M2-AC15 |
| M2-T2 | **Realtime publishing:** Presence `viewers` channel, presence-gated `tile:` and `svc:` broadcasts, 5 s batching, message counter and throttle | M1 | M2-AC12, M2-AC13, M2-AC14 |
| M2-T3 | **Client live layer:** subscribe to the covering tiles at zoom 9 or closer, apply deltas, marker animation along the line, reduced-motion | T1, T2 | M2-AC1, M2-AC14, M2-AC19 |
| M2-T4 | **Train card (Network Rail data):** all M2-AC3 states; opened from a marker | T3 | M2-AC2, M2-AC3 |
| M2-T5 | **Search:** stations (pg_trgm on name, exact CRS) with a departure list; trains by headcode or by origin/destination/time; duplicate-headcode chooser | M1 | M2-AC4, M2-AC5 |
| M2-T6 | **Share DB layer:** `share` table, `create_share` / `resolve_share` / `revoke_share` RPCs, caps, RLS, pg_cron expiry (every minute) and retention jobs. Needs Q1–Q6 decided | M1 | M2-AC9, M2-AC10, M2-AC11 |
| M2-T7 | **End-of-journey detection in the worker:** arrival/termination/cancel/reinstate → `ended_at`, `delete_after` | T6 | M2-AC7, M2-AC10 |
| M2-T8 | **Share UI:** share button (Web Share API / copy), fragment-token viewer page, read-only scoped view (Q15), grace-window final state, ended page, headers (`no-referrer`, `noindex`), generic link preview | T4, T6 | M2-AC6, M2-AC7, M2-AC8, M2-AC9 |
| M2-T9 | **Mobile layout + accessibility pass:** 390×844 layouts, thumb-reach controls, accessible train list, axe scan, status badges not colour-only | T4, T5, T8 | M2-AC16, M2-AC19 |
| M2-T10 | **Attribution and about sheet** (Network Rail phase), no logo assets, "unofficial" line | T3 | M2-AC18 |
| M2-T11 | **E2E suite:** Playwright projects (desktop, mobile, throttled 4G) against a seeded test DB | T3–T10 | all M2 automated proofs |
| M2-T12 | **Vercel preview deploy** (the maintainer connects the repo and sets the env; anon key only). **Production deploy only with the maintainer's OK** | T11, Q14 | M2-AC20, M2-AC15 |
| M2-T13 | **1-week personal-use run + M2 evidence**; Realtime/DB usage check; decide Q10 if Darwin is still pending | T12 | M2-AC13, all |

---

## M3 — Darwin enrichment (blocked: RDM approval pending)

| ID | Task | Deps | ACs |
| --- | --- | --- | --- |
| M3-T0 | **(Account holder)** RDM approval; subscribe to Darwin Push Port + Timetable; credentials into the worker env; Q11 logo rules | RDM approval | — |
| M3-T1 | Kafka consumer for Push Port (reconnect, offsets, metrics); Timetable/reference file loader | M3-T0, M1 | M3-AC7 |
| M3-T2 | RID ↔ `service_id` join via `uid` + `ssd`; add `darwin_rid` | T1 | M3-AC1 |
| M3-T3 | Merge Darwin forecasts, platforms, cancellations and reasons into `service_call` / `service`; card and departures use them | T2, M2 | M3-AC2, M3-AC3, M3-AC4 |
| M3-T4 | `darwin_interp` position method | T3 | M3-AC6 |
| M3-T5 | National Rail plain-text credit; update attribution tests | T3 | M3-AC5 |

---

## M4 — Harden the worker and positions

| ID | Task | Deps | ACs |
| --- | --- | --- | --- |
| M4-T0 | **(Maintainer)** Decide whether and how to secure a cloud server (Q18). **No work on the cloud server before the maintainer's explicit OK** | M2 accepted | — |
| M4-T1 | Containerise or package the worker for Linux; deploy with env-held credentials; outbound-only firewall rules | M4-T0 | M4-AC1 |
| M4-T2 | Berth-level mapping: learn berth→segment positions from observed TD/TRUST sequences; optional manual fixes; research OSM signal-reference matching | M1 | M4-AC2 |
| M4-T3 | Usage monitoring: weekly report of DB size, Realtime messages and heartbeat gaps; alert thresholds | M2 | M4-AC3, M4-AC4 |
| M4-T4 | Optional: Realtime Authorization (private channels) | M2 | — |

## M5 — Later, only if wanted

Per the brief: train-unit pictures from the Allocation feed, saved commutes, a native app, then accounts, Passport and Friends. These are not planned or estimated now.
