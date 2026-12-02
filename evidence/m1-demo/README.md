# M1 demo evidence (mock data, 15 Nov 2026)

Headless Chrome (puppeteer-core) against `npm run demo` on 127.0.0.1:3000.

- `desktop-map-T0.png`, `desktop-map-T60.png`: 1440×900, about 60 s apart (demo trains move)
- `mobile-map.png`: 390×844 @2x, mobile emulation
- `mobile-share.png`, `desktop-share.png`: `/s/demo` share view following one train
- `share-expired.png`: `/s/demo?demoExpiry=60s` reloaded after 65 s: "This journey has ended"

Demo data only, not live Network Rail data.
