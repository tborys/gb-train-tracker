/** Network Rail-shaped train cards for component tests and the evidence screenshots. */
import { MIN, type CallView, type ServiceCard, type TrainView } from '@gbtt/shared';

/** 17 Nov 2026 17:00 in London (GMT). */
export const T = Date.UTC(2026, 10, 17, 17, 0);

const STOPS: [tiploc: string, name: string, min: number, platform?: string][] = [
  ['WATRLMN', 'London Waterloo', 0, '9'],
  ['CLPHMJC', 'Clapham Junction', 7, '10'],
  ['SURBITN', 'Surbiton', 16, '2'],
  ['YORK', 'York', 26, '1'],
  ['GUILDFD', 'Guildford', 36, '5'],
];

/** The 16:40 Waterloo to Guildford. `passedUpTo` stops have departed; delays apply to what is still to come. */
function calls(opts: { delay?: number; passedUpTo?: number; cancelledFrom?: number; cancelledBefore?: number } = {}): CallView[] {
  const start = T - 20 * MIN;
  const d = (opts.delay ?? 0) * MIN;
  const passedUpTo = opts.passedUpTo ?? -1;
  return STOPS.map(([tiploc, name, min, platform], i) => {
    const sched = start + min * MIN;
    const first = i === 0;
    const last = i === STOPS.length - 1;
    const passed = i <= passedUpTo;
    const cancelled = (opts.cancelledFrom !== undefined && i > opts.cancelledFrom) || (opts.cancelledBefore !== undefined && i < opts.cancelledBefore);
    const call: CallView = { tiploc, name, crs: undefined, platform, isPublic: true, cancelled, passed };
    if (!first) call.schedArr = sched - MIN;
    if (!last) call.schedDep = sched;
    if (passed) {
      if (!first) call.actArr = call.schedArr! + d;
      call.actDep = call.schedDep! + d;
    } else if (!cancelled && passedUpTo >= 0) {
      if (call.schedArr !== undefined) call.expArr = call.schedArr + d;
      if (call.schedDep !== undefined) call.expDep = call.schedDep + d;
    }
    return call;
  });
}

const base = {
  serviceId: 'W12345:2026-11-17',
  headcode: '2G40',
  operator: 'South Western Railway',
  category: 'OO',
  origin: { tiploc: 'WATRLMN', name: 'London Waterloo', crs: 'WAT' },
  destination: { tiploc: 'GUILDFD', name: 'Guildford', crs: 'GLD' },
  destSchedArr: T + 15 * MIN,
  demo: false,
} satisfies Partial<ServiceCard>;

function position(over: Partial<TrainView> = {}): TrainView {
  return {
    serviceId: base.serviceId,
    headcode: base.headcode,
    operator: base.operator,
    origin: base.origin,
    destination: base.destination,
    lat: 51.39,
    lon: -0.3,
    bearing: 225,
    method: 'td_berth',
    label: 'live',
    observedAt: T - 40_000,
    positionText: 'Leaving Surbiton',
    delayMin: 0,
    status: 'running',
    state: 'normal',
    ...over,
  };
}

export const FIXTURES = {
  onTime: { ...base, status: 'running', delayMin: 0, calls: calls({ passedUpTo: 2 }), position: position() },
  late: {
    ...base,
    status: 'running',
    delayMin: 7,
    calls: calls({ delay: 7, passedUpTo: 1 }),
    position: position({ method: 'trust_interp', label: 'estimated', observedAt: T - 4 * MIN, positionText: 'Between Clapham Junction and Surbiton', delayMin: 7 }),
  },
  cancelled: {
    ...base,
    status: 'cancelled',
    delayMin: null,
    calls: calls({ cancelledBefore: 99 }),
    position: null,
    cancelledAt: base.origin,
    endedAt: T - 25 * MIN,
    endedReason: 'cancelled',
  },
  partCancelledRunning: {
    ...base,
    status: 'running',
    delayMin: 12,
    calls: calls({ delay: 12, passedUpTo: 2, cancelledFrom: 3 }),
    position: position({ method: 'trust_interp', label: 'estimated', observedAt: T - MIN, positionText: 'Between Surbiton and York', delayMin: 12 }),
    cancelledAt: { tiploc: 'YORK', name: 'York', crs: 'YRK' },
  },
  partCancelled: {
    ...base,
    status: 'terminated',
    delayMin: 12,
    calls: calls({ delay: 12, passedUpTo: 2, cancelledFrom: 3 }),
    position: null,
    cancelledAt: { tiploc: 'YORK', name: 'York', crs: 'YRK' },
    endedAt: T - 2 * MIN,
    endedReason: 'terminated',
  },
  scheduled: {
    ...base,
    headcode: '1G52',
    category: 'XX',
    status: 'scheduled',
    delayMin: null,
    calls: calls().map((c) => ({ ...c, schedArr: c.schedArr && c.schedArr + 40 * MIN, schedDep: c.schedDep && c.schedDep + 40 * MIN })),
    position: null,
  },
  // milestone 3: Darwin forecasts, a platform alteration and a reason (M3-AC2, M3-AC3)
  darwinLate: {
    ...base,
    status: 'running',
    delayMin: 6,
    darwin: true,
    lateReason: 'This train has been delayed by a fault with the signalling system',
    calls: calls({ delay: 6, passedUpTo: 1 }).map((c, i) => {
      if (i === 2) return { ...c, expArr: c.schedArr! + 4 * MIN, expDep: c.schedDep! + 5 * MIN }; // Darwin recovers some time
      if (i === 3) return { ...c, platform: '4', bookedPlatform: '1' };
      if (i === 4) return { ...c, expArr: undefined, delayed: true };
      return c;
    }),
    position: position({ method: 'trust_interp', label: 'estimated', observedAt: T - 2 * MIN, positionText: 'Between Clapham Junction and Surbiton', delayMin: 6 }),
  },
  darwinCancelled: {
    ...base,
    status: 'activated',
    delayMin: null,
    darwin: true,
    cancelReason: 'This train has been cancelled because of a shortage of train crew',
    calls: calls({ cancelledBefore: 99 }),
    position: null,
  },
} satisfies Record<string, ServiceCard>;

export type FixtureName = keyof typeof FIXTURES;
