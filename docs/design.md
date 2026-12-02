# GB live train tracker — technical design

Status: reviewed 15 Nov 2026. The proposed default was accepted for every open decision in [§11](#11-risks-and-open-questions) (each is marked "Decided 15 Nov 2026"). Source of requirements: [brief.md](brief.md) (approved). Testable criteria: [acceptance-tests.md](acceptance-tests.md). Work breakdown: [plan.md](plan.md).

This document turns the brief into a buildable design. Where it diverges from or adds to the brief, it says so. Decisions are collected in [§11](#11-risks-and-open-questions); all were taken on 15 Nov 2026.

Statements about third-party feeds are based on the Open Rail Data wiki, the Network Rail and National Rail documents linked in the brief, and general knowledge of these feeds. Items marked *(verify)* must be confirmed at registration or during the M1 spike before anyone relies on them.

---

## 1. Goals and constraints

| Constraint | Consequence for the design |
| --- | --- |
| £0 budget | Vercel Hobby, Supabase free tier, free feeds, free map tiles, worker on hardware the operator already owns. No paid fallbacks anywhere. |
| Personal, non-commercial | Fits Vercel Hobby and the Network Rail / NRE licences. No ads, payments or donations, ever. |
| Streaming feeds need a persistent connection | A separate always-on **feed worker** is required (Vercel and Supabase functions are not always-on). |
| Worker runs on a small always-on server | Outbound connections only, no inbound ports, no public ingest. It runs as a locked-down systemd service on a small Linux cloud server; a Mac under launchd also works. |
| Darwin access is pending | Milestone 1 and the first v1 build use **Network Rail open data only**. Darwin is an enrichment added when Rail Data Marketplace access is approved. |
| Supabase free tier (500 MB DB, 200 Realtime connections, 2 M Realtime messages/month, ~100 msg/s, pause after 7 idle days) | Heavy data (full timetable, raw feeds) stays with the worker, not in Postgres. Realtime is gated to what someone is actually watching. |
| No accounts in v1 | Share links are capability URLs (an unguessable token is the only credential). |

## 2. Architecture

```mermaid
flowchart LR
  subgraph NR["Network Rail Open Data (now)"]
    stomp["STOMP topics<br/>TD_ALL_SIG_AREA<br/>TRAIN_MVT_ALL_TOC<br/>VSTP_ALL"]
    http["HTTP downloads<br/>SCHEDULE (daily)<br/>CORPUS, SMART"]
  end
  subgraph PUB["Public static reference (no account)"]
    naptan["NaPTAN rail stations<br/>(station coordinates)"]
    bplan["BPLAN<br/>(TIPLOC network links)"]
    osm["OpenStreetMap GB extract<br/>(track geometry)"]
  end
  subgraph RDM["Rail Data Marketplace (later, pending approval)"]
    darwin["Darwin Push Port (Kafka)<br/>+ Timetable files"]
  end

  subgraph LAPTOP["Feed worker — always-on laptop (outbound only)"]
    ingest["Feed clients<br/>(STOMP, later Kafka)"]
    store[("Local store<br/>SQLite: schedules,<br/>reference, berth map")]
    engine["Normaliser<br/>identity join + position engine<br/>(in-memory state)"]
    pub["Publisher<br/>batched upserts +<br/>broadcasts to watched channels"]
  end

  subgraph SB["Supabase free tier (London region)"]
    pg[("Postgres<br/>services, calls, positions,<br/>locations, shares")]
    rt["Realtime<br/>private Broadcast"]
    cron["pg_cron<br/>expiry + retention"]
  end

  subgraph VERCEL["Vercel Hobby"]
    web["Next.js web app<br/>map, card, search, share view"]
    static["Static assets<br/>rail-line GeoJSON, station dots"]
  end

  tiles["Free vector basemap<br/>(OSM-based, no key)"]
  traveller(("Traveller<br/>phone browser"))
  friends(("Family and friends<br/>share link"))

  stomp --> ingest
  http --> store
  naptan --> store
  bplan --> store
  darwin -. later .-> ingest
  ingest --> engine
  store --> engine
  engine --> pub
  pub -- "Postgres (pooler, TLS)" --> pg
  pub -- "Broadcast" --> rt
  cron --> pg
  osm -. "offline build step" .-> static
  pg -- "PostgREST / RPC (anon key)" --> web
  rt -- "WebSocket" --> web
  web --> traveller
  web --> friends
  tiles --> web
```

### 2.1 Components

**Feed worker (Node.js + TypeScript, single process).**
- Holds the STOMP connection to Network Rail (later also the Kafka consumer for Darwin).
- Keeps heavy reference data in a local SQLite file under a git-ignored data directory: the full SCHEDULE extract, CORPUS, SMART, BPLAN, NaPTAN and the berth map. None of this goes to Supabase in bulk.
- Keeps live train state in memory (active services, last berth per service, last TRUST event, current delay).
- Every 5 seconds it writes the trains whose state changed in one batched upsert (M1: to the local SQLite file; from M2: to Postgres), and from M2 broadcasts compact deltas on Realtime channels that someone is watching ([§6.4](#64-realtime-design)).
- Writes a heartbeat row every 60 s. This shows freshness in the UI and (from M2) keeps the Supabase project from pausing.
- **Runs on a small Linux cloud server** as a systemd service under its own unprivileged user, with no shell, no extra groups, a 1 GB memory cap and write access only to its data and log folders (`deploy/systemd/`). It makes outbound connections only: STOMP and HTTPS to Network Rail, Kafka to Darwin, and HTTPS and Postgres to Supabase. It opens no listening ports. If the worker stops, the map is not live; the UI says so ([§4.5](#45-freshness-and-staleness)).
- The worker is host-agnostic (env-configured). Milestones 1 to 3 ran it on an always-on machine under launchd (`scripts/worker-service.sh`), which still works for local use.

**Supabase (free tier, one project, London region `eu-west-2` — Q12 decided; Free plan). Used from M2; M1 does not touch it ([§2.2](#22-m1-runs-fully-local)).**
- Postgres holds only what the web app reads plus share records ([§5](#5-data-model)).
- Realtime Broadcast carries live position deltas on private channels that only the worker can send on. Browsers tell the worker which channels have viewers with the `watch_live` RPC (§6.4).
- `pg_cron` runs share expiry and data retention inside the database, so cleanup still happens when the worker is down.
- Row-level security (RLS) is on for every table. The browser uses only the public anon key.

**Web app (Next.js App Router on Vercel Hobby, free `*.vercel.app` address).**
- Map: MapLibre GL JS (BSD licence) with a free OSM-based vector basemap and a pre-built static GeoJSON of GB passenger lines and station dots ([§3.5](#35-static-geometry-and-coordinates)).
- Reads are public data through the read RPCs (PostgREST, anon key), never direct table reads. Share creation and resolution go through `SECURITY DEFINER` RPC functions, so **Vercel never holds the Supabase service-role key or any feed credential**.
- A cached snapshot endpoint (`/api/snapshot?bbox=…`, CDN `s-maxage=10`) gives a fast first paint (LOAD-1) and serves zoomed-out national views without Realtime.
- Preview deploys are fine. A public production deploy needs the maintainer's OK (brief). Milestone 1 runs entirely locally (`next dev` on localhost), so it needs no deploy.

### 2.2 M1 runs fully local

Decided 15 Nov 2026: Milestone 1 uses **no Supabase**. Everything stays on the laptop:

- The worker writes reference data, schedules, the tables of §5 (`location`, `service`, `service_call`, `train_position`, `worker_heartbeat`) and live positions into one local SQLite file under the git-ignored `data/` directory, using Node's built-in `node:sqlite` (no native dependencies). Positions are written in batches every 5 s; the heartbeat every 60 s.
- The local map page (Next.js `next dev`, bound to `127.0.0.1`) reads that file read-only through a local `/api/snapshot` route and polls it every 10 s.
- The worker opens **no** listening ports. The only listening port is the local dev server.
- Supabase (schema, RLS, publisher, Realtime) is wired up in M2 (M2-T0). The local SQLite tables use the same names and columns as §5, so M2 is a publisher change, not a model change.

### 2.3 Demo mode (mock data, shareable prototype)

Added 15 Nov 2026 so the product can be checked before live credentials are in place.

- **`DATA_MODE=mock`** is the web app's default; the worker runs mock only when it is set explicitly (without NR credentials it exits with a config error, and mock seeding refuses a database that holds real reference data). A repeating demo timetable on real routes (SWR London–York/Basingstoke/Southampton/Guildford in the Wessex pilot area, plus LNER, Avanti West Coast, GWR and ScotRail) with a seeded delay profile, TRUST report lag, TD berths in the pilot area only, a cancellation pattern and one service with a reporting gap. Everything is deterministic: the same time always gives the same trains.
- **Web, stateless (works on Vercel):** in mock mode the snapshot, card, search and share APIs compute positions in-process from (timetable, current time) with the same position engine the worker uses. No database, no background process, read-only filesystem.
- **Worker, through the real pipeline:** in mock mode the worker turns the same timetable into recorded-style VSTP, TRUST and TD messages and processes them with the real parsers, schedule store, TRUST processor and TD matcher into local SQLite (`npm run demo:fixtures`).
- The UI is labelled "Demo data — not live" everywhere.
- **Share links in demo mode** use a stateless, unsigned token (`demo.` + base64url of the service id and creation time, optional accelerated expiry for testing). It is not a secret and grants nothing beyond public demo data. Real mode keeps the §7 design: 256-bit random tokens, only `sha256(token)` stored, RPC access, row deleted at expiry.

### 2.4 Why this shape

- **Worker-side state rather than database triggers.** TD can peak at about 6,000 messages a minute nationally. Writing each message to the free database would waste its I/O and storage. The worker coalesces to roughly one write per changed train every 5 s.
- **Local SQLite for schedules.** The full SCHEDULE extract holds hundreds of thousands of schedule records, which on its own would use a large share of the 500 MB budget. Only services running today are put into Postgres.
- **RPCs instead of a service-role key on Vercel.** This keeps the secret count at its minimum. Only the worker holds a privileged database credential.

## 3. Data sources

### 3.1 Phase 1 — Network Rail Open Data (NROD)

Access is through an account at `publicdatafeeds.networkrail.co.uk`. **The project's account already exists.** The current platform grants every account global access to all feeds (MOVEMENT/TRUST, TD, VSTP, SCHEDULE, CORPUS, SMART and the rest); there is **no per-feed subscription step**. Live data uses STOMP on port 61618, logging in with the NROD account credentials. Static files are authenticated HTTP downloads with the same credentials. The only remaining step before live data is entering `NR_USERNAME` / `NR_PASSWORD` into the git-ignored `.env` ([plan.md → Blocked on data access](plan.md#blocked-on-data-access)).

| Feed | Transport / topic | How we use it | What it cannot do |
| --- | --- | --- | --- |
| **TD (Train Describer)**, C-class messages | STOMP `TD_ALL_SIG_AREA` (a regional TD topic is an alternative if volume is a problem) | `CA` berth step, `CB` cancel, `CC` interpose, `CT` heartbeat. We get the berth the headcode moved into, in which TD area, and the timestamp. This is the **freshest position signal** (seconds), used by the position engine where a berth is mapped. S-class (signal state) messages are dropped. | It carries only a 4-character headcode (not unique nationally, and sometimes not a headcode at all). There are no coordinates, no destination or times, and no link to the schedule. Some areas are not covered or describe trains inconsistently. There is no replay after a disconnect. |
| **TRUST (Train Movements)** | STOMP `TRAIN_MVT_ALL_TOC` | `0001` activation (gives `train_uid`, schedule start date, origin, `train_id`). `0002` cancellation, `0003` movement (arrival or departure at a STANOX, actual vs planned time, variation, `next_report_stanox`, platform, `train_terminated`). `0005` reinstatement, `0006` change of origin, `0007` change of identity, `0008` change of location. These give us: **identity** (the `train_id` ↔ schedule link), **last reported at**, **delay**, **terminated or cancelled**, and arrival detection for share expiry. | It reports only at timing points, not continuously. Some locations are manually reported or missing, and reports can lag real events by a minute or more *(verify typical lag in M1)*. There are no passenger-facing forecasts, no platform alterations beyond what is reported, and no reason text in passenger wording. Freight is mixed in and must be filtered. |
| **VSTP** | STOMP `VSTP_ALL` | Late-notice (very short-term) schedules created on the day, in the same shape as SCHEDULE entries. They are merged into the local schedule store so activations for VSTP services still resolve. | Same limits as SCHEDULE. Volume is small. |
| **SCHEDULE** | HTTP: full daily extract (JSON, all TOCs) plus daily update files | Builds the local schedule store: for each `train_uid`, the STP variants (permanent, overlay, new, cancellation), validity dates and days, headcode, operator (ATOC code), train category, and the ordered timing points with scheduled times, platforms and activities (public stop or pass). Used for identity resolution, origin/destination/calling points on the card, search, passenger filtering, and the run times that interpolation needs. | It is the *plan*. It contains no live data. STP precedence has to be applied correctly per run date. Passing points are not all timed to passenger precision. |
| **CORPUS** | HTTP download (reference) | Maps location codes: STANOX ↔ TIPLOC ↔ CRS ↔ NLC ↔ name. TRUST speaks STANOX, schedules speak TIPLOC, and users speak CRS and names. | It has no coordinates, and some entries are duplicated or stale. |
| **SMART** | HTTP download (reference) | Maps TD berth steps to locations: (TD area, from-berth, to-berth) → STANOX, platform, event type (arrive/depart), step type and offset. This is how a berth step becomes "near York". | It has **no coordinates**. It covers mostly berths adjacent to TRUST reporting points, not every berth (brief: "does not cover every berth"). Some entries are wrong or outdated. |
| **BPLAN** | Public download (reference) *(verify licence and location)* | Network links between TIPLOCs (adjacency and distance) and timing links (sectional running times). These provide the path and the distance fractions for interpolation between timing points. Location records may include OS grid references for some TIPLOCs *(verify)*. | It is a planning dataset, not live. Its geometry, where present, is points, not track shape. |
| **NaPTAN rail references** (DfT, OGL) | Public CSV download | Coordinates of every GB passenger station, keyed by TIPLOC and CRS. Used for station dots and as anchor points for positions. | Stations only. Junctions and non-station timing points have no coordinates here (they come from BPLAN, from snapping to OSM, or are interpolated). |
| **OpenStreetMap** (ODbL) | GB extract (e.g. a Geofabrik `.osm.pbf`) processed **offline** | `railway=rail` ways with passenger-relevant usage, used to draw lines and to snap or interpolate positions along real track. | It is not authoritative, and it does not know Network Rail berth or TIPLOC identifiers (except occasional tags). Matching TIPLOCs to OSM nodes is done by proximity. |

Not used in v1: RTPPM, TSR, Network Rail S-class signalling data, Realtime Trains (only an optional prototype shortcut per the brief, and not planned).

### 3.2 Phase 2 — Darwin via Rail Data Marketplace (pending approval)

| Feed | How we will use it | What it cannot do |
| --- | --- | --- |
| **Darwin Push Port** (Kafka on RDM) | Passenger-facing predicted and actual times, platform numbers and alterations, cancellations and part-cancellations **with reason text**, and late schedule changes. Joined to our `service` via `uid` + scheduled start date (`ssd`) → `service_id` ([§4.1](#41-identity)). It powers CARD-1, departure-board accuracy (SEARCH-1), and forecast-based interpolation as a third fallback. | It gives no positions. Forecasts are predictions, not observations. |
| **Darwin Timetable files** | The daily timetable and reference data (including reason-code text and operator names) used with Push Port. | Not live. |
| Allocation and Consist; NR Track Model | Later, only if wanted (brief milestone 4 / risks). | — |

Until Darwin arrives, the train card shows **TRUST-derived** information: expected time = scheduled time + current TRUST delay, a "cancelled" state from TRUST `0002`, and no reason text. It is labelled accordingly ([§4.4](#44-position-in-words-and-labels)). This is why the brief's CARD-1 and the National Rail credit part of ATTR-1 move to milestone M3 in [acceptance-tests.md](acceptance-tests.md).

### 3.3 Passenger filter

A service is shown only if its schedule has a passenger train category (CIF categories such as `OO`, `OL`, `OU`, `XX`, `XC`, `XZ`, `XD`). Buses (`BR`, `BS`), ships, freight, empty coaching stock (`EE` and headcode class 5) and light locomotives (class 0) are excluded. VSTP services use the same rule. Activations whose schedule cannot be resolved are not shown (and are counted in metrics).

### 3.4 Feed resilience

- **STOMP:** client heartbeats (for example 15 s / 15 s). A durable subscription (`client-id` on CONNECT, `activemq.subscriptionName` on SUBSCRIBE) buffers messages through short disconnects *(verify retention window)*. Reconnect uses exponential backoff with jitter, capped at 60 s. Only one connection per client-id.
- **No SLA** (brief). The UI shows a global "live data delayed" banner when the newest heartbeat or feed message is older than 2 minutes.
- **SCHEDULE refresh:** daily at about 02:30 UK time, after Network Rail publishes. If the download fails, keep using yesterday's store and alert in the logs. The UI is unaffected unless failures continue.
- **Raw feed recording:** an opt-in local rolling file of raw messages (24 h, compressed, git-ignored), used to build sanitised test fixtures. Raw feeds are **never** archived in Supabase (brief).

### 3.5 Static geometry and coordinates

An offline build script (run by hand, output committed as a static asset if small enough, otherwise attached to a release):
1. Extract GB `railway=rail` ways (excluding `service=*` sidings and yards, freight-only lines where tagged, and abandoned or disused lines) from the OSM GB extract.
2. Simplify (for example with a Douglas–Peucker tolerance of about 10 m), merge, and output `rail-lines.geojson` (target size under 5 MB gzipped *(measure)*).
3. Output `stations.geojson` from NaPTAN.
4. Build a **TIPLOC → coordinate** table: NaPTAN for stations, then BPLAN grid references where present, then manual fixes. Each TIPLOC is snapped to the nearest OSM rail node within 150 m. Unresolved TIPLOCs are logged.
5. Build a **TIPLOC-pair path cache**: the shortest path on the OSM rail graph between consecutive timing points that appear in today's schedules (computed lazily by the worker and cached in SQLite).

Basemap (Q9, decided 15 Nov 2026): **MapLibre GL JS with OpenFreeMap's hosted OSM-based vector tiles**, which need no API key, for M1–M2. OSM attribution is shown. Self-hosted Protomaps PMTiles is the fallback if the hosted service proves unreliable. OSM's own tile servers are not used (their usage policy discourages app use).

In M1 the rail lines come from the basemap's own railway layer. The offline OSM build (steps 1–5 above, plan M1-T10) is implemented and tested on a small fixture, and is run on the full GB extract later.

## 4. Positioning: how a train gets onto the map

### 4.1 Identity

All data is keyed by **`service_id = <train_uid>:<run_date>`** (for example `C12345:2026-11-15`). It is stable across feeds and joins naturally to Darwin (`uid` + `ssd`).

```mermaid
flowchart LR
  td["TD berth step<br/>area + berth + headcode"] -->|"candidates: active services with<br/>this headcode whose schedule passes<br/>a STANOX served by this TD area<br/>(via SMART), nearest expected time"| svc
  trust["TRUST activation<br/>train_id, train_uid,<br/>schedule start date, origin dep"] -->|"train_uid + run date<br/>+ STP precedence"| svc[("service_id<br/>train_uid:run_date")]
  trustmv["TRUST movement<br/>train_id"] -->|"train_id → service_id<br/>(from activation)"| svc
  darwin["Darwin (later)<br/>rid, uid, ssd"] -.->|"uid + ssd"| svc
```

- **TRUST → service.** An activation carries `train_uid` and the *schedule's* start date, which is **not** the run date. The run date is taken from the origin departure timestamp. The schedule variant is chosen by STP precedence for that run date (cancellation > new/overlay > permanent), cross-checked against the activation's schedule type. From then on, the 10-character TRUST `train_id` maps to the `service_id`. `0007` (change of identity) updates the headcode, and `0006` / `0008` are applied as they arrive.
- **TD → service (the hard part).** A berth step gives (TD area, berth, 4-character description, time). Candidates are active services whose current headcode equals the description **and** whose schedule passes a location that SMART associates with that TD area. If there is exactly one candidate, it matches. If there are several, pick the one whose expected time at that location (scheduled + TRUST delay) is nearest, but only if it is at least 10 minutes closer than the runner-up. Otherwise the step is **ambiguous**: it is not used for positioning, and it is counted. After a match, a train is followed berth to berth within the TD area, so later steps need no rematching unless the description changes. Descriptions that are not headcodes (non-alphanumeric patterns, `0000`, and similar) are ignored.
- **Measured in M1:** the match rate, the ambiguity rate and the false-match rate (checked against TRUST reports at the SMART location). Targets are in M1-AC6.

### 4.2 Position methods (hybrid, as recommended by the brief)

Order of preference for each train, recomputed on each event and at least every 5 s:

1. **TD berth (`method = td_berth`, label "live").** The latest matched berth step is less than 3 minutes old, and the berth maps to a location. With SMART-only mapping, the marker is placed at the SMART location's snapped track point, moved along the path towards the next location in the direction of travel by the SMART offset where one is given. Berths without a SMART entry fall back to method 2. *Honest limit:* SMART tells us the train is "at or near location X", not where the signal is. Until berth-level coordinates exist (M4 berth mapping), a TD placement is accurate to roughly the berth length around a timing point (typically a few hundred metres to around 2 km). POS-1 is therefore only partly met before M4.
2. **TRUST interpolation (`method = trust_interp`, label "estimated").** From the last TRUST departure at A (actual time) towards the next timing point B on the schedule: fraction = elapsed time ÷ scheduled A→B running time, adjusted by the current delay. The marker is placed at that fraction of the path distance (BPLAN or OSM path from the cache). The fraction is **clamped at 0.9** until B is reported, so the marker never overshoots into a station the train has not reached. If B is overdue by more than 3 minutes, the marker holds and the card says "Approaching B, delayed". If the train is standing at a station (an arrival with no departure yet), it is placed at that station.
3. **Darwin forecast interpolation (M3, `method = darwin_interp`, label "estimated").** The same as method 2 but using Darwin's forecast times, which are better after disruption. The anchor is still the last TRUST departure from A. Darwin keeps public calls only, so its time at the next public call K (forecast, or actual if it has one) sets the pace: the booked run time A→B is scaled by (Darwin's time at K − departure from A) ÷ (booked A→K). Clamp, hold and "Approaching B, delayed" work as in method 2, with Darwin's pace; freshness stays the time of the last real report, since a forecast is not an observation. **Precedence (decided 18 Nov 2026):** without a fresh TD berth, `darwin_interp` replaces `trust_interp` whenever Darwin has a usable time at K. It falls back to `trust_interp` when Darwin has none, says "Delayed", K is cancelled, or the implied pace is outside 0.5 to 4 times the booked one (a forecast older than the departure). A train standing at a station stays `trust_at`. On copies of the live database (18 Nov, evening peak) about 87% of `trust_interp` trains switched; the median shift was nil and 90% moved by under 0.7 min of running, because Darwin mostly agrees with scheduled + delay outside disruption. Against TD positions and actual arrivals 20 min later it is a near tie in normal running (mean arrival error 1.41 min against 1.47 min) and better where the two disagree by 2 min or more (p75 error 3.0 against 4.5 min); the evidence is in [evidence/m3/darwin-interp.md](../evidence/m3/darwin-interp.md).
4. **Fallback (`method = trust_at`).** If no path is known, the marker is placed at the last reported location, labelled "at X (last report n min ago)".

Bearing comes from the path tangent at the placed point. The browser animates between successive positions along the line (straight-line tweening over short distances is acceptable). Animation is disabled under `prefers-reduced-motion`.

### 4.3 Honest accuracy limits

- TD-based positions are as good as the berth mapping. National coverage will be **uneven at first** (brief risk). We report per-area mapped-berth coverage in the spike report.
- TRUST interpolation drifts when a train stops at a signal between timing points, and late TRUST reports can make a marker jump forward. Expect errors of several hundred metres to a few kilometres on long runs between timing points.
- Some timing points have no automatic reporting, so a train can show as "estimated" for long stretches.
- Without Darwin, "expected" times are simply scheduled time plus current delay. That is wrong for recovery time, pathing allowances and platform changes.
- If the worker is down, nothing is live. The UI must say so rather than showing frozen markers as live.

### 4.4 Position in words and labels

- "At York" — standing at a station (arrival reported, departure not yet reported, or a TD berth mapped to a platform).
- "Between Egham and Staines" — moving between the last and next public stop (the timing-point names are mapped to the nearest public stops on either side).
- "Approaching Staines, delayed" — interpolation is held.
- Each marker and card shows **live** (TD in the last 3 min) or **estimated** (interpolated), plus "last report n min ago" (FRESH-1).
- Before Darwin, the card shows "Times from Network Rail train movements; expected times are estimates" in small text.
- With Darwin (M3), a train Darwin knows shows Darwin's expected times and platforms, and the small text reads "Expected times and platforms from National Rail Enquiries." A train Darwin does not know keeps the Network Rail note. A platform alteration reads "Plat 4 (changed from 1)"; Darwin's "Delayed" shows as "Delayed" without a time; cancellation and late running reasons show as Darwin's text, never as a bare code.

### 4.5 Freshness and staleness

| Age of last real report | Display |
| --- | --- |
| under 3 min (TD) or under 10 min (TRUST) | normal marker, live or estimated |
| 10–30 min | faded marker, "last report n min ago" |
| over 30 min, or terminated / cancelled | removed from the map. The card stays reachable from search until the end of the run day |
| worker heartbeat older than 2 min | global banner "Live data paused", all markers faded |

## 5. Data model

Supabase Postgres from M2. In M1 the same tables live in the worker's local SQLite file (timestamps as integer milliseconds since the epoch, UTC), see [§2.2](#22-m1-runs-fully-local). All timestamps are `timestamptz`, stored in UTC and displayed in Europe/London.

### 5.1 Tables

```text
location                      -- reference, ~10–15k rows (stations + timing points that have coordinates)
  tiploc        text PK
  stanox        text NULL     -- indexed
  crs           text NULL     -- indexed (unique where not null)
  name          text NOT NULL -- pg_trgm GIN index for search
  lat, lon      double precision NULL
  is_station    boolean

service                       -- one row per service run materialised today; ~20k/day passenger
  service_id    text PK       -- '<train_uid>:<run_date>'
  train_uid     text, run_date date
  headcode      text          -- indexed with run_date
  trust_train_id text NULL    -- unique where not null
  darwin_rid    text NULL     -- M3
  atoc_code     text, operator_name text, train_category text
  origin_tiploc text FK location, destination_tiploc text FK location
  origin_dep    timestamptz,  dest_arr timestamptz   -- scheduled
  status        text          -- scheduled|activated|running|terminated|cancelled|part_cancelled
  delay_min     integer NULL
  last_report_at timestamptz NULL
  updated_at    timestamptz

service_call                  -- public calling points (+ origin/dest) only; ~12/service
  service_id    text FK service ON DELETE CASCADE
  seq           smallint      -- PK (service_id, seq)
  tiploc        text FK location
  platform      text NULL
  arr_sched, dep_sched, arr_expected, dep_expected, arr_actual, dep_actual  timestamptz NULL
  cancelled     boolean default false
  delayed, platform_hidden boolean, platform_live text   -- M3: Darwin "Delayed", hidden and live platform
  -- index (tiploc, dep_sched) for station departure lists

train_position                -- latest position only; one row per running service, ~2–4k rows
  service_id    text PK FK service ON DELETE CASCADE
  lat, lon      double precision
  bearing       smallint
  method        text          -- td_berth|trust_interp|darwin_interp|trust_at
  observed_at   timestamptz   -- time of last REAL report (drives "n min ago")
  computed_at   timestamptz
  tile          text          -- 'z8/x/y', indexed; used for snapshot queries and channel names
  position_text text          -- 'Between Egham and Staines'
  from_tiploc, to_tiploc text NULL
  run_ms        integer NULL  -- trust_interp and darwin_interp: run time from_tiploc to to_tiploc, scheduled or scaled to Darwin's forecast (track glide)

movement_event                -- short-retention debug/evidence log, passenger services only
  id            bigint identity PK
  service_id    text FK service ON DELETE CASCADE
  kind          text          -- activation|arrival|departure|cancel|reinstate|...
  tiploc        text, at timestamptz, planned timestamptz NULL, delay_min int NULL
  received_at   timestamptz
  -- retained 12 hours

share
  token_hash    bytea PK      -- sha256(token); the token itself is never stored
  service_id    text FK service ON DELETE CASCADE
  alight_tiploc text NULL     -- optional "I get off at" stop (Q3)
  created_at    timestamptz
  hard_expires_at timestamptz -- absolute upper bound
  ended_at      timestamptz NULL   -- set when end-of-journey detected
  ended_reason  text NULL          -- arrived|terminated|cancelled
  delete_after  timestamptz NULL   -- ended_at + grace
  revoke_hash   bytea NULL         -- sha256(revoke key), if Q5 accepted

worker_heartbeat
  component     text PK       -- 'feed-worker'
  last_seen     timestamptz
  stats         jsonb         -- msgs/min per feed, match rate, lag; no secrets, no tokens
```

The full schedule store, SMART, BPLAN, the path cache and raw-message recordings live **only in the worker's local SQLite** (git-ignored data directory).

### 5.2 Materialisation and retention

| Data | Written when | Deleted when (pg_cron) |
| --- | --- | --- |
| `service` + `service_call` | At 00:05 for all passenger services running today (so SEARCH-2 can find trains before they run), plus VSTP and activations as they arrive | `run_date < today − 1`, hourly (yesterday's services are kept for services that cross midnight) |
| `train_position` | Batched upsert every 5 s for changed trains | Row deleted when the service terminates, is cancelled, or has had no report for 30 min |
| `movement_event` | On each passenger TRUST event | Older than 12 h, every 15 min |
| `share` | Created by RPC | `now() > delete_after` or `now() > hard_expires_at`, **every minute** |
| `location` | Reference load (weekly, or when the source changes) | Replaced in place |

### 5.3 Free-tier size budget (estimates, to be measured in M1)

| Table | Rows (steady state) | Est. size incl. indexes |
| --- | --- | --- |
| location | ~15k | < 5 MB |
| service | ~40k (2 run days) | ~15 MB |
| service_call | ~500k (2 days × ~20k × ~12) | ~90 MB |
| train_position | ~4k | < 2 MB (high churn; autovacuum matters) |
| movement_event | ~200k (12 h) | ~35 MB |
| share | < 100 | negligible |
| **Total** | | **~150 MB, target ceiling 250 MB (50% of 500 MB)** |

If the measured size is over target, the levers are, in order: materialise a rolling window (services departing in the next 6 h) instead of the whole day, drop `movement_event`, and keep only public stops in `service_call` (already the plan).

### 5.4 Connection budget

- **Worker:** one long-lived Postgres connection via the Supavisor **session pooler** (IPv4). The free tier's direct connection is IPv6-only *(verify)*, and a home network may not have IPv6. Plus one Realtime WebSocket. Target: 2 or fewer connections.
- **Web app:** no direct Postgres connections. It uses PostgREST/RPC over HTTPS with the anon key, so Vercel functions do not consume pooler slots.
- **Browsers:** one Realtime WebSocket per open tab, against a limit of 200 concurrent. Expected peak for personal use is under 10.

### 5.5 Row-level security

| Table | anon (browser) | worker (privileged role) |
| --- | --- | --- |
| location, service, service_call, train_position, darwin_reason | **none** (migration `20261121100000_close_anon_table_reads.sql`). Public rail data comes only through the read RPCs (`SECURITY DEFINER`, fixed `search_path`, bounded answers), so the tables cannot be paged in bulk (docs/security.md) | read/write |
| movement_event, worker_heartbeat, `station` and `freshness` views | none (`snapshot` returns the heartbeat's `last_seen`, `last_feed_at` and `mode`) | read/write |
| share | **none**. Access only through `create_share` / `resolve_share` / `revoke_share` RPCs (`SECURITY DEFINER`, fixed `search_path`) | update `ended_at` |

## 6. Realtime and reads

### 6.1 First paint (LOAD-1)

The map loads the static lines and stations from the Vercel CDN, then calls `/api/snapshot?tile=…` for the visible z8 tiles. That returns compact JSON from `train_position`, with a CDN cache of `s-maxage=10, stale-while-revalidate=20`. Live updates follow.

### 6.2 Zoomed-out national view

There is no Realtime here. The snapshot is re-fetched every 20 s while visible. That costs no Realtime messages and gives national coverage cheaply.

### 6.3 Train card and share view

Initial data comes from `service` + `service_call` + `train_position`, and then the client subscribes to `svc:<service_id>`.

### 6.4 Realtime design

- **Broadcast channels:** `tile:z8/<x>/<y>` (zoom 9 and closer; at most about 6 per client) and `svc:<service_id>` (open card or share view).
- **Gated publishing:** clients announce their joined channels with the `watch_live` RPC (one row per tab, 150 s time to live, renewed every 60 s), and the worker reads the distinct list with `live_watched` every 5 s. The worker publishes **only to channels with at least one viewer**. When nobody is looking, Realtime traffic is zero. *(Changed 19 Nov 2026: this replaced a `viewers` Presence channel, whose every change went to every member, so its messages grew with viewers squared. Announcing over REST costs no Realtime messages.)* This matters because Supabase counts Realtime messages against the 2 M/month quota. If publishes to empty channels also count *(verify in M2)*, publishing every tile every 5 s would cost about 50 M messages a month, far over the cap.
- **Batching:** one message per channel per 5 s at most, containing all changed trains in that tile: `[{id, lat, lon, brg, m, obs, d}]` (a few hundred bytes each).
- **Budget:** one phone watching 4 tiles plus one card ≈ 5 × 12 = 60 messages/min ≈ 3,600/hour. 2 M/month ≈ 550 viewer-hours a month, far above expected personal use. The worker keeps a running counter in `worker_heartbeat.stats` and **throttles to 15 s batches above 1.2 M/month** (alarm at 60%).
- **Rate limit:** at most 6 channels per client and 5 s batches stay well under the free 100 msg/s.

Channel names are guessable. That is acceptable because the payload is public rail data, and nothing on a `svc:` channel says who is watching or why. The private fact ("the sharer is on this train") lives only in the share record, which is never broadcast. The channels are private (Realtime Authorization, 19 Nov 2026): anon may receive on `tile:*` and `svc:*` but not send, so nobody can broadcast fake positions (docs/security.md).

## 7. Share links

### 7.1 Behaviour

1. On a train card, **Share** calls the RPC `create_share(service_id, alight_tiploc?)`.
2. The RPC checks that the service is `activated` or `running` (not terminated or cancelled) and that global caps are respected ([§7.5](#75-abuse-and-privacy)). It generates the token with `gen_random_bytes(32)` (256 bits), stores `sha256(token)`, computes `hard_expires_at`, and returns the token once (plus a revoke key if Q5 is accepted).
3. The link is `https://<app>.vercel.app/s#<token>`. The token is in the **URL fragment**, so it is never sent in HTTP requests. It does not appear in Vercel request logs, in `Referer` headers to the tile provider, or to link-preview bots (iMessage and WhatsApp unfurlers fetch `/s` and get a generic page with no train data).
4. The sharer sends it with the native share sheet (Web Share API) or by copying it.
5. The viewer page reads the fragment and calls `resolve_share(token)`. That returns `{service_id, alight_tiploc, live_until}` if the share is live, or `null` otherwise. The page then shows a **read-only** map centred on that train and its card (SHARE-1, SHARE-3), subscribed to `svc:<service_id>`. There is no search, no other trains' cards, and no share button. Other trains are not shown (Q15, decided 15 Nov 2026: only the shared train plus line geometry).
6. The client re-checks `resolve_share` every 60 s and at `live_until`. When the share is no longer live, it unsubscribes and switches to the ended page.

### 7.2 Definition of "end of journey" (Q1–Q3, decided 15 Nov 2026 as proposed)

The *destination* is `alight_tiploc` if set (the sharer's stop), otherwise the service's scheduled destination.

| Trigger | Detected by | `ended_at` | Link stops working at |
| --- | --- | --- | --- |
| **Arrived** | TRUST `0003` arrival at the destination STANOX, or `train_terminated = true`, or (fallback) a TD berth step into a SMART-mapped platform berth at the destination | arrival time | `ended_at + grace` (**grace = 30 min**, decided 15 Nov 2026) |
| **Terminated short** (service ends before the destination) | `train_terminated` at another location, or TRUST cancellation from a later point | event time | `ended_at + grace` |
| **Cancelled** (whole service, or from before the destination) | TRUST `0002` (and Darwin in M3). A `0005` reinstatement before expiry clears `ended_at` | event time | `ended_at + grace`, so friends see "cancelled" rather than nothing |
| **Hard maximum** (worker down, missed reports) | Clock | — | `hard_expires_at = min(scheduled destination arrival + 3 h, created_at + 24 h)` |

"Live" means `now() < hard_expires_at AND (delete_after IS NULL OR now() < delete_after)`. This is evaluated **at read time** by `resolve_share`, so a link stops showing location exactly at expiry even if cleanup has not run. `pg_cron` deletes the row within 1 minute after that (SHARE-2: "the share record has been deleted"). Deleting a `service` cascades to its shares.

During the grace window the viewer sees the final state: "Arrived at Staines 17:42", "Terminated at York" or "Cancelled", with the last known position. The view stops updating.

### 7.3 After expiry

Because the record is deleted, the app cannot tell an expired link from a mistyped one, and it deliberately does not try. Any token that does not resolve shows the same page:

> **This journey has ended.** Shared train links stop working shortly after the journey finishes. If you were expecting to see a live train, ask the sender for a new link.

It shows no train identity, times or position. No tombstone is kept. (Option: keep a token-hash-only tombstone for 7 days to distinguish "ended" from "invalid". Not recommended; Q6 decided 15 Nov 2026: no tombstone.)

### 7.4 Revocation (Q5, decided 15 Nov 2026: included in v1)

`create_share` also returns a revoke key, kept only in the creating browser's `localStorage`. "Stop sharing" calls `revoke_share(token, revoke_key)`, which deletes the record immediately. No account is needed.

### 7.5 Abuse and privacy

- **What a share discloses:** that the holder of the link can follow one train, live, until shortly after it arrives. That is real-time location of the sharer, by inference. The mitigations are expiry, deletion, the fragment token, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex` on `/s`, and no train details in link previews.
- **Forwarding:** anyone with the link can view it. This is inherent to "no accounts" and is stated in the share sheet text ("Anyone with this link can see this train until shortly after it arrives").
- **Guessing:** 256-bit tokens. Lookup is by hash, in constant time relative to the token.
- **Who can create shares:** in v1, anyone using the app (it has no accounts); Q4 decided 15 Nov 2026. Spam is bounded by global caps inside `create_share`: at most 50 live shares in total and at most 30 created per hour. Over the cap, the RPC returns an error and the UI says "Sharing is busy, try later". There are no IP addresses or personal data in the table. The alternative is an owner-only "device key" set once on the owner's phone.
- **Stored data:** a token hash, the service id, an optional alighting stop and timestamps. No names, phone numbers, IPs or user agents. The record is deleted at expiry.
- **Logs:** the worker and RPCs never log tokens. The web app never puts the token in a path or query string.

## 8. Secrets handling

**Credentials live only in the git-ignored `.env` at the repo root** (the operator enters them; `scripts/check-env.sh` reports only SET/MISSING per key). None appear in this repository or its docs. M1 needs only `NR_USERNAME` and `NR_PASSWORD`.

| Secret | Lives in | Never in |
| --- | --- | --- |
| NROD account username/password (STOMP and HTTP downloads) | Worker `.env` on the laptop (git-ignored); later the cloud server env, with OK | git, docs, logs, Vercel, Supabase |
| Supabase DB connection string / service-role (or secret) key | Worker `.env` only | git, Vercel, browser bundle |
| Supabase URL + anon (publishable) key | Vercel env (`NEXT_PUBLIC_*`), web `.env.local` | — (public by design; RLS protects data) |
| RDM / Darwin Kafka credentials (later) | Worker `.env` only | everywhere else |

Rules:
- **The first code PR adds `.gitignore`** (covering `.env*` except `.env.example`, the data directory and recordings) **before any credential exists**. `.env.example` lists variable names only.
- Credentials are entered by the operator directly into the git-ignored `.env`. Agents never see or echo the values.
- A pre-commit secret scan and a CI-free `npm run check:secrets` script (uses the free, open-source `gitleaks` when installed, otherwise a built-in Node scanner over tracked files and git history). `npm run check:secrets -- --logs` scans worker logs for credential patterns and for the current values of the configured secrets, reporting only `file:line`, never the value.
- The worker redacts the STOMP `passcode` and DB URLs from all log output, and never logs full raw messages at info level.
- Use a unique password for the NROD account, because STOMP uses the account credentials directly.

## 9. Licensing, attribution and budget

| Source | Licence | Attribution shown in the app (footer "About data" sheet + share page) |
| --- | --- | --- |
| Network Rail open data (TD, TRUST, VSTP, SCHEDULE, CORPUS, SMART, BPLAN) | Network Rail open data licence (OGL-style) | The attribution statement required by Network Rail's licence, **copied verbatim from the terms at registration** *(verify text)*. **No Network Rail, National Rail or operator logos.** Operator names in plain text only. Never "official". |
| NaPTAN | OGL v3 | "Contains public sector information licensed under the Open Government Licence v3.0." |
| OpenStreetMap (lines, basemap) | ODbL | "© OpenStreetMap contributors" (plus the tile provider's own credit) |
| Darwin (M3) | NRE variation of OGL | Plain-text credit to National Rail Enquiries (brief: plain text first; logo question open — Q11) |

- A visible line on every page: "Unofficial personal project. Not affiliated with Network Rail or National Rail."
- **ATTR-1** requires a National Rail credit. Before Darwin is used, crediting NRE for data we do not use would be inaccurate, so M1/M2 credit Network Rail, and the NRE credit is added with Darwin (M3) — Q10, decided 15 Nov 2026.
- **£0:** Vercel Hobby (non-commercial), Supabase free, free feeds, a free basemap, a free `vercel.app` domain, open-source tooling, existing laptop. Anything that would cost money stops the work until the maintainer agrees.

## 10. Observability and operations (light)

- Worker logs: structured JSON lines to a rotated local file. Every 60 s it logs messages/min per topic, activations resolved and unresolved, TD match, ambiguous and unmapped rates, trains positioned by method, DB write latency, Realtime messages sent, and reconnects.
- `worker_heartbeat.stats` mirrors the key numbers for the UI's freshness indicator and for acceptance evidence.
- A weekly manual check (until M4 automates it) of Supabase usage: DB size, Realtime messages, egress.

## 11. Risks and open questions

### 11.1 Open questions

On 15 Nov 2026 the proposed default was accepted for every decision below (Q1–Q15, Q18); each row records it as "Decided 15 Nov 2026". Q16 and Q17 are verifications the build will do.

| # | Question | Proposal and status | Needed by |
| --- | --- | --- | --- |
| Q1 | Share grace period after arrival | **Decided 15 Nov 2026:** 30 min (the spike report may still recommend a change) | M2 |
| Q2 | Hard maximum share lifetime | **Decided 15 Nov 2026:** min(scheduled arrival + 3 h, created + 24 h) | M2 |
| Q3 | Does a share end at the sharer's stop or at the train's destination? | **Decided 15 Nov 2026:** optional "I get off at" stop; default = train's destination | M2 |
| Q4 | Can anyone create share links, or only the owner's device? | **Decided 15 Nov 2026:** anyone, with global caps (50 live, 30/hour) | M2 |
| Q5 | Include "Stop sharing" (revoke key in creating browser) in v1? | **Decided 15 Nov 2026:** yes, include "Stop sharing" | M2 |
| Q6 | Expired page: generic "journey has ended" for any unknown token, with no tombstone | **Decided 15 Nov 2026:** yes, generic page, no tombstone | M2 |
| Q7 | Subscribe to national TD (`TD_ALL_SIG_AREA`) or only regional TD areas for M1? | **Decided 15 Nov 2026:** national `TD_ALL_SIG_AREA`; the pilot area is used for accuracy checks | **Before M1 starts** |
| Q8 | M1 pilot area for TD accuracy checks | **Decided 15 Nov 2026:** Wessex TD areas on the SWR network (TRUST business code HY) | Before M1 accuracy work |
| Q9 | Basemap: free hosted OSM vector tiles (no key) vs self-hosted PMTiles | **Decided 15 Nov 2026:** MapLibre GL JS + OpenFreeMap hosted OSM vector tiles (no API key), OSM attribution shown; revisit if unreliable | M1 |
| Q10 | If Darwin access is still pending when everything else in v1 is done: ship v1 on Network Rail data (with Network Rail credit in place of the National Rail credit, and CARD-1 deferred) or wait? | **Decided 15 Nov 2026:** ship to preview on Network Rail data; decide production then | End of M2 |
| Q11 | at registration: logo/attribution rules (NRE "Powered by" logo vs Network Rail logo ban) | **Decided 15 Nov 2026:** plain-text credits only | M3 |
| Q12 | Create the Supabase project (free, London region) and NROD account. The maintainer signs up; agents do not log in | **Decided 15 Nov 2026:** London `eu-west-2`. Supabase project created (Free), used from M2. NROD account exists | **Before M1** |
| Q13 | OK to keep the laptop awake and running the worker continuously (mains power, `caffeinate`)? Accept that the map is not live when it is off? | **Decided 15 Nov 2026:** yes for M1–M2; the map is not live when the laptop is off | M1 |
| Q14 | Repo visibility on GitHub. The approved brief in `docs/brief.md` had personal setup details | **Decided 15 Nov 2026:** keep the repo private until the brief is redacted. **19 Nov 2026:** personal details redacted for open sourcing; publishing is the maintainer's call | Before first push |
| Q15 | Should share viewers see other trains (dimmed) or only the shared train? | **Decided 15 Nov 2026:** only the shared train plus line geometry | M2 |
| Q16 | Verify: does Supabase count Broadcast publishes with no subscribers against the message quota? | **Checked 17 Nov 2026 (docs):** each broadcast counts as 1 message sent plus 1 per subscriber that receives it, so a publish to an empty channel still costs 1. REST and socket sends are billed the same. Presence gating keeps empty-channel sends at zero. Confirm against the usage page in the 1-week run | M2 |
| Q17 | Verify: exact Network Rail attribution text (**checked 15 Nov 2026:** no specific statement exists; the Data Feeds Licence points to OGL v3, so the app uses "Contains information of Network Rail Infrastructure Limited licensed under the Open Government Licence v3.0."), BPLAN licence/location, STOMP durable-subscription retention, free-tier direct-connection IPv6 constraint | — | M1 |
| Q18 | When (and whether) to secure a cloud server and move the worker there | **Decided 15 Nov 2026:** not before M2 is accepted, and only with the maintainer's explicit OK | M4 |

### 11.2 Risks

| # | Risk | Impact | Mitigation |
| --- | --- | --- | --- |
| R1 | NROD account cap (1,000 users) is reached before the project registers | No data at all | **Closed 15 Nov 2026:** the account exists |
| R2 | No feed SLA; outages | Stale map | Staleness UI; banner; reconnect/backoff |
| R3 | TD identity ambiguity (duplicate headcodes) | Wrong train at a position | Strict matching with a margin; fall back to TRUST; measure false matches |
| R4 | Uneven berth coverage (SMART gaps, no coordinates) | Many "estimated" positions; POS-1 only partial | Hybrid positioning; honest labels; berth mapping work in M4 |
| R5 | TRUST lag and drift | Markers jump or lag | Clamp interpolation; hold when overdue; show report age |
| R6 | Realtime quota exhaustion | Live updates stop for the month | Gating on announced channels, 5 s batching, counter with throttle at 60% and stop at 95%, snapshot polling for national view |
| R7 | DB growth over 500 MB | Writes fail | Local schedule store, retention jobs, measured budget, rolling-window lever |
| R8 | Supabase project pauses after 7 idle days (laptop off for a week) | App down until manually restored | Worker heartbeat; the operator restores from the dashboard; documented in a runbook |
| R9 | Laptop sleeps, reboots or has no network; IP address changes | Data gaps | launchd keep-alive, `caffeinate`, outbound-only design (an IP change does not matter) |
| R10 | Share-token leakage (forwarding, screenshots, browser history) | Someone else follows the sharer's train until expiry | Expiry, revoke, fragment token, no-referrer, generic previews |
| R11 | Worker moved to an unsecured cloud server | Credential exposure | Forbidden until secured and OK'd (Q18) |
| R12 | Licence or attribution mistakes | Licence breach | Verbatim attribution texts, no logos, "unofficial" line, ATTR checks |
| R13 | Vercel Hobby fair-use limits | Throttling | CDN caching of snapshot and static assets; no heavy functions |
| R14 | Darwin approval never arrives | No reason text or forecasts | v1 still works on Network Rail data (Q10) |
| R15 | Personal details in the repo (brief text) | Privacy if the repo becomes public | Q14 before any push |
