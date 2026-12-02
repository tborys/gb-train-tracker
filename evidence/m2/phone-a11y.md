# Milestone 2, T9: phone layout and accessibility (M2-AC16 PHONE-1, M2-AC19 A11Y-1)

All files below are in `evidence/m2/phone-a11y/`. Taken on 17 Nov 2026.

## How to reproduce

```sh
npx playwright install chromium          # once
E2E_EVIDENCE=1 npm run e2e               # builds, runs next start in mock mode on port 3219, writes the files below
```

`npm run e2e` alone runs the same checks without writing files.

## Playwright run

25 passed, 5 skipped (the phone-only specs skip on the desktop project). Projects: `desktop` (1280×800) and `mobile` (390×844, touch). The reduced-motion and trains-as-text tests also passed three times in a row each (`--repeat-each=3`, 30 of 30).

## Screenshots at 390×844 (mock data)

| View | File |
|---|---|
| Map: search, List and Guide at the bottom, credits below them | `mobile-map.png` |
| Train card in the half-height sheet, with the paused banner forced on | `mobile-card.png` |
| Search results opening upwards; "Cancelled from Wimbledon" for a train cut short | `mobile-search.png` |
| Share view | `mobile-share.png` |
| Ended page | `mobile-ended.png` |

The card screenshot also shows the status badges: each has text and a shape (▶ Running, ▲ 2 min late, ○ Estimated).

## axe-core

`@axe-core/playwright` 4.14, tags wcag2a, wcag2aa, wcag21a, wcag21aa, wcag22aa and best-practice. Reports: `<project>-axe-<view>.json` for map, card, search, share and ended, on both projects. **0 violations of any impact** in all 10 scans (the gate fails on serious or critical). The one finding on the first run was the Share button's contrast (4.35:1); its blue is now `#2350e0` with white text (6.37:1).

## Reduced motion

`e2e/a11y.spec.ts` › reduced motion. Every snapshot poll returns the same frozen snapshot until the test moves all trains 0.03° north, then the train canvas is sampled every 100 ms for 3 s. With `prefers-reduced-motion: reduce` emulated: 2 distinct frames (before and after the jump). Without the preference (control): 18 to 20 distinct frames (the glide). The bottom sheet's computed `transition-duration` is `0s` under the preference.

## Station dots and headcode labels (live data copy)

Read-only copy of the live SQLite (`.backup` to `/tmp`), app in `DATA_MODE=sqlite`, desktop, paused banner showing because the copy's heartbeat was old.

- `/api/stations` returns 2,705 station TIPLOCs; the map now draws 2,671 dots. Clapham Junction: 5 TIPLOCs, 1 dot. Kings Cross: 4 TIPLOCs, 1 dot.
- `desktop-labels-london-z9.png` and `desktop-labels-london-z11.png`: no headcode is drawn over a station name. Where a headcode would collide below its marker it tries above, right and left; if all four collide it is not drawn. In central London at zoom 9 most headcodes give way to station names; by zoom 11 most show.
