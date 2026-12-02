<p align="center">
  <img src="docs/images/desktop-london.jpg" alt="Live trains across London on a dark map, each train a glowing dot on its line" width="100%">
</p>

<p align="center">
  <b>Every passenger train in Great Britain, live on a calm map. Share the one you are on with a link.</b><br>
  No app, no account.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-111?style=flat-square" alt="MIT licence"></a>
  <img src="https://img.shields.io/badge/Next.js-16-000?style=flat-square&logo=nextdotjs" alt="Next.js">
  <img src="https://img.shields.io/badge/TypeScript-strict-3178c6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/Supabase-Postgres%20%2B%20Realtime-3ecf8e?style=flat-square&logo=supabase&logoColor=white" alt="Supabase">
  <img src="https://img.shields.io/badge/Kafka-Darwin%20Push%20Port-231f20?style=flat-square&logo=apachekafka" alt="Kafka">
  <img src="https://img.shields.io/badge/data-Network%20Rail%20%7C%20National%20Rail-8a5cf6?style=flat-square" alt="Data from Network Rail and National Rail">
  <img src="https://img.shields.io/badge/status-personal%20project-f59e0b?style=flat-square" alt="Status: personal project">
</p>

<p align="center"><a href="https://gb-train-tracker.vercel.app"><b>gb-train-tracker.vercel.app</b></a></p>

> A personal, unofficial and non commercial project built on open rail data. Not affiliated with Network Rail, National Rail Enquiries, the Rail Delivery Group or any train operator.

---

<p align="center">
  <img src="docs/images/desktop-card.jpg" alt="A train card for a South Western Railway service: calling points, platforms and expected times next to the map" width="100%">
</p>

## What you get

- **Live map.** Every passenger train in GB, moving along the real track.
- **Train card.** Calling points, platforms, expected times and delays.
- **Departures and search.** A station, a headcode or "York to London".
- **Share links.** Send the train you're on. No account, and the link expires after arrival.

<p align="center">
  <img src="docs/images/phone-national.jpg" alt="The national map on a phone" width="24%">
  <img src="docs/images/phone-departures.jpg" alt="Clapham Junction departures on a phone" width="24%">
  <img src="docs/images/phone-card.jpg" alt="A train card on a phone with expected times" width="24%">
  <img src="docs/images/phone-share.jpg" alt="A shared journey as the recipient sees it" width="24%">
</p>

<p align="center">
  <img src="docs/images/desktop-departures.jpg" alt="London Waterloo departures with platforms and a platform change" width="49%">
  <img src="docs/images/desktop-national.jpg" alt="The whole of Great Britain with every live train" width="49%">
</p>

## How it works

<p align="center">
  <img src="docs/images/how-it-works.svg" alt="Network Rail STOMP and Darwin Kafka feed a worker with SQLite, which publishes to Supabase Postgres and Realtime; the Next.js app on Vercel reads through a CDN cache and browsers get live moves over a WebSocket" width="100%">
</p>

1. A Node worker reads Network Rail feeds (STOMP) and National Rail's Darwin (Kafka).
2. It works out where each train is and publishes to Supabase and Realtime.
3. The Next.js app on Vercel shows the map, cached on the CDN.

More detail in the [technical design](docs/design.md).

## Run it yourself

Demo mode needs no accounts:

```sh
npm install
npm run demo
```

Then open http://127.0.0.1:3000.

For live data you need Network Rail and Darwin accounts, plus a Supabase project. Copy `.env.example` to `.env` and fill in the values; the example file has no real credentials. The [runbook](docs/runbook.md) has the full setup. Coding agents start at [AGENTS.md](AGENTS.md).

## Licence

Code: [MIT](LICENSE). Data keeps its own terms: Network Rail open data (Open Government Licence), National Rail Enquiries Darwin (non-commercial), NaPTAN (OGL) and © OpenStreetMap contributors. Details in [NOTICE](NOTICE).
