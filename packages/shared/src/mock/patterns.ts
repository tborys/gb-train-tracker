/**
 * Demo timetable: repeating service patterns on real GB routes. Each pattern
 * departs every `headway` minutes, aligned to the UTC epoch (+`offset`), so the
 * timetable repeats forever and every instance is deterministic.
 *
 * Call tuples: [tiploc, arr, dep] = stop (minutes after origin departure),
 *              [tiploc, t]        = passing point.
 */
export type CallSpec = [string, number, number] | [string, number];

export interface MockPattern {
  id: string;
  /** two-character prefix of the 6-character demo train UID */
  uid: string;
  operator: string;
  atoc: string;
  /** headcode prefix, e.g. '1B'; the last two digits come from the instance number */
  headcode: string;
  headway: number;
  offset: number;
  /** TD-covered area with SMART-mapped berths (pilot: Wessex) -> "live" positions */
  tdLive: boolean;
  calls: CallSpec[];
  /** planned stock as the timetable gives it: CIF power type and timing load */
  stock: { powerType: string; timingLoad?: string };
  /** every Nth instance is cancelled at call `atIndex` (0 = never leaves the origin) */
  cancel?: { every: number; atIndex: number };
  /** TRUST reports stop after this call index (a reporting gap -> stale marker) */
  staleAfterIndex?: number;
  /** demo-guide note shown in the UI */
  note?: string;
}

const SWR_FAST: CallSpec[] = [
  ['WATRLMN', 0, 0], ['VAUXHLM', 3], ['CLPHMJM', 6], ['WDON', 10], ['SURBITN', 14], ['WEYBDGE', 19],
  ['WOKING', 24, 25], ['BRKWD', 29], ['FRNBRMN', 34], ['FLEET', 37], ['HOOK', 41], ['BSNGSTK', 46, 47],
  ['WRTHJN', 50], ['MICHDVR', 56], ['WNCHSTR', 63, 64], ['SHAWFD', 67], ['ESTLEGH', 70], ['SOTPKWY', 72, 73],
  ['STDENYS', 76], ['SOTON', 80, 80],
];
const SWR_SEMI: CallSpec[] = [
  ['WATRLMN', 0, 0], ['VAUXHLM', 3], ['CLPHMJM', 6, 7], ['WDON', 11], ['SURBITN', 15, 16], ['WALTON', 21, 22],
  ['WEYBDGE', 25, 26], ['WBYFLET', 29, 30], ['WOKING', 33, 35], ['BRKWD', 39, 40], ['FRNBRMN', 45, 46],
  ['FLEET', 50, 51], ['WNCHFLD', 55, 56], ['HOOK', 59, 60], ['BSNGSTK', 67, 67],
];
const SWR_STOPPER: CallSpec[] = [
  ['WATRLMN', 0, 0], ['VAUXHLM', 3, 4], ['CLPHMJM', 7, 8], ['EARLFLD', 10, 11], ['WDON', 13, 14],
  ['RAYNSPK', 16, 17], ['NEWMLDN', 19, 20], ['BRYLNDS', 21, 22], ['SURBITN', 24, 25], ['ESHER', 28, 29],
  ['HERSHAM', 31, 32], ['WALTON', 34, 35], ['WEYBDGE', 38, 39], ['BYFLANH', 41, 42], ['WBYFLET', 44, 45],
  ['WOKING', 49, 49],
];
const SWR_GUILDFORD: CallSpec[] = [
  ['WATRLMN', 0, 0], ['VAUXHLM', 3], ['CLPHMJM', 6, 7], ['WDON', 11], ['SURBITN', 14, 15], ['WEYBDGE', 20],
  ['WOKING', 26, 28], ['WORPLDJ', 31], ['GUILDFD', 35, 35],
];
const ECML: CallSpec[] = [
  ['KNGX', 0, 0], ['FNPK', 5], ['STEVNGE', 19], ['HITCHIN', 22], ['SANDY', 31], ['HNTNGDN', 39], ['PBRO', 47, 49],
  ['GRANTHM', 69, 70], ['NWRKNG', 81, 82], ['RETFORD', 94], ['DONC', 107, 108], ['YORK', 129, 132], ['THIRSK', 146],
  ['DRLNGTN', 160, 161], ['DRHM', 177, 178], ['NWCSTLE', 191, 194], ['MRPTH', 207], ['ALNMTH', 218, 219],
  ['BRWCKUT', 239, 240], ['DUNBAR', 257], ['EDINBUR', 275, 275],
];
const WCML_MAN: CallSpec[] = [
  ['EUSTON', 0, 0], ['WATFDJ', 13], ['MKNSCEN', 31, 32], ['RUGBY', 49], ['NNTN', 58], ['TMWTHLL', 69],
  ['LCHTTVL', 74], ['COLWICH', 84], ['STOKEOT', 99, 100], ['MACLSFD', 117, 118], ['STKP', 130, 131],
  ['MNCRPIC', 141, 141],
];
const WCML_GLC: CallSpec[] = [
  ['EUSTON', 0, 0], ['WATFDJ', 13], ['MKNSCEN', 30], ['RUGBY', 47], ['NNTN', 56], ['TMWTHLL', 66], ['LCHTTVL', 71],
  ['STAFFRD', 83], ['CREWE', 98, 100], ['WRNGTBQ', 121, 122], ['WIGANNW', 132, 133], ['PRST', 148, 150],
  ['LANCSTR', 166, 167], ['OXENHLM', 181, 182], ['PENRITH', 208, 209], ['CARLILE', 225, 227], ['LCKRBIE', 246],
  ['CRSTRSJ', 275], ['MOTHRWL', 289], ['GLGC', 300, 300],
];
const GWML: CallSpec[] = [
  ['PADTON', 0, 0], ['EALINGB', 6], ['SLOUGH', 13], ['MDNHEAD', 17], ['TWYFORD', 21], ['RDNGSTN', 25, 27],
  ['DIDCOTP', 39, 40], ['SWINDON', 55, 57], ['CHPNHAM', 69, 70], ['BATHSPA', 82, 84], ['BRSTLTM', 96, 96],
];
const EG: CallSpec[] = [
  ['EDINBUR', 0, 0], ['HAYMRKT', 4, 5], ['EDINPKS', 9, 10], ['LNLTHGW', 19, 20], ['POLMONT', 24],
  ['FALKRKH', 28, 29], ['CROY', 38, 39], ['LENZIE', 43], ['GLGQHL', 50, 50],
];

/** The same route in the opposite direction, keeping run times. */
export function reverseCalls(calls: CallSpec[]): CallSpec[] {
  const last = calls[calls.length - 1]!;
  const total = last.length === 3 ? last[2] : last[1];
  return [...calls].reverse().map((c): CallSpec => (c.length === 3 ? [c[0], total - c[2], total - c[1]] : [c[0], total - c[1]]));
}

export const MOCK_PATTERNS: MockPattern[] = [
  { id: 'swr-sou-down', stock: { powerType: 'EMU', timingLoad: '444' }, uid: 'W1', operator: 'South Western Railway', atoc: 'SW', headcode: '1B', headway: 30, offset: 5, tdLive: true, calls: SWR_FAST },
  { id: 'swr-sou-up', stock: { powerType: 'EMU', timingLoad: '444' }, uid: 'W2', operator: 'South Western Railway', atoc: 'SW', headcode: '1A', headway: 30, offset: 10, tdLive: true, calls: reverseCalls(SWR_FAST) },
  { id: 'swr-bsk-down', stock: { powerType: 'EMU', timingLoad: '450' }, uid: 'W3', operator: 'South Western Railway', atoc: 'SW', headcode: '2B', headway: 30, offset: 20, tdLive: true, calls: SWR_SEMI },
  { id: 'swr-bsk-up', stock: { powerType: 'EMU', timingLoad: '450' }, uid: 'W4', operator: 'South Western Railway', atoc: 'SW', headcode: '2A', headway: 30, offset: 2, tdLive: true, calls: reverseCalls(SWR_SEMI) },
  {
    id: 'swr-wok-down', stock: { powerType: 'EMU', timingLoad: '701' }, uid: 'W5', operator: 'South Western Railway', atoc: 'SW', headcode: '2D', headway: 30, offset: 12, tdLive: true, calls: SWR_STOPPER,
    cancel: { every: 4, atIndex: 4 }, note: 'Every 4th Waterloo–Woking stopper is cancelled at Wimbledon',
  },
  { id: 'swr-wok-up', stock: { powerType: 'EMU', timingLoad: '701' }, uid: 'W6', operator: 'South Western Railway', atoc: 'SW', headcode: '2C', headway: 30, offset: 27, tdLive: true, calls: reverseCalls(SWR_STOPPER) },
  {
    id: 'swr-gld-down', stock: { powerType: 'EMU', timingLoad: '450' }, uid: 'W7', operator: 'South Western Railway', atoc: 'SW', headcode: '2J', headway: 30, offset: 27, tdLive: false, calls: SWR_GUILDFORD,
    note: 'Guildford trains run where TD berths are not mapped, so they show as estimated',
  },
  { id: 'swr-gld-up', stock: { powerType: 'EMU', timingLoad: '450' }, uid: 'W8', operator: 'South Western Railway', atoc: 'SW', headcode: '2K', headway: 30, offset: 14, tdLive: false, calls: reverseCalls(SWR_GUILDFORD) },
  { id: 'lner-down', stock: { powerType: 'EMU', timingLoad: '801' }, uid: 'E1', operator: 'LNER', atoc: 'GR', headcode: '1S', headway: 30, offset: 0, tdLive: false, calls: ECML },
  { id: 'lner-up', stock: { powerType: 'EMU', timingLoad: '801' }, uid: 'E2', operator: 'LNER', atoc: 'GR', headcode: '1E', headway: 30, offset: 15, tdLive: false, calls: reverseCalls(ECML) },
  { id: 'avanti-man-down', stock: { powerType: 'EMU', timingLoad: '390' }, uid: 'V1', operator: 'Avanti West Coast', atoc: 'VT', headcode: '1H', headway: 20, offset: 0, tdLive: false, calls: WCML_MAN },
  { id: 'avanti-man-up', stock: { powerType: 'EMU', timingLoad: '390' }, uid: 'V2', operator: 'Avanti West Coast', atoc: 'VT', headcode: '1A', headway: 20, offset: 15, tdLive: false, calls: reverseCalls(WCML_MAN) },
  { id: 'avanti-glc-down', stock: { powerType: 'EMU', timingLoad: '390' }, uid: 'V3', operator: 'Avanti West Coast', atoc: 'VT', headcode: '1S', headway: 60, offset: 30, tdLive: false, calls: WCML_GLC },
  { id: 'avanti-glc-up', stock: { powerType: 'EMU', timingLoad: '390' }, uid: 'V4', operator: 'Avanti West Coast', atoc: 'VT', headcode: '1M', headway: 60, offset: 40, tdLive: false, calls: reverseCalls(WCML_GLC) },
  {
    id: 'gwr-bri-down', stock: { powerType: 'EMU', timingLoad: '800' }, uid: 'G1', operator: 'Great Western Railway', atoc: 'GW', headcode: '1C', headway: 30, offset: 0, tdLive: false, calls: GWML,
    cancel: { every: 6, atIndex: 0 }, note: 'Every 6th Paddington–Bristol is cancelled before departure',
  },
  { id: 'gwr-bri-up', stock: { powerType: 'EMU', timingLoad: '800' }, uid: 'G2', operator: 'Great Western Railway', atoc: 'GW', headcode: '1A', headway: 30, offset: 0, tdLive: false, calls: reverseCalls(GWML) },
  { id: 'sr-eg-west', stock: { powerType: 'EMU', timingLoad: '385' }, uid: 'S1', operator: 'ScotRail', atoc: 'SR', headcode: '1R', headway: 15, offset: 0, tdLive: false, calls: EG },
  { id: 'sr-eg-east', stock: { powerType: 'EMU', timingLoad: '385' }, uid: 'S2', operator: 'ScotRail', atoc: 'SR', headcode: '1Q', headway: 15, offset: 7, tdLive: false, calls: reverseCalls(EG) },
  {
    id: 'sr-eg-gap', stock: { powerType: 'DMU', timingLoad: 'E' }, uid: 'S3', operator: 'ScotRail', atoc: 'SR', headcode: '2R', headway: 20, offset: 3, tdLive: false, calls: EG,
    staleAfterIndex: 3, note: 'This service stops reporting after Linlithgow, so its marker goes stale (faded) and then disappears',
  },
];
