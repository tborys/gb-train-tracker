> Converted to Markdown from the approved brief on 15 Nov 2026. On 19 Nov 2026 personal and build setup details were removed before open sourcing; the product content is unchanged.

# GB live train tracker: requirements and build plan

*Product brief, architecture, milestones and acceptance tests for a non-commercial, £0 web app that shows live Great Britain trains and lets you share one journey with family and friends. Decisions confirmed 15 Nov 2026.*

Page sources:

- https://x.com/alistaiir/status/2117127665312497820
- https://x.com/alistaiir/status/2121869599880982858
- https://www.nationalrail.co.uk/developers/darwin-data-feeds/
- https://assets.nationalrail.co.uk/e8xgegruud3g/1FMZaTCkitl5TXLHyEAEvw/a493521c9d9a4e90c012bfce5b16363a/Usage_Charging_Document_v06-01.pdf
- https://assets.nationalrail.co.uk/e8xgegruud3g/GEAgXQtvWvn0myHWMMk5N/45afd9a7f370135b9b399c2e2777fc0f/Developer_Guidelines_v_06-01.pdf
- https://wiki.openraildata.com/index.php/About_the_Network_Rail_feeds
- https://www.networkrail.co.uk/who-we-are/transparency-and-ethics/transparency/open-data-feeds/
- https://vercel.com/docs/limits/fair-use-guidelines
- https://supabase.com/pricing

## Contents

- [Decisions so far](#decisions-so-far)
- [Product brief](#product-brief)
- [v1 features](#v1-features)
- [Acceptance tests](#acceptance-tests)
- [Architecture](#architecture)
- [Data sources](#data-sources)
- [Putting a train on the map](#putting-a-train-on-the-map)
- [How we will build it](#how-we-will-build-it)
- [Milestones](#milestones)
- [Risks and open questions](#risks-and-open-questions)
- [Background research](#background-research)
- [Sources](#sources)

## Decisions so far

Status as of 15 Nov 2026 (Europe/London). This page replaces the earlier SWR-first, iOS-first draft.

- [x] Scope is all Great Britain national-rail passenger trains, not South Western Railway only
- [x] Web app first, mobile-friendly, built for a phone browser; a native app may come later
- [x] Hero feature: share a train's live location by a link that lasts for that journey only, then expires and is cleaned up; no accounts in v1
- [x] Vercel Hobby for the web app (personal, non-commercial use only) and Supabase free tier (Postgres and Realtime) as the backend
- [x] Always-on worker writes feed data into Supabase; planned home is a small cloud server, after it has been secured
- [x] £0 on extra tools or hosting; core UK rail feeds are free
- [x] Built with coding agents under review; design and verify first, then implement
- [x] No public deploy or push to main without the maintainer's OK

## Product brief

### Problem

UK tools today are either dense enthusiast maps (signals, freight, lots of detail) or journey planners with departure boards. The aim is a calm, phone-friendly live map of GB trains, and a simple way to show family and friends the train you are on, without asking them to install an app or create an account.

The idea comes from a Live Caltrain tracker shared on X (see [Sources](#sources)): a full-screen live map, a rich card for "your train", and a way to share a journey. This project is a non-commercial hobby project, not a commercial product.

### Users

| Who | What they need |
| --- | --- |
| Traveller | Open a web app on a phone, see live GB trains, find their train, and share it |
| Family and friends | Open a link and see that train's live location and times, with no account and no install |

### v1 scope

| In v1 | Notes |
| --- | --- |
| Mobile-friendly web app | Works in a phone browser; Vercel Hobby |
| Live map of running GB passenger trains | National from the start, not an SWR-only slice |
| Train card | Headcode, origin and destination, scheduled and expected times, delay or cancellation, calling points, position in words, freshness |
| Search | Stations by name or CRS; trains by headcode or origin, destination and time |
| Share link | Read-only live view of one journey; no accounts |
| Automatic expiry | Link is live only for that journey, then expires and the share record is deleted |
| Attribution | Credit National Rail (and OpenStreetMap if used); never described as official |

### Out of scope for v1

| Left out | Why |
| --- | --- |
| Native iOS or Android app | Web first, so it works on the phone immediately |
| User accounts, Friends list, Passport / journey log | The share link covers the social need in v1 |
| Push alerts, Live Activities, wake-me-at-my-stop | Needs a native app or accounts |
| Operator logos | Network Rail terms ban operator, National Rail and Network Rail logos without permission |
| Train-unit pictures | Nice to have later, once the Allocation feed is proven |
| Freight trains, disruption overlays, saved commutes | Keep v1 small |
| Paid hosting, paid APIs, a custom domain | Budget is £0; use the free Vercel address |
| Anything commercial (ads, payments, donations) | Vercel Hobby is personal, non-commercial only |

## v1 features

### Map

| Requirement | Phase |
| --- | --- |
| Draw GB passenger lines on a dark map from real track geometry, with station dots | v1 |
| Show running passenger trains as directional markers, updating while the page is open | v1 |
| Colour or badge markers by status: on time, late, cancelled — never by colour alone | v1 |
| Tap a marker to open its train card | v1 |
| Smooth marker animation between position updates; respect reduced-motion | v1 |
| Train-unit pictures on the map or card | Later |
| Disruption overlay | Later |

### Train card

| Requirement | Phase |
| --- | --- |
| Headcode, service type, operator name (text, not a logo) | v1 |
| Origin and destination with scheduled and expected times; scheduled struck through when different | v1 |
| Delay badge, cancelled and part-cancelled states, with Darwin reason text where present | v1 |
| Journey duration and progress along the calling points | v1 |
| Current position in words, for example At York, or Between Surbiton and Esher | v1 |
| Freshness line: time since last real report, and live versus estimated | v1 |
| Platform at next stop and full calling-point list | v1 |
| Picture of the planned unit class; generic picture when unknown | Later |

### Search and share

| Requirement | Phase |
| --- | --- |
| Search stations by name or CRS and see a live departure list | v1 |
| Search a train by headcode or by origin, destination and time | v1 |
| Create a read-only share link for the selected journey, with no account | v1 |
| Anyone with the link sees that train's live map and card in the browser | v1 |
| Link expires when the journey ends (plus a short grace period, length to be decided) and the share record is deleted | v1 |
| Save a regular commute; push alerts | Later |
| Search a unit number | Later |

## Acceptance tests

These are the definition of done for v1. Latency and accuracy figures are proposed targets, not measured ones, and can be tightened after the spike.

| ID | Given | When | Then |
| --- | --- | --- | --- |
| MAP-1 | The web app is open and the worker is connected to the live feeds | The user views the map of a GB area with running passenger trains | Those trains appear as directional markers on the line geometry, with station dots |
| MAP-2 | A train marker is visible | The user taps or selects it | The train card opens for that service |
| CARD-1 | A train card is open for a running service | Darwin has a schedule, predictions or a cancellation for it | The card shows headcode, origin and destination, scheduled and expected times, delay or cancellation, calling points, position in words, and freshness |
| SEARCH-1 | The user is on the search view | They type a station name or CRS code and pick a result | They see a live departure list for that station |
| SEARCH-2 | The user is on the search view | They search by headcode, or by origin, destination and time, and pick a result | The matching train card opens |
| SHARE-1 | A traveller is viewing a running train and has no account in the app | They create a share link and sends it to someone | The recipient opens the link in a browser, with no account and no install, and sees a read-only live map and card for that train |
| SHARE-2 | A share link exists for a journey that has now arrived at its destination, and any agreed grace period has passed | Anyone opens the link | They see a simple 'this journey has ended' page, not live location, and the share record has been deleted |
| SHARE-3 | A share link is still live | A visitor uses it | The view is scoped to that journey (centred on that train), and creating or opening a link does not require an account |
| FRESH-1 (proposed) | The web app is open on a live train | A new position or prediction is applied on the server | The open map and card update within 10 seconds, and the card shows the age of the last real report (and 'estimated' when the position is interpolated) |
| LOAD-1 (proposed) | The user is on a 4G connection | They open the map on a populated area | Visible trains in the current view appear in under 1.5 seconds from a cached snapshot, then live updates follow |
| POS-1 (proposed) | A train has a mapped TD berth | A berth step arrives | The marker is placed on that signal section of the track, not on a straight line between stations |
| PHONE-1 | The user is on an iPhone-sized browser viewport | They use the map, a train card, search and a share link | The layout is usable without a desktop; primary controls are reachable |
| ATTR-1 | A visitor opens the app or a share link | They look at the page | National Rail is credited, the app is not described as official, and no operator, National Rail or Network Rail logos are shown unless permission is confirmed |
| A11Y-1 | A user relies on a screen reader or reduced motion | They move through the map and train card | Markers and the card have text labels; status is not colour-only; animations respect reduced-motion |

## Architecture

Streaming feeds need a process that stays connected. Vercel functions and Supabase Edge Functions are not always-on, so a small worker is required. The worker writes into Supabase; the web app reads through Supabase Realtime and does not hold feed credentials.

```mermaid
flowchart TB
  nr["Network Rail feeds<br/><small>STOMP: TD, TRUST, VSTP; SCHEDULE over HTTP</small>"]
  rdm["Rail Data Marketplace<br/><small>Kafka: Darwin Push Port, Allocation and Consist</small>"]
  ref["Static reference<br/><small>SMART, CORPUS, Track Model or OpenStreetMap</small>"]
  worker["Always-on worker<br/><small>cloud server once secured; an always-on machine until then</small>"]
  norm["Normaliser and positions<br/><small>Join identities; berth or interpolate</small>"]
  sb["Supabase free tier<br/><small>Postgres plus Realtime</small>"]
  web(["Vercel Hobby web app<br/><small>Mobile-friendly map, card, search, share links</small>"])
  you(("Traveller<br/><small>phone browser</small>"))
  friends(("Family and friends<br/><small>Share link, no account</small>"))

  nr --> worker
  rdm --> worker
  ref -- "daily load" --> norm
  worker --> norm
  norm --> sb
  sb -- "Realtime and reads" --> web
  web --> you
  web -- "expires after the journey" --> friends
```

- **Web app:** Vercel Hobby. Free, non-commercial only. Fits a hobby project; no ads, payments or donations.
- **Backend:** Supabase free tier: Postgres and Realtime. Two active projects, 500 MB database, 200 concurrent Realtime connections, 2 million Realtime messages a month. A free project pauses after one week of inactivity, so the worker should keep it awake.
- **Worker:** Preferred home is a small cloud server, after it has been secured (a later decision; do not expose it until then).
- **Free fallback:** Until the cloud server is ready, run the worker on an always-on machine for the spike and local development. Do not sign up for a paid worker host. A public always-on ingest still needs the cloud server or another £0 host, chosen later.
- **Budget:** £0 on extra tools and hosting. Ask before anything paid. Use the free vercel.app address, not a paid domain.

> [!NOTE]
> **Realtime volume.** A national map that broadcasts every train update to every open browser could blow the free Realtime caps (100 messages per second, 2 million per month). The worker should write compact snapshots, and the app should subscribe only to the current map view or to one shared train, not to every train in the country.

## Data sources

### What each source gives

| Source | Gives | Live? | Powers |
| --- | --- | --- | --- |
| Darwin Push Port | Predicted and actual times, platforms, cancellations and reasons, schedule changes | Yes, push | Train card, departures |
| Darwin Timetable files | Daily timetable and reference data, used with Push Port | Daily | Calling points, reason text |
| Network Rail TD | Which headcode is in which signal section (berth steps) | Yes, up to 6,000 msgs/min | Map positions |
| Network Rail TRUST | Movements at timing points, activations, cancellations | Yes, up to 600 msgs/min | Last reported at, delay, identity matching |
| SCHEDULE and VSTP | Full timetable daily, plus late-notice schedules | Daily plus live | Service identity, interpolation |
| SMART and CORPUS | Berth-to-location mapping; location code lookups | Static | Turning berths into places |
| Passenger Train Allocation and Consist | Units planned to form each train, about every 5 minutes | Near-live | Train pictures later |
| NR Track Model or OpenStreetMap | Track geometry for lines and snapping | Static | Map lines, interpolation path |

### Access, licence and cost

| Source | Access | Licence and rules | Cost |
| --- | --- | --- | --- |
| Darwin Push Port and Timetable | Rail Data Marketplace (Kafka) | NRE variation of OGL. Credit National Rail. Push feeds have no high-volume usage charge or cap. NRE guidelines also ask for a 'Powered by National Rail Enquiries' logo — see the open question below. | Free |
| Network Rail TD, TRUST, VSTP, SCHEDULE | publicdatafeeds.networkrail.co.uk; STOMP on port 61618, static files over HTTP | Network Rail open data terms. No Network Rail, National Rail or operator logos; never call the app official. Accounts capped at 1,000 users, first come first served. No availability guarantee. | Free |
| Allocation and Consist | Rail Data Marketplace | Product-specific terms; check redistribution limits on sign-up | Free registration |
| NR Track Model | Rail Data Marketplace | Reported as OGL v3; confirm on sign-up | Free |
| OpenStreetMap | Overpass or extracts | ODbL; credit OpenStreetMap contributors | Free |

Darwin's pull webservice (OpenLDBWS) is free up to 5 million requests per 28-day railway period, with a default cap of 5,000 requests an hour, and is not needed if Push Port is running. Realtime Trains is an optional prototype shortcut only (free tier is non-commercial, 10 requests a minute); v1 should use the official feeds and must not take a paid plan.

## Putting a train on the map

| Approach | How | Accuracy |
| --- | --- | --- |
| TD berths to coordinates | Each TD step names a signal berth; SMART maps berths to locations, then the berth is placed on the track geometry | Best available: the train is somewhere in one signal section, updated within seconds. SMART does not give coordinates and does not cover every berth, so some placement is manual |
| TRUST events plus timetable | Last timing-point report plus scheduled run time to the next point, interpolated along the track | Good on a steady run; drifts when a train stops at a signal between points |
| Darwin forecasts | Interpolate between the last actual and the next predicted time | Smooth but predictive, not observed |
| Hybrid (recommended) | TD where berths are mapped; TRUST and Darwin interpolation elsewhere; animate between updates; label estimated | What other UK live maps describe doing |

The hard engineering problem is identity: TD only carries a four-character headcode, which is not unique, so it must be joined to the TRUST train ID and Darwin's RID through the schedule UID and date. That join is part of the spike, not an afterthought.

## How we will build it

- **Who builds:** Coding agents, supervised and reviewed by the maintainer.
- **Method:** Design and verify properly, then implement. Requirements are tightened here first, then handed over.
- **Repos:** GitHub. No push to main, and no public deploy, without the maintainer's OK.
- **Money:** £0 extra. Stop and ask before any paid sign-up, paid plan or paid domain.

## Milestones

1. **Spike: feed access and trains on a map**  
   Register for Network Rail feeds and the Rail Data Marketplace (the maintainer signs up; agents do not). Ingest TD, TRUST and Darwin. Prove identity matching for a sample of services. Show live trains on a map, even if some positions are interpolated. Decide share-link expiry grace period. Re-estimate the rest of v1 from what the spike teaches.
2. **v1 web app**  
   National live map, train card, search, journey share links that expire and clean up, attribution, mobile-friendly layout. Host the app on Vercel Hobby. Worker stays on the always-on machine until the cloud server is secured. Preview deploys are fine; a public production deploy needs the maintainer's OK.
3. **Harden the worker and positions**  
   Secure the cloud server, then move the worker there. Improve berth mapping. Watch Supabase Realtime and database use so the free tier holds.
4. **Later, only if wanted**  
   Train-unit pictures from the Allocation feed, saved commutes, a native app, then accounts, Passport and Friends.

## Risks and open questions

- **The cloud server is not secured yet** — Status: **Open** (warning)  
  Do not put feed credentials or a public ingest on it until it has been locked down. Until then, run the worker on the always-on machine. How we secure the cloud server is a later decision.
- **Share-link grace period** — Status: **Open**  
  The link should die after the journey, but 'after' needs a length (for example, a short window after arrival so friends can still see that it arrived). Decide during the spike.
- **National Rail attribution versus logo ban** — Status: **Open** (warning)  
  NRE's developer guidelines ask for a 'Powered by National Rail Enquiries' logo. Network Rail's feed terms ban using Network Rail, National Rail and train-company logos. Use plain-text credit at first, and confirm logo rules when registering.
- **Network Rail account cap** — Status: **Risk** (warning)  
  Feed accounts are limited to 1,000 users, first come first served. Register early. There is still no availability SLA on any feed, so the app must tolerate gaps.
- **Identity matching and berth coverage** — Status: **Risk** (warning)  
  Headcodes are not unique, and not every berth is mapped. The hybrid approach is sound, but national coverage will be uneven at first. Label estimated positions clearly.
- **Supabase free-tier limits** — Status: **Risk** (warning)  
  500 MB database, 200 Realtime connections, 2 million Realtime messages a month, and pause after a week idle. Compact updates and prune stored data. Do not archive raw feeds in the free database.
- **Allocation accuracy, when pictures come later** — Status: **Later**  
  Allocations are planned, not observed. If pictures ship later, label them as planned during disruption.

## Background research

Kept from the earlier reverse-engineering of the Live Caltrain app and from the SWR-first draft. Useful context; not v1 scope.

### What the source app does

| Element | What it shows | Basis |
| --- | --- | --- |
| Full-screen map | Dark map, line, station dots, a triangle marker moving along the line | Observed |
| Train card | Operator logo, train number, delay, scheduled versus expected times, progress, train render, last stop, freshness | Observed |
| Search | Floating search button | Observed |
| Friends / share | Friends 'like Flighty'; author said a journey can be shared with someone without the app | Author posts; whether that uses accounts is unknown |
| Passport and profile | Tab and avatar, suggesting a journey log and accounts | Inferred |

### Existing UK apps and the gap

| Product | What it does |
| --- | --- |
| Signalbox, Traksy, TransitRadar | Live GB maps, often with more enthusiast detail |
| TrainMapper | Live positions including freight, boards, unit allocations; iOS |
| Realtime Trains, National Rail, Trainline | Running data, boards and journey planning |

The gap this project aims at is a calm, commuter-first live map plus a share link that works with no account. That is a product choice, not a claim that no UK map is good.

### SWR notes (pilot area context only)

- **TRUST business code:** HY (sector 84)
- **ATOC code:** SW
- **Island Line:** Separate codes: business HZ, sector 85, ATOC IL
- **Allocation feed:** SWR and Island Line are marked as GEMINI users

SWR is no longer the product boundary, but these codes help when testing on the Wessex pilot area. Rolling-stock pictures (Classes 701, 450, 444, 458/4, 159, 158, 484; Class 455 withdrawn) can wait until after v1.

## Sources

- [Live Caltrain tracker (original post)](https://x.com/alistaiir/status/2117127665312497820) — x.com
- [TestFlight and Friends post](https://x.com/alistaiir/status/2121869599880982858) — x.com
- [Darwin data feeds](https://www.nationalrail.co.uk/developers/darwin-data-feeds/) — nationalrail.co.uk
- [Darwin usage charging](https://assets.nationalrail.co.uk/e8xgegruud3g/1FMZaTCkitl5TXLHyEAEvw/a493521c9d9a4e90c012bfce5b16363a/Usage_Charging_Document_v06-01.pdf) — nationalrail.co.uk
- [NRE developer guidelines (attribution)](https://assets.nationalrail.co.uk/e8xgegruud3g/GEAgXQtvWvn0myHWMMk5N/45afd9a7f370135b9b399c2e2777fc0f/Developer_Guidelines_v_06-01.pdf) — nationalrail.co.uk
- [About the Network Rail feeds](https://wiki.openraildata.com/index.php/About_the_Network_Rail_feeds) — Open Rail Data Wiki
- [Network Rail open data feeds terms](https://www.networkrail.co.uk/who-we-are/transparency-and-ethics/transparency/open-data-feeds/) — networkrail.co.uk
- [Vercel fair use (Hobby is non-commercial)](https://vercel.com/docs/limits/fair-use-guidelines) — vercel.com
- [Supabase pricing and free tier](https://supabase.com/pricing) — supabase.com
- [Supabase Realtime limits](https://supabase.com/docs/guides/realtime/limits) — supabase.com
- [Realtime Trains data products](https://www.realtimetrains.co.uk/about/developer/) — realtimetrains.co.uk
- [TransitRadar data sources](https://transitradar.co.uk/data) — transitradar.co.uk
- [Signalbox Live Train Map](https://www.signalbox.io/news/live-train-map-britain) — signalbox.io
