/**
 * Side-view drawing of the train planned for a service (its timetable class
 * or power type), for the train card. Our own simplified drawings by family:
 * no photos, logos or liveries. What runs on the day may differ, and the
 * caption says so.
 */

type Nose = 'long' | 'pointed' | 'flat' | 'round' | 'loco';
type Roof = 'pantograph' | 'exhaust' | 'both' | 'none';

export interface ArtFamily {
  nose: Nose;
  /** passenger doors per side of each car */
  doors: 2 | 3;
  roof: Roof;
}

const FAMILIES = {
  intercity: { nose: 'long', doors: 2, roof: 'pantograph' },
  bimodeIntercity: { nose: 'long', doors: 2, roof: 'both' },
  tilting: { nose: 'pointed', doors: 2, roof: 'pantograph' },
  metro: { nose: 'flat', doors: 3, roof: 'pantograph' },
  regional: { nose: 'flat', doors: 2, roof: 'pantograph' },
  thirdRailMetro: { nose: 'flat', doors: 3, roof: 'none' },
  thirdRailRegional: { nose: 'flat', doors: 2, roof: 'none' },
  dieselUnit: { nose: 'round', doors: 2, roof: 'exhaust' },
  bimodeUnit: { nose: 'round', doors: 2, roof: 'both' },
  highSpeedTrain: { nose: 'long', doors: 2, roof: 'exhaust' },
  locomotive: { nose: 'loco', doors: 2, roof: 'exhaust' },
  electricLocomotive: { nose: 'loco', doors: 2, roof: 'pantograph' },
} as const satisfies Record<string, ArtFamily>;

export type FamilyKey = keyof typeof FAMILIES;

const BY_CLASS: Record<string, FamilyKey> = {};
const add = (family: FamilyKey, classes: string) => {
  for (const c of classes.split(' ')) BY_CLASS[c] = family;
};
add('intercity', '395 801 810');
add('bimodeIntercity', '800 802 805');
add('tilting', '390 807');
add('metro', '345 378 700 710 717 720');
add('regional', '317 318 319 320 321 322 323 331 333 334 350 357 360 365 370 380 385 386 387 397 745');
add('thirdRailMetro', '455 456 465 466 507 508 701 707 777');
add('thirdRailRegional', '375 376 377 444 450 484');
add('dieselUnit', '139 142 143 144 150 153 155 156 158 159 165 166 168 170 171 172 175 180 185 195 196 197 220 221 222');
add('bimodeUnit', '755 756 768 769');

const BY_POWER: Record<string, { family: FamilyKey; label: string }> = {
  EMU: { family: 'regional', label: 'electric unit' },
  EML: { family: 'regional', label: 'electric unit' },
  DMU: { family: 'dieselUnit', label: 'diesel unit' },
  DEM: { family: 'dieselUnit', label: 'diesel unit' },
  HST: { family: 'highSpeedTrain', label: 'high speed train' },
  D: { family: 'locomotive', label: 'locomotive-hauled train' },
  ED: { family: 'locomotive', label: 'locomotive-hauled train' },
  E: { family: 'electricLocomotive', label: 'locomotive-hauled train' },
};

export interface TrainArtChoice {
  family: FamilyKey;
  caption: string;
  /** short accessible name of the drawing */
  alt: string;
}

/** Which drawing to show and what to say, or null when the timetable says nothing about the train. */
export function trainArt(plannedClass: string | undefined, powerType: string | undefined): TrainArtChoice | null {
  const byPower = powerType ? BY_POWER[powerType] : undefined;
  const classFamily = plannedClass ? BY_CLASS[plannedClass] : undefined;
  const family = classFamily ?? byPower?.family;
  if (!family) return null;
  const what = plannedClass ? `Class ${plannedClass}` : byPower!.label;
  return { family, caption: `Planned: ${what}. The train running may differ.`, alt: `Drawing of a ${plannedClass ? `class ${plannedClass} train` : byPower!.label}` };
}

export type Shape =
  | { part: 'rail'; d: string }
  | { part: 'body' | 'cab' | 'roof' | 'underfloor' | 'door'; d: string }
  | { part: 'window'; x: number; y: number; w: number; h: number }
  | { part: 'wheel'; cx: number; cy: number; r: number }
  | { part: 'headlight'; cx: number; cy: number };

export const ART_WIDTH = 360;
export const ART_HEIGHT = 66;
const ROOF = 15, FLOOR = 47, RAIL = 57;

function bodyPath(x0: number, x1: number, nose: Nose | 'coach'): string {
  const r = 5;
  const tail = `L${x1 - r},${ROOF} Q${x1},${ROOF} ${x1},${ROOF + r} L${x1},${FLOOR}`;
  switch (nose) {
    case 'long':
      return `M${x0 + 46},${ROOF} ${tail} L${x0 + 4},${FLOOR} Q${x0},${FLOOR} ${x0},${FLOOR - 4} L${x0},${FLOOR - 7} C${x0 + 6},${ROOF + 12} ${x0 + 22},${ROOF} ${x0 + 46},${ROOF} Z`;
    case 'pointed':
      return `M${x0 + 40},${ROOF} ${tail} L${x0 + 8},${FLOOR} L${x0},${FLOOR - 9} C${x0 + 10},${ROOF + 10} ${x0 + 22},${ROOF} ${x0 + 40},${ROOF} Z`;
    case 'round':
      return `M${x0 + 14},${ROOF} ${tail} L${x0 + 3},${FLOOR} Q${x0},${FLOOR} ${x0},${FLOOR - 3} L${x0},${ROOF + 12} Q${x0 + 1},${ROOF} ${x0 + 14},${ROOF} Z`;
    case 'flat':
      return `M${x0 + 7},${ROOF} ${tail} L${x0 + 2},${FLOOR} L${x0},${FLOOR - 2} L${x0 + 2},${ROOF + 4} Q${x0 + 3},${ROOF} ${x0 + 7},${ROOF} Z`;
    case 'loco':
      return `M${x0 + 8},${ROOF - 2} ${tail.replace(`L${x1 - r},${ROOF}`, `L${x1 - r},${ROOF - 2}`)} L${x0 + 2},${FLOOR} L${x0},${FLOOR - 3} L${x0 + 3},${ROOF + 3} Q${x0 + 4},${ROOF - 2} ${x0 + 8},${ROOF - 2} Z`;
    case 'coach':
      return `M${x0 + r},${ROOF} ${tail} L${x0},${FLOOR} L${x0},${ROOF + r} Q${x0},${ROOF} ${x0 + r},${ROOF} Z`;
  }
}

/** The drawing as plain shapes: the lead vehicle, front to the left, and the next two cars fading out. */
export function trainArtShapes(key: FamilyKey): Shape[] {
  const f: ArtFamily = FAMILIES[key];
  const out: Shape[] = [{ part: 'rail', d: `M0,${RAIL} H${ART_WIDTH}` }];
  const cars: Array<[number, number, Nose | 'coach']> = [
    [8, 156, f.nose],
    [160, 308, 'coach'],
    [312, 460, 'coach'],
  ];
  cars.forEach(([x0, x1, nose], i) => {
    out.push({ part: 'body', d: bodyPath(x0, x1, nose) });
    const loco = nose === 'loco';
    const doorAt = loco ? [] : (f.doors === 3 ? [0.22, 0.52, 0.82] : [i === 0 ? 0.2 : 0.12, 0.88]).map((p) => x0 + (x1 - x0) * p);
    const front = nose === 'long' ? 52 : nose === 'pointed' ? 46 : nose === 'coach' ? 10 : 18;
    if (loco) {
      // engine room: grilles instead of passenger windows
      for (let gx = x0 + 34; gx < x1 - 30; gx += 14) out.push({ part: 'door', d: `M${gx},${ROOF + 8} v14 M${gx + 4},${ROOF + 8} v14` });
    } else {
      const wx0 = x0 + front, wx1 = x1 - 10;
      const edges = [wx0, ...doorAt.filter((d) => d > wx0 + 7 && d < wx1).flatMap((d) => [d - 7, d + 7]), wx1];
      for (let k = 0; k + 1 < edges.length; k += 2) {
        const a = edges[k]!, b = edges[k + 1]!;
        if (b - a < 8) continue;
        const n = Math.max(1, Math.round((b - a) / 20));
        const w = (b - a) / n;
        for (let j = 0; j < n; j++) out.push({ part: 'window', x: a + j * w + 1.5, y: ROOF + 7, w: w - 3, h: 9 });
      }
      for (const d of doorAt) if (d > x0 + front - 6) out.push({ part: 'door', d: `M${d - 4.5},${FLOOR - 2} V${ROOF + 6} H${d + 4.5} V${FLOOR - 2} Z` });
    }
    if (i === 0) {
      if (nose === 'long') out.push({ part: 'cab', d: `M${x0 + 14},${ROOF + 12} C${x0 + 22},${ROOF + 5} ${x0 + 32},${ROOF + 3} ${x0 + 44},${ROOF + 3} L${x0 + 44},${ROOF + 12} Z` });
      else if (nose === 'pointed') out.push({ part: 'cab', d: `M${x0 + 10},${ROOF + 13} C${x0 + 18},${ROOF + 5} ${x0 + 28},${ROOF + 3} ${x0 + 38},${ROOF + 3} L${x0 + 38},${ROOF + 13} Z` });
      else if (nose === 'round') out.push({ part: 'cab', d: `M${x0 + 3},${ROOF + 12} Q${x0 + 4},${ROOF + 4} ${x0 + 14},${ROOF + 4} L${x0 + 14},${ROOF + 13} L${x0 + 3},${ROOF + 13} Z` });
      else out.push({ part: 'cab', d: `M${x0 + 3.5},${ROOF + 4} h8 v11 h-8 Z` });
      out.push({ part: 'headlight', cx: x0 + 3, cy: FLOOR - 6 });
    }
    for (const bx of [x0 + 22, x1 - 22]) for (const dx of [-6, 6]) out.push({ part: 'wheel', cx: bx + dx, cy: RAIL - 4, r: 3.6 });
    const pantographOn = loco ? 0 : 1;
    if ((f.roof === 'pantograph' || f.roof === 'both') && i === pantographOn) out.push({ part: 'roof', d: `M${x0 + 40},${ROOF - (loco ? 2 : 0)} l10,-8 l10,8 M${x0 + 44},${ROOF - (loco ? 11 : 9)} h12` });
    if ((f.roof === 'exhaust' || f.roof === 'both') && i === 0) out.push({ part: 'roof', d: `M${x0 + 70},${ROOF - (loco ? 2 : 0)} v-4 h6 v4` });
    if ((f.roof === 'exhaust' || f.roof === 'both') && !loco && nose !== 'long') out.push({ part: 'underfloor', d: `M${x0 + 60},${FLOOR} h34 v5 h-34 Z` });
  });
  return out;
}

const ACCENTS = ['#5fd0a8', '#f0a35e', '#7fb2f0', '#e98bb8', '#c3d66b', '#b59cf0', '#66cbd9', '#f07f7f'];

/** A steady accent per operator from our own palette (not the operator's livery). */
export function operatorAccent(operator: string): string {
  let h = 0;
  for (let i = 0; i < operator.length; i++) h = (h * 31 + operator.charCodeAt(i)) >>> 0;
  return ACCENTS[h % ACCENTS.length]!;
}
