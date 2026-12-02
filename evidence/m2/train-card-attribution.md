# Milestone 2: train card states and attribution (tasks T4 and T10)

All at 390×844 (device scale 2), taken 17 Nov 2026 with headless Chrome.

## Train card states (M2-AC3)

The five card states are rendered from the fixtures in `apps/web/components/card-fixtures.ts` (the same ones `TrainCard.test.ts` checks), with the CSS of the production build, as the phone bottom sheet. Live Network Rail data has no part-cancelled or not-yet-activated train on demand, so fixtures are the only repeatable source.

| State | File |
| --- | --- |
| On time, live position, next stop | `card-on-time-390.png` |
| 7 min late, scheduled struck through, estimated position | `card-late-390.png` |
| Cancelled | `card-cancelled-390.png` |
| Part cancelled (cancelled from York) | `card-part-cancelled-390.png` |
| Not yet activated (scheduled) | `card-scheduled-390.png` |
| Card opened from the map, production build in mock mode | `mock-card-from-map-390.png` |

## Attribution (M2-AC18)

Production build (`npm run build`, `next start`, `DATA_MODE=mock`).

| What | File |
| --- | --- |
| Map page, about sheet open | `about-sheet-390.png` |
| Share page, footer inside the card sheet, about sheet open | `share-page-about-390.png` |
| Ended page with the credits | `share-ended-attribution-390.png` |

Automated: `apps/web/components/Attribution.test.ts` (texts present, no image assets besides the app icon, nothing called official) and `apps/web/components/TrainCard.test.ts` (card states, badges never colour only).
