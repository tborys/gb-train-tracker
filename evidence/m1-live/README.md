# M1 live evidence (Network Rail feeds, 15–17 Nov 2026)

Soak run: launchd user agent on the laptop, live NROD feeds, started **Sun 15 Nov 21:59 UTC**, uninterrupted until **Tue 17 Nov 08:51 UTC** (35 h). The source log is `logs/worker-2026-11-15.jsonl` (git-ignored). The excerpts below were extracted from it, and secrets were checked first (see `check-secrets-logs.txt`). The report built on these files is [docs/spike-report.md](../../docs/spike-report.md).

| File | What it shows | ACs |
| --- | --- | --- |
| `feed-counts-mon-0800-0830.txt` | 30 consecutive per-minute STOMP message counts per topic, Monday 08:00–08:29 | M1-AC3 |
| `stats-hourly.txt` | Positioned trains by method, TD match %, activation resolution % at the top of every hour across the run (match % is cumulative since start) | M1-AC7, AC8, AC9, AC18 |
| `metrics-mon-0800-0900.json` | Counter deltas for the 1-hour weekday sample, Mon 16 Nov 08:00–09:00 London | M1-AC7, AC8, AC11 |
| `reconnects-2026-11-17.txt` | Two live disconnects and automatic reconnects on 17 Nov | M1-AC4 (partial) |
| `lsof.txt` | The worker has no listening ports; its only socket is the STOMP connection to publicdatafeeds.networkrail.co.uk:61618 | M1-AC15, AC16 |
| `heartbeat-and-db-size.txt` | `ls -l data/` after the run; heartbeat samples (taken during the stall described in the report) | M1-AC15 |
| `check-secrets-logs.txt` | `npm run check:secrets -- --logs` over all logs from the run: OK | M1-AC1, AC17 |
| `trust-lag.json` | TRUST lag (`msg_queue_timestamp − actual_timestamp`) over 10 min of movements, Tue 17 Nov | M1-AC18 |
| `M1-AC9-desktop-national.png` | 1440×900, Tue 17 Nov 08:39 London: 1,626 trains nationally | M1-AC9 |
| `M1-AC9-desktop-london-T0.png`, `…-T60.png` | London at 08:41 and 60 s later: markers moving | M1-AC9 |
| `M1-AC9-mobile-390.png` | 390×844 @2x | M1-AC9 |
| `M1-AC10-hover-live.png` | Hover label of a TD-placed train (1L18 Southeastern, "Live · At St Pancras International · last report 1 min ago") | M1-AC10 |
| `M1-AC10-hover-estimated.png` | Hover label of an interpolated train (1C16 Chiltern, "Estimated · 3 min late · Approaching Harrow-on-the-Hill, delayed · last report 11 min ago", faded) | M1-AC10, AC13 |
| `M1-AC13-paused-banner.png` | "Live data paused" banner. Taken against `data/demo.sqlite`, whose heartbeat is two days old, so that the live soak worker did not have to be stopped | M1-AC13 |
| `M1-AC14-attribution.png` | About sheet: Network Rail (OGL v3), OSM, NaPTAN and unofficial-project statements. No logos | M1-AC14 |

Screenshots were taken with headless Chrome (puppeteer-core) against `npm run web` on 127.0.0.1:3000, reading the live `data/gbtt.sqlite`.
