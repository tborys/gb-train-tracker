/** Journey search (SEARCH-2) over the demo timetable. */
import { MIN } from '@gbtt/shared';
import { instancesDepartingBetween, observe, type TrainSearchHit } from '@gbtt/shared/mock';

export function mockJourneys(fromCrs: string, toCrs: string, departAfter: number | null, now: number): TrainSearchHit[] {
  const t0 = departAfter ?? now - 10 * MIN;
  const from = fromCrs.toUpperCase();
  const to = toCrs.toUpperCase();
  const hits: TrainSearchHit[] = [];
  for (const inst of instancesDepartingBetween(t0 - 6 * 60 * MIN, t0 + 3 * 60 * MIN)) {
    const a = inst.calls.findIndex((c) => c.isPublic && c.st.crs === from);
    if (a < 0) continue;
    const b = inst.calls.findIndex((c, i) => i > a && c.isPublic && c.st.crs === to);
    if (b < 0) continue;
    const dep = inst.calls[a]!.schedDep;
    if (dep < t0 || dep >= t0 + 3 * 60 * MIN) continue;
    hits.push({
      serviceId: inst.serviceId,
      headcode: inst.headcode,
      operator: inst.pattern.operator,
      origin: inst.calls[a]!.st.name,
      destination: inst.calls[b]!.st.name,
      departs: dep,
      status: observe(inst, now).status,
    });
  }
  return hits.sort((x, y) => x.departs - y.departs).slice(0, 10);
}
