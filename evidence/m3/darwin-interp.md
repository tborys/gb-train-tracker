# darwin_interp on live data (M3-T4, M3-AC6)

Copies of the live worker database (`data/gbtt.sqlite` + `-wal`) taken on Wednesday 18 Nov 2026, evening peak, compared with
`node apps/worker/src/cli/darwin-interp-compare.ts <copy> [later copy]`. Each estimated train is placed twice at the copy's time, with and without Darwin's times.

## Summary

- About 87% of `trust_interp` trains switch to `darwin_interp` (288 of 336 at 18:34, 286 of 325 at 18:56). `trust_at` and `td_berth` are unchanged.
- Most barely move: the median shift is nil and 90% move by under 0.7 min of running (under about 1.4 km). The largest real shifts are 3 to 5 min of running.
- Accuracy is a near tie on an ordinary evening, slightly in Darwin's favour:
  - against TD at that moment (537 trains TD saw, placed by each method as if TD were stale): Darwin closer for 199, TRUST for 165, median 1.9 km against 2.0 km;
  - against the actual arrival at the next stop 20 min later (232 trains): mean error 1.41 min (Darwin) against 1.47 min (TRUST). Where the two disagree by 2 min or more (25 trains), Darwin's p75 error is 3.0 min against 4.5 min and its worst 8 min against 11 min.
- Decision: without a fresh TD berth, `darwin_interp` takes precedence over `trust_interp` whenever Darwin has a usable time for the next public stop. It is no worse in normal running and better where it disagrees, which is the disruption case it is for (design 4.2).

Large straight-line distances on a few trains come from wrong TIPLOC coordinates (for example a 729 km "segment" into Marylebone), a reference data issue that predates Darwin; those segments are left out of the metre figures.

## 18:34 copy

```
copy at 2026-11-18T18:34:29.883Z (London 18:34); 4374 services restored
estimated trains on the live map (not td_berth): 473, with Darwin times on at least one call: 467
methods without Darwin: {"trust_interp":336,"trust_at":137}
methods with Darwin:    {"darwin_interp":288,"trust_interp":48,"trust_at":137}
switched trust_interp -> darwin_interp: 288
  shift along the segment, in minutes of booked running (+ = further on): n=288 median 0.00 min, p75 0.00 min, p90 0.39 min, max 5.40 min, min -1.37 min
  |shift| (min): n=288 median 0.00 min, p75 0.32 min, p90 0.58 min, max 5.40 min
  position change (m), leaving out 10 segments with impossible coordinates: n=278 median 0 m, p75 564 m, p90 1433 m, max 25014 m
  moved more than 100 m: 119, more than 500 m: 74
  Darwin minus TRUST expected arrival at the next public stop (min): n=288 median 0.0 min, p75 0.5 min, p90 1.5 min, max 18.0 min
  Darwin earlier: 104, same: 75, later: 109
same method, position moved anyway: 0
TD ground truth (trains TD placed at this moment that Darwin would otherwise move), distance to the TD position:
  trust_interp: n=543 median 1998 m, p75 4037 m, p90 8692 m, max 132249 m
  darwin_interp: n=543 median 1999 m, p75 4034 m, p90 9107 m, max 119186 m
  darwin closer: 180, trust closer: 163
```

## 18:56 copy, with actual arrivals from a 19:16 copy

```
copy at 2026-11-18T18:56:07.908Z (London 18:56); 4289 services restored
estimated trains on the live map (not td_berth): 437, with Darwin times on at least one call: 434
methods without Darwin: {"trust_interp":325,"trust_at":112}
methods with Darwin:    {"darwin_interp":286,"trust_at":112,"trust_interp":39}
switched trust_interp -> darwin_interp: 286
  shift along the segment, in minutes of booked running (+ = further on): n=286 median 0.00 min, p75 0.08 min, p90 0.38 min, max 3.22 min, min -1.43 min
  |shift| (min): n=286 median 0.00 min, p75 0.31 min, p90 0.67 min, max 3.22 min
  position change (m), leaving out 6 segments with impossible coordinates: n=280 median 0 m, p75 555 m, p90 1298 m, max 11223 m
  moved more than 100 m: 131, more than 500 m: 73
  Darwin minus TRUST expected arrival at the next public stop (min): n=286 median 0.0 min, p75 0.5 min, p90 1.5 min, max 6.5 min
  Darwin earlier: 122, same: 59, later: 105
same method, position moved anyway: 0
TD ground truth (trains TD placed at this moment that Darwin would otherwise move), distance to the TD position:
  trust_interp: n=537 median 1969 m, p75 3950 m, p90 7571 m, max 126594 m
  darwin_interp: n=537 median 1904 m, p75 4067 m, p90 6947 m, max 134501 m
  darwin closer: 199, trust closer: 165
later copy: actual arrival at that next stop known for 232 of 286 switched trains
  |error| TRUST estimate: n=232 median 1.0 min, p75 1.5 min, p90 4.0 min, max 12.0 min, mean 1.47 min
  |error| Darwin forecast: n=232 median 1.0 min, p75 2.0 min, p90 4.0 min, max 13.0 min, mean 1.41 min
  Darwin closer: 90, TRUST closer: 87, within 15 s: 55
  where they disagree by 2 min or more: TRUST n=25 median 2.0 min, p75 4.5 min, p90 6.0 min, max 11.0 min; Darwin n=25 median 2.0 min, p75 3.0 min, p90 5.0 min, max 8.0 min; Darwin closer 12, TRUST closer 10
```
