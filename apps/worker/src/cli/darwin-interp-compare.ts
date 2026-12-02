/**
 * Evidence for darwin_interp (M3-T4): on a COPY of the worker's database,
 * place every estimated train twice, with and without Darwin's forecasts, and
 * say which trains change method and by how much.
 *
 *   node apps/worker/src/cli/darwin-interp-compare.ts <copy.sqlite> [later-copy.sqlite]
 *
 * The live state is restored from the copy as a restarted worker would, at the
 * time of the copy's newest position row. TD fixes live only in memory, so
 * trains the copy shows as `td_berth` are left out of the switch count (TD
 * keeps priority), and used instead as ground truth: where would each method
 * have put a train that TD saw at that moment?
 *
 * With a later copy (taken 15 to 30 min after the first), each train's
 * predicted arrival at its next public stop (TRUST: departure + booked run;
 * Darwin: its forecast) is compared with the actual arrival TRUST reported.
 *
 * It writes to the copy (schema upgrades, nothing else). Never point it at the live file.
 */
import { computePlacement, distanceM, INTERP_CLAMP, londonParts, MIN, type EngineCall, type Placement } from '@gbtt/shared';
import { openDb } from '../db.ts';
import { Pipeline } from '../pipeline.ts';
import type { LiveService } from '../engine/state.ts';

const [file, later] = process.argv.slice(2);
if (!file || /data\/gbtt\.sqlite$/.test(file)) {
  process.stderr.write('usage: darwin-interp-compare.ts <copy.sqlite> [later-copy.sqlite] (a copy, never the live file)\n');
  process.exit(2);
}

const db = openDb(file);
const now = Number((db.prepare('SELECT max(computed_at) AS t FROM train_position').get() as { t: number }).t);
const live = new Map(
  (db.prepare('SELECT service_id, method, lat, lon FROM train_position').all() as Array<{ service_id: string; method: string; lat: number; lon: number }>).map((r) => [r.service_id, r]),
);
const p = new Pipeline(db, { darwin: true });
p.trust.restore(londonParts(now).date);
p.darwin!.refresh(p.state);

const noDarwin = (calls: readonly EngineCall[]) => calls.map((c) => ({ ...c, darwinArr: undefined, darwinDep: undefined, darwinDelayed: undefined }));
const place = (s: LiveService, calls: readonly EngineCall[]): Placement | null => {
  if (!s.paths) s.paths = s.calls.slice(0, -1).map((c, i) => p.paths.get(c.tiploc, s.calls[i + 1]!.tiploc));
  return computePlacement({ calls, status: s.status, now, paths: s.paths });
};
/** next public call after the placement's segment start, and both predicted arrivals there */
function predictions(s: LiveService, pl: Placement): { index: number; trust: number; darwin?: number } | null {
  const a = s.calls[pl.fromIndex]!;
  const dep = a.actDep;
  const schedA = a.schedDep ?? a.schedArr;
  if (dep === undefined || schedA === undefined) return null;
  for (let k = pl.fromIndex + 1; k < s.calls.length; k++) {
    const c = s.calls[k]!;
    if (!c.isPublic) continue;
    const sk = c.schedArr ?? c.schedDep;
    if (sk === undefined) return null;
    return { index: k, trust: dep + (sk - schedA), darwin: c.darwinArr ?? c.darwinDep };
  }
  return null;
}

/** how far along its segment an interpolated placement is, in minutes of booked running */
const progressMin = (pl: Placement, booked: number) => (Math.max(0, Math.min(INTERP_CLAMP, (now - pl.observedAt) / pl.runMs!)) * booked) / MIN;
/** a segment faster than 240 km/h in a straight line has wrong coordinates (a pre-existing reference data issue) */
const badGeometry = (s: LiveService, pl: Placement) => {
  const a = s.calls[pl.fromIndex]!, b = s.calls[pl.toIndex]!;
  return distanceM(a, b) / Math.max(MIN / 2, pl.runMs!) > 4000 / MIN;
};

const quant = (xs: number[], q: number) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
};
const summary = (xs: number[], unit: string, digits = 0) =>
  xs.length ? `n=${xs.length} median ${quant(xs, 0.5).toFixed(digits)}${unit}, p75 ${quant(xs, 0.75).toFixed(digits)}${unit}, p90 ${quant(xs, 0.9).toFixed(digits)}${unit}, max ${Math.max(...xs).toFixed(digits)}${unit}` : 'n=0';

const methods = { with: {} as Record<string, number>, without: {} as Record<string, number> };
const switched: number[] = [];
const shiftMin: number[] = [];
let badGeo = 0;
const switchedDiffMin: number[] = [];
const sameMethodMoved: number[] = [];
const tdErr = { trust: [] as number[], darwin: [] as number[] };
const preds: Array<{ serviceId: string; tiploc: string; trust: number; darwin: number }> = [];
let estimated = 0;
let withRid = 0;

for (const s of p.state.byId.values()) {
  const w = place(s, s.calls);
  const wo = place(s, noDarwin(s.calls));
  if (!w || !wo) continue;
  const lv = live.get(s.serviceId);
  if (lv?.method === 'td_berth') {
    // ground truth: the TD position the live worker had for it
    if (w.method === 'darwin_interp' && wo.method === 'trust_interp' && !badGeometry(s, wo)) {
      tdErr.darwin.push(distanceM(w, lv));
      tdErr.trust.push(distanceM(wo, lv));
    }
    continue;
  }
  if (!lv) continue; // not on the live map (removed or never placed)
  estimated++;
  if (s.calls.some((c) => c.darwinArr !== undefined || c.darwinDep !== undefined || c.darwinDelayed)) withRid++;
  methods.with[w.method] = (methods.with[w.method] ?? 0) + 1;
  methods.without[wo.method] = (methods.without[wo.method] ?? 0) + 1;
  if (w.method !== wo.method) {
    shiftMin.push(progressMin(w, wo.runMs!) - progressMin(wo, wo.runMs!));
    if (badGeometry(s, wo)) badGeo++;
    else switched.push(distanceM(w, wo));
    const pr = predictions(s, w);
    if (pr?.darwin !== undefined) {
      switchedDiffMin.push((pr.darwin - pr.trust) / MIN);
      preds.push({ serviceId: s.serviceId, tiploc: s.calls[pr.index]!.tiploc, trust: pr.trust, darwin: pr.darwin });
    }
  } else if (distanceM(w, wo) > 1) sameMethodMoved.push(distanceM(w, wo));
}

const out: string[] = [];
out.push(`copy at ${new Date(now).toISOString()} (London ${londonParts(now).hour}:${String(londonParts(now).minute).padStart(2, '0')}); ${p.state.byId.size} services restored`);
out.push(`estimated trains on the live map (not td_berth): ${estimated}, with Darwin times on at least one call: ${withRid}`);
out.push(`methods without Darwin: ${JSON.stringify(methods.without)}`);
out.push(`methods with Darwin:    ${JSON.stringify(methods.with)}`);
out.push(`switched trust_interp -> darwin_interp: ${shiftMin.length}`);
out.push(`  shift along the segment, in minutes of booked running (+ = further on): ${summary(shiftMin, ' min', 2)}, min ${Math.min(...shiftMin).toFixed(2)} min`);
out.push(`  |shift| (min): ${summary(shiftMin.map(Math.abs), ' min', 2)}`);
out.push(`  position change (m), leaving out ${badGeo} segments with impossible coordinates: ${summary(switched, ' m')}`);
out.push(`  moved more than 100 m: ${switched.filter((d) => d > 100).length}, more than 500 m: ${switched.filter((d) => d > 500).length}`);
out.push(`  Darwin minus TRUST expected arrival at the next public stop (min): ${summary(switchedDiffMin, ' min', 1)}`);
out.push(`  Darwin earlier: ${switchedDiffMin.filter((d) => d < 0).length}, same: ${switchedDiffMin.filter((d) => d === 0).length}, later: ${switchedDiffMin.filter((d) => d > 0).length}`);
out.push(`same method, position moved anyway: ${sameMethodMoved.length}`);
out.push(`TD ground truth (trains TD placed at this moment that Darwin would otherwise move), distance to the TD position:`);
out.push(`  trust_interp: ${summary(tdErr.trust, ' m')}`);
out.push(`  darwin_interp: ${summary(tdErr.darwin, ' m')}`);
out.push(`  darwin closer: ${tdErr.darwin.filter((d, i) => d < tdErr.trust[i]! - 1).length}, trust closer: ${tdErr.darwin.filter((d, i) => d > tdErr.trust[i]! + 1).length}`);

if (later) {
  const db2 = openDb(later);
  const q = db2.prepare('SELECT arr_actual, dep_actual, arr_sched, dep_sched FROM service_call WHERE service_id = ? AND tiploc = ? ORDER BY seq');
  const err = { trust: [] as number[], darwin: [] as number[] };
  let darwinBetter = 0, trustBetter = 0, tie = 0;
  /** where the two disagree by 2 min or more: the disruption case Darwin is for */
  const apart = { trust: [] as number[], darwin: [] as number[], darwinBetter: 0, trustBetter: 0 };
  for (const x of preds) {
    const rows = q.all(x.serviceId, x.tiploc) as Array<Record<string, number | null>>;
    // the row whose booked time is nearest the prediction (a TIPLOC can appear twice)
    const r = rows.sort((a, b) => Math.abs((a.arr_sched ?? a.dep_sched ?? 0) - x.trust) - Math.abs((b.arr_sched ?? b.dep_sched ?? 0) - x.trust))[0];
    const actual = r?.arr_actual ?? r?.dep_actual;
    if (actual == null) continue;
    const et = Math.abs(x.trust - actual) / MIN, ed = Math.abs(x.darwin - actual) / MIN;
    err.trust.push(et);
    err.darwin.push(ed);
    if (Math.abs(x.darwin - x.trust) >= 2 * MIN) {
      apart.trust.push(et);
      apart.darwin.push(ed);
      if (ed < et - 0.25) apart.darwinBetter++;
      else if (et < ed - 0.25) apart.trustBetter++;
    }
    if (ed < et - 0.25) darwinBetter++;
    else if (et < ed - 0.25) trustBetter++;
    else tie++;
  }
  out.push(`later copy: actual arrival at that next stop known for ${err.trust.length} of ${preds.length} switched trains`);
  out.push(`  |error| TRUST estimate: ${summary(err.trust, ' min', 1)}, mean ${(err.trust.reduce((a, b) => a + b, 0) / (err.trust.length || 1)).toFixed(2)} min`);
  out.push(`  |error| Darwin forecast: ${summary(err.darwin, ' min', 1)}, mean ${(err.darwin.reduce((a, b) => a + b, 0) / (err.darwin.length || 1)).toFixed(2)} min`);
  out.push(`  Darwin closer: ${darwinBetter}, TRUST closer: ${trustBetter}, within 15 s: ${tie}`);
  out.push(`  where they disagree by 2 min or more: TRUST ${summary(apart.trust, ' min', 1)}; Darwin ${summary(apart.darwin, ' min', 1)}; Darwin closer ${apart.darwinBetter}, TRUST closer ${apart.trustBetter}`);
}
process.stdout.write(out.join('\n') + '\n');
