# Security and free tier limits

gb-train-tracker is a public, read only map of open rail data. It has no accounts, no personal data and no payments. This page says what is public on purpose, what is protected, how the site stays inside the Vercel Hobby and Supabase Free plans when traffic spikes, and how to report a problem.

## Public by design

- **The Supabase project URL and publishable (anon) key.** The browser needs them for share links and Realtime. They are served by `/api/share/config` and the `/s` page, and baked into nothing else. They grant only what the anon role is allowed below.
- **Rail data, through the read RPCs only.** `snapshot`, `stations`, `service_card`, `departures`, `search_stations`, `search_trains`, `search_journeys` and `search_journeys_any` return the same open data the map shows. Each answer is bounded: one service, the live trains, the station list, or at most 8 to 50 rows. `search_journeys_any` also takes at most 20 stations a side. They are `SECURITY DEFINER`, owned by `postgres`, with an empty `search_path`, and read the tables on anon's behalf. Two pure helpers, `gbtt_planned_class` and `gbtt_platform`, read no table.
- **No direct table reads.** Anon and authenticated have no `SELECT` on any table or view (`location`, `service`, `service_call`, `train_position`, `darwin_reason`, `worker_heartbeat`, `station`, `freshness`), so `/rest/v1/service?...` answers 401 and nobody can page the tables in bulk (migration `20261121100000_close_anon_table_reads.sql`). `tests/db/anon-reads.test.ts` checks every table and view and the exact list of functions anon can call; `e2e/anon-rest.spec.ts` checks it through PostgREST.
- **Live moves.** Anyone with the publishable key can receive the `tile:*` and `svc:*` Realtime channels, the same open data as the read RPCs. They can also announce which of those channels a tab watches with `watch_live`, which only tells the worker where to publish.

## Protected

- **Secrets never leave the worker host.** The Network Rail and Darwin credentials, the Supabase secret key and the database URL live in a git ignored `.env`. Vercel holds only the public URL and publishable key. `npm run check:secrets` scans the tree and the full git history (plus gitleaks when installed), and the pre-commit hook in `.githooks/` runs it.
- **Anon cannot write anything.** Every table has RLS on and anon has no grant on any table or view. Shares are reachable only through `create_share`, `resolve_share` and `revoke_share` (`SECURITY DEFINER`, fixed `search_path`).
- **Only the worker sends on Realtime.** The channels are private (migration `20261120100000_private_realtime.sql`): a policy on `realtime.messages` lets anon and authenticated receive broadcasts on `tile:*` and `svc:*` and nothing else, and there is no insert policy, so a browser can neither broadcast nor use Presence. The worker sends as the service role. Public channels are switched off in the Supabase Realtime settings ("Allow public access" off), so nobody can fall back to a public channel of the same name. `e2e/live.spec.ts` sends fake positions with the publishable key and checks that no viewer receives them.
- **Viewer announcements are bounded.** `watch_live` (`SECURITY DEFINER`) keeps one row per tab for 150 s with at most 6 valid tile channels and 1 service channel, refuses lists over 32 names and holds at most 1000 tabs. Anon cannot read the table or call `live_watched`, the worker's read. The rows hold a random tab id and channel names, nothing about the person.
- **Share links.** Tokens and revoke keys are 32 random bytes, stored only as sha256. A link lasts until 30 minutes after the journey ends, never more than 24 hours. The token sits in the URL fragment, so it never reaches a server log, and `/s` sends `no-referrer`, `noindex` and `no-store`.
- **Share caps** (`create_share`): 50 live shares, 30 created per hour overall and 10 per hour per client. The client is the caller's IP from the request headers, kept only as a sha256 for one hour. Every cap answers "Sharing is busy, try later".
- **New objects are private by default.** Migration `20261119100000_public_hardening.sql` removes Supabase's default grants to anon, so a new table, function or sequence is invisible to the browser until a migration grants it on purpose.
- **Query limits.** Anon statements stop after 3 s (`statement_timeout`, Supabase's default for the role). Search text is cut to 80 characters in the web route and refused above 80 in `search_stations`. Read RPCs return at most 8 to 50 rows, apart from `snapshot` (the live trains) and `stations` (the station list).
- **Security headers** on every response (`apps/web/next.config.ts`): `X-Frame-Options: DENY`, a CSP with `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'self'` and `form-action 'self'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and a restrictive `Permissions-Policy`. Vercel adds HSTS. A full source list CSP runs as `Content-Security-Policy-Report-Only` until it has shown no reports in production, then it can be enforced.

## Known gaps

| Severity | Gap | Plan |
|---|---|---|
| Low | Anyone can announce channels nobody really watches (up to 1000 fake tabs), so the worker publishes to them. At the worst, 90 channels with news every 5 s, that is about 65k messages an hour. | Bounded: the worker sends on at most 90 channels, slows to 15 s batches at 60% of the month and stops publishing at 95% (browsers then poll). The same was possible with Presence. Accepted; the kill switches below still apply. |
| Low | The per-client share cap trusts `cf-connecting-ip` or the first `x-forwarded-for` entry. A caller who can forge them only falls back to the global caps. | Accepted. |
| Low | The full CSP allows `'unsafe-inline'` scripts, because Next.js inlines its bootstrap. | Nonces would make every page dynamic, which costs function time. Accepted while the site has no user input that is rendered as HTML. |

## Free tier limits

Hard rule: a traffic spike must never push the project off Vercel Hobby or Supabase Free. Neither plan can bill: Supabase says the Free plan is never charged (the spend cap exists only on Pro), and Vercel Hobby has no on-demand billing (Spend Management is Pro only). What a spike can do is use up a monthly allowance, after which Vercel pauses the deployment (`503 DEPLOYMENT_PAUSED`) and Supabase notifies, gives a grace period and may then restrict the project. So the safeguards below aim to degrade the site, never to stop it.

### Load per visitor

Measured on production on 19 Nov 2026, for a first visit of about 3 minutes: the national map, one zoom into a city and one train card.

| What | Size (compressed) | Where it is served |
|---|---|---|
| HTML, JS, CSS, MapLibre worker | about 430 KB | Vercel CDN (static) |
| `geo/rail-lines.geojson` | 1.57 MB | Vercel CDN (static), browser keeps it for a day |
| `/api/stations` | 85 KB | CDN, 1 hour |
| National snapshot, every 20 s | 96 KB each | CDN, 10 s |
| Tile snapshot, every 10 s (60 s with Realtime) | 24 KB each | CDN, 10 s, per tile set |
| `watch_live` announcement, on a view change and every 60 s with Realtime | under 1 KB each | Supabase REST (not cached) |
| Card, departures, search | 1 to 5 KB each | CDN, 5 to 30 s |
| Basemap tiles and fonts | | OpenFreeMap, not Vercel |

That is about **2.8 MB and 25 requests per visitor**. Thanks to the CDN cache, only a small share of the API requests run a function: the national snapshot is at most one function call per 10 s per CDN region however many people watch it.

### Limits and a 10,000 visitor hour

Current usage was read on 19 Nov 2026. "Spike" is 10,000 first time visitors in one hour, on top of current use.

| Plan limit (monthly) | Current use | A 10k visitor hour | Safeguard |
|---|---|---|---|
| Vercel Fast Data Transfer, 100 GB | dashboard only | about 28 GB (28%) | Static assets on the CDN; geometry cached in the browser for a day. The largest item. About 35k first visits a month fit. |
| Vercel Function Invocations, 1M | dashboard only | about 30k to 60k (3 to 6%) | `s-maxage` plus `stale-while-revalidate` on every API route, so viewers of the same URL share one call. |
| Vercel Active CPU, 4 h | dashboard only | about 10 to 20 min (4 to 8%) | Same cache. Functions mostly wait on Supabase, which is not CPU time. |
| Vercel Fast Origin Transfer, 10 GB | dashboard only | about 1 to 2 GB (10 to 20%) | Same cache. Uncertain: depends on whether Vercel counts compressed bytes. Watch it first. |
| Vercel Provisioned Memory, 360 GB-hrs | dashboard only | a few GB-hrs (under 2%) | Short functions. |
| Vercel ISR writes, image optimisation | 0 | 0 | No ISR pages; `images.unoptimized`. |
| Supabase database, 500 MB | 110 MB | unchanged (shares are capped) | Retention job every 10 min; share rows deleted after the journey. |
| Supabase egress, 5 GB | dashboard only | about 1 to 1.5 GB (20 to 30%) | Function calls only (the CDN absorbs the rest) and PostgREST compresses: a tile snapshot is 24 KB on the wire, 164 KB raw. Tables and views are closed to the publishable key, so a scraper cannot page them; it can only call the bounded read RPCs, one answer at a time. |
| Supabase Realtime connections, 200 concurrent | 0 viewers now | about 500 concurrent would want one if all zoomed in | Socket opens only for tiles or a card. Past 200, Supabase refuses the join and the browser keeps polling the CDN. |
| Supabase Realtime messages, 2M | 703 sent by the worker this month (deliveries are counted per receiving client, so the dashboard number is higher) | up to about 360k (18%), capped by the 100 messages a second Free limit | Cost grows with viewers, not viewers squared: browsers announce channels over REST instead of Presence (table below). Worker caps itself at 90 channels, slows from 5 s to 15 s batches past 60% of the month by its own count and stops publishing past 95% (browsers poll until the 1st). Kill switch below. |
| Supabase monthly active users, 50k | 0 (no auth) | 0 | No sign in. |
| Supabase API requests | unlimited on Free | | Statement timeout 3 s; result limits. |

Realtime is the fragile piece: at viral scale the messages limit is reached first, and Supabase then disconnects clients for a moment (`tenant_events`), which the map survives by polling.

### Realtime messages by concurrent viewers

From `node scripts/realtime-estimate.ts 10 100 500`, per hour of that many concurrent viewers on zoomed in maps: 4 tiles each plus a card half the time, one view change a minute, a `pos` message on every watched channel every 5 s (an upper bound; quiet tiles send nothing). Supabase counts each message in and each delivery out. Viewers past 200 have no socket and poll, so 500 counts as 200.

| Viewers | Presence (before) | `pos` broadcasts | Before, per hour | After, per hour | REST calls added per hour |
|---|---|---|---|---|---|
| 10 | 7,200 | 54,000 | 61,200 (3% of 2M) | 54,000 (3%) | 1,920 |
| 100 | 612,000 | 388,800 | 1,000,800 (50%) | 388,800 (19%) | 12,720 |
| 500 (200 on Realtime) | 2,424,000 | 712,800 | 3,136,800 (157%) | 712,800 (36%) | 24,720 |

Presence went to every member on every change, so it grew with viewers squared: one busy hour at 500 viewers would have used more than the month. Announcements cost no Realtime messages; what is left is the `pos` traffic, which grows with viewers. Above 100 messages a second (360k an hour) Supabase rate limits the project, so the last two rows are demand, not what would be delivered. The REST calls are free on Supabase Free and well under 1 KB each.

### Kill switches

- **Realtime off, live data on:** set `GBTT_REALTIME=off` in the Vercel Production environment and redeploy. Every browser polls the CDN cached API instead, so Realtime use drops to zero within 5 minutes (the config cache). Undo by removing the variable and redeploying.
- **Demo mode:** set `DATA_MODE=mock` and redeploy. The site serves the built-in demo timetable, makes no Supabase calls and opens no sockets. Static and CDN traffic still counts against Vercel.
- **Worker publishing off:** remove `SUPABASE_SERVICE_ROLE_KEY` from the worker's `.env` and restart it. No Realtime messages are sent. Within about a minute `watch_live` tells browsers nothing will be pushed, and the map updates by polling every 10 to 20 s.

Changing a Vercel variable needs a new deployment. `vercel deploy --prod` from a logged in CLI does it without the dashboard login prompt.

### Dashboard steps (project owner only)

1. **Supabase:** confirm the organisation is on the Free plan with no payment method, so it cannot be upgraded by accident. In Usage, look at Egress and Realtime Messages and Peak Connections once a week while the repo is new.
2. **Supabase:** make sure the billing email is one that is read, because the over quota notice goes there.
3. **Vercel:** in the team's Usage page, check Fast Data Transfer, Fast Origin Transfer, Function Invocations and Active CPU. Check that usage notifications are on in Account Settings, so a warning arrives before a pause.
4. **Vercel:** if the Firewall offers Bot Protection or Attack Challenge Mode on Hobby, turn it on for the project. Blocked requests never reach a function.
5. **Supabase:** in Project Settings, Realtime, Settings, keep **Allow public access** off. It is turned off once during the switch to private channels ([runbook §10](runbook.md#switching-to-private-channels-one-off-november-2026)), after the worker runs the new code.
6. **GitHub:** turn on private vulnerability reporting (Settings, Security) before making the repo public, so the reporting route below works.

## Reporting a problem

Please do not open a public issue for a security problem. Use GitHub's private vulnerability reporting on this repository ("Security", then "Report a vulnerability"). This is a one person, non-commercial project, so replies may take a few days.
