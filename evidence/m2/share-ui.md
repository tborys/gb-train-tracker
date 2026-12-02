# Milestone 2, task T8: share links in the web app

Run on 17 Nov 2026: `DATA_MODE=mock npm run build`, then `next start` on port 3118, driven headless in Chrome at 390×844 (mobile, touch) with playwright-core.

| Screenshot | What it shows |
| --- | --- |
| [share-card-390.png](share-card-390.png) | Train card with "Share this journey", the "I get off at" picker (later public calls) and the sheet text |
| [share-link-created-390.png](share-link-created-390.png) | After tapping Share: the link with Share and Copy |
| [share-viewer-live-390.png](share-viewer-live-390.png) | The friend's view in a fresh browser context: map centred on the train, its card only, no search, no share button |
| [share-viewer-final-390.png](share-viewer-final-390.png) | Grace window: "Arrived at Southampton Central 20:25", map centred on where it arrived, "This link stops working at 20:55" |
| [share-ended-390.png](share-ended-390.png) | Unknown or expired token: "This journey has ended", no train identity |

Run log:

```
sharer: link http://127.0.0.1:3118/s#<token>, no horizontal scroll: true
viewer: 23 requests, any URL containing the token: false, any Referer containing the token: false, search box: 0, share button: 0, cards: 1, no horizontal scroll: true
final: Arrived at Southampton Central 20:25 / This link stops working at 20:55.
ended: This journey has ended. | Shared train links stop working shortly after the journey finishes. If you were expecting to see a live train, ask the sender for a new link. | Unofficial personal project. Not affiliated with Network Rail or National Rail.
```

A server fetch of `/s`, as a link-preview bot makes it (`curl -si http://127.0.0.1:3118/s`):

```
HTTP/1.1 200 OK
Referrer-Policy: no-referrer
X-Robots-Tag: noindex, nofollow
Cache-Control: no-store
<title>Shared train journey</title> <meta name="description" content="A shared train journey."/> <meta name="referrer" content="no-referrer"/>
body: <main class="ended"><p class="muted">Loading…</p></main>
```

The 6.7 kB page has no headcode, station, operator or service id (`grep -ciE "headcode|Waterloo|York|Following|service_id"` gives 0).

Demo mode has no revoke (its tokens are stateless), so "Stop sharing" is not in these screenshots. It is covered by `apps/web/lib/share-client.test.ts` and, against the real RPCs, `tests/db/share-client.test.ts`.
