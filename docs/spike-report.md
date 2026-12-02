# M1 spike report: live trains from Network Rail feeds

Status: draft for the maintainer's review, 17 Nov 2026. Evidence: [evidence/m1-live/](../evidence/m1-live/README.md). Criteria: [acceptance-tests.md § M1](acceptance-tests.md).

## Summary

- **The approach works on live data.** A single worker on the laptop, fed only by NROD (TRUST, TD, VSTP, SCHEDULE, CORPUS, SMART, NaPTAN), placed **1,580–1,675 passenger trains nationally at the weekday morning peak**. About 70% were placed live from TD berths and the rest estimated from TRUST. The target is 500 or more.
- **Identity is solid.** 99.5% of passenger activations that should run resolved to exactly one schedule in the 1-hour weekday sample (target 98%). TD berth steps were matched to a service 87.9% of the time, with 0.02% ambiguous and **0.44% false matches** when checked against the next TRUST report (target ≤ 2%).
- **It ran for 35 hours unattended**, with no reconnects until the last hour, no listening ports, and no secrets in the logs.
- **The soak found five defects, all fixed during the review** (§6). The most serious: a restart lost every running train for an hour or more, and launchd's `Background` process type throttled disk I/O badly enough to stall the worker for 10 minutes under load.
- **Main gaps before M1 is "done":** OSM track geometry is not built, so estimated markers can sit 1–2 km off the line (M1-AC12). The current BPLAN file is not loaded (M1-AC6; now possible, since the project's Rail Data Marketplace access was approved on 17 Nov). The worker does not load the daily SCHEDULE updates (§6.5). There has been no deliberate Wi-Fi-off reconnect test (M1-AC4), and the TD match rate has not been broken out for the Wessex pilot area (M1-AC8).
- **Grace period (Q1):** keep 30 minutes (§8).

## 1. Run

| | |
| --- | --- |
| Host | Laptop on mains power, launchd user agent `uk.gbtt.worker`, `caffeinate -is` |
| Soak | Sun 15 Nov 21:59 UTC → Tue 17 Nov 08:51 UTC, **35 h without a restart or reconnect** |
| Feeds | `TRAIN_MVT_ALL_TOC`, `TD_ALL_SIG_AREA`, `VSTP_ALL` (STOMP, durable); SCHEDULE full extract of 15 Nov, CORPUS, SMART, NaPTAN |
| Reference load | 716,481 schedules, 55,997 CORPUS, 34,298 SMART, 12,418 locations; **100% of 2,649 passenger stations have coordinates and a TIPLOC** (target 98%) |

## 2. Feed volumes (M1-AC3)

STOMP messages per topic. Each TD and TRUST message is a batch of individual events.

| | TD_ALL_SIG_AREA | TRAIN_MVT_ALL_TOC | VSTP_ALL |
| --- | --- | --- | --- |
| Monday 16 Nov (full day) | 254,338 | 34,853 | 692 |
| Typical weekday peak minute | ~240–250 | ~30 | 0–1 |
| Whole run (35 h) | 327,193 | 46,306 | 790 |
| Events inside the batches (whole run) | 3.39 M TD (CA 2.50 M, CB 0.20 M, CC 0.34 M, CT 0.36 M) | 0.85 M movements, 43,323 activations | |

From 07:00 to 22:00 there was **no minute with zero TD or TRUST messages** across the whole run. The 30-minute excerpt is in `feed-counts-mon-0800-0830.txt`.

## 3. Identity and matching (M1-AC7, AC8, AC11)

1-hour weekday sample, Mon 16 Nov 08:00–09:00 London (`metrics-mon-0800-0900.json`):

| Measure | Value | Target |
| --- | --- | --- |
| Activations | 1,549 | |
| … filtered (ECS 284, freight 34, light loco 2, other non-passenger 3, trip 2) | 325 | |
| … planned cancellations (TRUST activates STP-C schedules too) | 14 | |
| … **passenger activations resolved to one schedule** | **1,204 of 1,210 (99.5%)** | ≥ 98% |
| … unresolved / no coordinates | 2 / 4 | |
| TD headcode berth steps | 125,947 | |
| … matched to a service (first match + berth-to-berth following) | **110,710 (87.9%)** | ≥ 90% (pilot area) |
| … ambiguous (duplicate headcode) | 29 (0.02%) | |
| … no candidate service (freight, ECS, unknown) | 15,208 (12.1%) | |
| **False matches** against the next TRUST report at a SMART location | **160 of 36,013 checks (0.44%)** | ≤ 2% |

The 87.9% is **national** and includes freight and ECS headcodes, which have no passenger service to match, so the passenger-only rate is higher. The worker does not yet record the match rate per TD area, so the Wessex pilot figure the AC asks for is not available (gap, §7). The cumulative match rate in `stats-hourly.txt` starts low only because of the cold start. It reached 78–80% once trains activated before the start had left the system.

## 4. Positions (M1-AC9, AC10, AC12, AC13)

| Time (London) | Trains | Live (TD berth) | Estimated (TRUST interp.) | At station (TRUST) |
| --- | --- | --- | --- | --- |
| Mon 08:00 | 1,597 | 1,135 | 329 | 133 |
| Mon 18:00 (evening peak) | 1,651 | 1,189 | 336 | 126 |
| Tue 03:00 (night) | 15 | 10 | 3 | 2 |
| Tue 08:00 | 1,675 | 1,216 | 327 | 132 |

The hourly figures for the whole run are in `stats-hourly.txt`. Screenshots at Tue 08:39–08:48 London:

- National map: 1,626 markers.
- London: the same area at T and T+60 s, with markers moving.
- Phone: 390×844.
- Hover labels for a live train and an estimated train.
- The paused banner and the attribution sheet.

**Plausibility (M1-AC12): not met yet.** Estimated markers move in a straight line between timing points, because neither the OSM path cache (`npm run geometry`) nor BPLAN timing-point coordinates are loaded. Example from the London screenshot: 1F10 Victoria → Eastbourne, described as "between Clapham Junction and East Croydon", is drawn near Imperial Wharf, about 2 km from its line. Live (TD) markers are placed at SMART locations and are on the line. The 20-train spot check and the 200 m test should be repeated after the geometry build.

## 5. Budget, security and lag (M1-AC1, AC15, AC16, AC17)

| Measure | Value |
| --- | --- |
| SQLite after the reference load | 612 MB (schedule store 594 MB: `schedule_location` 368 MB + its index 158 MB) |
| SQLite after 35 h | 699 MB + 14 MB WAL → **about +68 MB per day**, under the 1 GB target |
| Services per weekday | 22,868 passenger services (Mon), 21.2 calls each including passing points: about 485k `service_call` rows a day |
| Positions table | ~1,600 rows at peak; batches every 5 s; heartbeat every 60 s |
| Network | One socket: STOMP to publicdatafeeds.networkrail.co.uk:61618. **No listening ports.** No Supabase connection (`lsof.txt`) |
| Secrets | `check:secrets -- --logs`: OK over the tracked files, 27 commits and every log from the run |
| TRUST lag (`msg_queue_timestamp − actual_timestamp`) | **median 25 s, p90 74 s, p99 169 s** over 7,686 movements in 10 min (Tue 17 Nov ~09:10). TRUST `actual_timestamp` is to the minute (half-minute at best), so values swing by ±60 s and some are negative; a handful of late corrections are days old (max 5.4 days) |
| End of journey | Monday: 21,287 of 22,868 services ended with a TRUST terminate or final arrival (93%), 877 were cancelled, and **687 (3%) never reported an end**, so they rely on the hard cap (Q2) |

**For the M2 Supabase budget (design §5.3).** The design estimated about 500k `service_call` rows for *two* days. One weekday alone is about 485k rows when passing points are included. Keeping only public stops in Supabase, and a rolling window rather than whole days, is needed to stay inside the 250 MB target. The worker should keep the full schedule store locally.

## 6. Defects found by the soak, and their fixes

1. **Restart lost all running trains** (fixed in this review). The worker kept live services only in memory. After any restart it knew only trains activated *after* the restart, so the map stayed nearly empty for 1–2 hours. It now rebuilds them from SQLite at start-up (`TrustProcessor.restore`): a restart at 09:05 on Tuesday restored 3,829 services, and 1,677 trains were back on the map within seconds. Tests: `engine.test.ts › restart`.
2. **launchd `ProcessType=Background` stalled the worker** (fixed). This process type lowers CPU priority to 4 and throttles disk I/O. During the review, screenshots and a 700 MB database scan ran at the same time, and the worker's SQLite reads queued behind them. Its event loop stalled from 08:51 to 09:01, the broker closed the connection after its 30 s TTL, and it reconnected twice by itself (`reconnects-2026-11-17.txt`). The agent now runs with `ProcessType=Standard`, `LowPriorityIO=false` (priority 20).
3. **`install` raced launchd** (fixed). `bootout` returns before the job has exited, so re-installing could fail with "Input/output error" and leave the worker stopped. The script now waits for the job to leave the domain.
4. **Logs did not rotate** (fixed). The log file name was chosen once at start-up, so the whole 35 h run went into `worker-2026-11-15.jsonl`, which the 14-day prune would never have rotated. The logger now names the file per line (`worker-<London date>.jsonl`). Test: `logger.test.ts`.
5. **SCHEDULE daily updates are not applied** (fixed 17 Nov: `npm run schedule:update`, run daily at 05:30 by the `uk.gbtt.schedule-update` launchd agent; it checks the file's sequence number and refuses a missed day. Network Rail names each update file after the day before it is published). The worker loads the full extract once (`npm run refdata`) and never applies the daily update files, so new short-term overlays and cancellations created after the extract are missing until someone reloads by hand. The impact was small during the run (6 unresolved activations an hour), but it grows every day. Fix: a daily launchd job (like the log prune) that runs `refdata` with the update file at about 05:00. Planned as the first follow-up.
6. **Metric fixed on day one:** the "activations resolved" rate excluded nothing at first and read 48% instead of 98.7%. Fixed in commit `35c7c8b`.

## 7. Acceptance criteria status

| AC | Status | Evidence / note |
| --- | --- | --- |
| AC1 Secrets hygiene | ✅ | `check-secrets-logs.txt` |
| AC2 Network Rail only | ✅ | `tests/no-darwin.test.ts` |
| AC3 Feed connection | ✅ | `feed-counts-mon-0800-0830.txt`; no zero minutes 07:00–22:00 |
| AC4 Reconnect | ◐ | Two live reconnects within 1 s, resubscribed, counts resumed, and the durable subscription replayed the backlog (1,455 TD messages in the following minute). The scripted **Wi-Fi-off for 2 min** test was not run: it needs someone at the laptop |
| AC5 Parsers | ✅ | Unit tests. Live: 180 malformed TD messages counted and skipped in 35 h, no exceptions |
| AC6 Reference data | ✅ | 100% station coverage. **BPLAN loaded 17 Nov** from the Rail Data Marketplace (NWR BPLAN Geography, period 17 May–12 Dec 2026): 8,531 timing points with coordinates, 34,614 links. Locations with coordinates rose from 2,705 to 8,638 |
| AC7 Schedule and identity | ✅ | 99.5% (1 h weekday sample) |
| AC8 TD identity | ◐ | 0.44% false matches ✅; match rate 87.9% national, **pilot-area breakdown not recorded** |
| AC9 Live trains on a map | ✅ | 1,626 markers; T/T+60 s; phone. OSM geometry built 17 Nov (65,722 line features, 11,657 cached TIPLOC paths); the map draws them with `NEXT_PUBLIC_RAIL_LINES=1` |
| AC10 Marker information | ✅ | Hover screenshots, live and estimated |
| AC11 Passenger filter | ✅ | Unit tests; filtered counts in §3 |
| AC12 Positions plausible | ◐ | OSM path cache and BPLAN loaded 17 Nov; estimated markers now follow cached track paths where both ends snapped (4,553 TIPLOCs snapped, 4,085 not, mostly freight and non-GB). The 200 m check and 20-train spot check are still to run |
| AC13 Staleness | ✅ | Faded estimated marker with age; paused-banner screenshot (taken against the demo database so the soak worker kept running) |
| AC14 Attribution | ✅ | About sheet screenshot (Network Rail under OGL v3, design Q17) |
| AC15 Local budget | ✅ | 699 MB after 35 h; one outbound socket; 5 s batches; 60 s heartbeat |
| AC16 Outbound only | ✅ | `lsof.txt` |
| AC17 No secrets in logs | ✅ | `check-secrets-logs.txt` |
| AC18 Spike report | ✅ | This document |

## 8. Share grace period (Q1): keep 30 minutes

- Arrival is known quickly. TRUST reports reach the feed with the lag in §5, and 93% of services end with an explicit terminate or final-arrival report. They arrived on average 2.5 minutes after the scheduled time.
- So 30 minutes after arrival comfortably covers the "they've arrived, let me check" moment. It does not have to absorb detection delay.
- The 3% that never report an end are handled by the hard cap (Q2: scheduled arrival + 3 h, or created + 24 h). That cap still looks right: it is long enough for real disruption, and short enough not to leak a location.
- Recommendation: **no change** to Q1 or Q2.

## 9. Re-estimate of M2–M4

These are estimates for agent-built work, reviewed by the maintainer. The spike removed the biggest unknowns: identity and matching work nationally, and the worker is stable once fixes 1–4 are in.

| Milestone | Before the spike | Now | Why |
| --- | --- | --- | --- |
| **M1 close-out** | — | **1–2 days** | Geometry build, BPLAN load (from the Rail Data Marketplace), daily SCHEDULE updates, per-area match metric, Wi-Fi-off test at the laptop |
| **M2** web app on Supabase | 13 tasks | **8–12 days** | Positions, search and share already exist in the prototype. The new work is the Supabase schema and publisher with a rolling window (§5), Realtime gating, and the e2e suite. Risk: the `service_call` volume needs the public-stops / rolling-window design from day one |
| **M3** Darwin | blocked | **4–6 days, now unblocked** | Rail Data Marketplace access approved 17 Nov. Kafka consumer + RID↔UID join + merge. Risk: Push Port volume and Kafka credentials/ACLs |
| **M4** harden | 4 tasks | **5–8 days** | Berth-level positions are the biggest item (POS-1). The laptop host proved workable, so the cloud server move (Q18) can wait |
