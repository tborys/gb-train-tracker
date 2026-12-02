# Client live layer (milestone 2, M2-T3)

## Realtime path (automated)

`tests/live-realtime.test.ts` runs the worker's `RealtimePublisher` on its real supabase-js transport and the browser's `LiveClient` against one in-process fake Realtime server (`tests/support/fake-realtime.ts`). The browser joins `tile:` and `svc:`, tracks them on `viewers`, the worker sees the presence and publishes, and the message is merged into the browser's train list and card.

Run on 17 Nov 2026 (re-run after rebasing onto PR #10): a moved train reached the browser's merged state **5.7 ms** after the worker's batch (assertion: under 10 s, and under 1 s in process). `gone` removes it from the map and the card. After the server drops every socket, the browser reconnects, rejoins and re-tracks, and the worker publishes to it again.

`apps/web/lib/live.test.ts` covers the merge rules (delta, `gone`, a train crossing tiles in either message order, out-of-order `t`, svc status and delay, held-back unknown trains, socket drop) and the subscription set (never more than 6 tiles plus 1 svc, swept over many views).

## Live p95 in a real browser

Every `pos` message records `Date.now() - payload.t`. In the browser console: `gbttLive.latency()` returns `{ n, p50, p95, max }`. Set `localStorage.gbttDebug = '1'` to see each message, socket up/down and whether tiles are live or polled in the console debug log. The real number needs the worker publishing to Supabase (after PR #9 is turned on).

## Built app in mock mode (no Realtime: polling path)

`DATA_MODE=mock npm run build`, `next start` on port 3107, headless Chrome with playwright-core.

| Screenshot | What it shows |
| --- | --- |
| `live-layer-map-390-t0.png`, `live-layer-map-390-t22.png` | 390×844, national view, 22 s apart |
| `live-layer-map-desktop-t0.png`, `live-layer-map-desktop-t22.png` | 1280×800, same |
| `live-layer-zoomed-390.png`, `live-layer-zoomed-desktop.png` | after zooming past 9: tile snapshots every 10 s |
| `live-layer-card-390.png`, `live-layer-card-desktop.png` | a train card opened from the list |

Requests seen at 390×844: `/api/snapshot` every 20 s zoomed out (1B84 moved from 51.15091,-1.27817 to 51.14045,-1.28336 between polls), then `/api/snapshot?tile=z8/126/81` every 10 s after zooming in. Debug log: `tiles polled {tiles: 0, every: 20000}` then `{tiles: 1, every: 10000}`.
