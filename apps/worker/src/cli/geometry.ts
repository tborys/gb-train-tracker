/**
 * npm run geometry -- --input rail.geojsonseq [--out apps/web/public/geo] [--db data/gbtt.sqlite]
 * Offline build; see src/geometry/build.ts for how to produce the input with osmium.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openDb } from '../db.ts';
import { buildGeometry, readLineFeatures } from '../geometry/build.ts';

const { values } = parseArgs({ options: { input: { type: 'string' }, out: { type: 'string' }, db: { type: 'string' } } });
if (!values.input) {
  console.error('usage: npm run geometry -- --input rail.geojsonseq [--out apps/web/public/geo] [--db data/gbtt.sqlite]');
  process.exit(2);
}
const db = openDb(values.db ?? process.env.GBTT_DB_PATH ?? 'data/gbtt.sqlite');
const features = await readLineFeatures(values.input);
const r = buildGeometry(db, features);
const out = values.out ?? 'apps/web/public/geo';
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'rail-lines.geojson'), JSON.stringify(r.lines));
writeFileSync(join(out, 'stations.geojson'), JSON.stringify(r.stations));
console.log(`lines: ${r.lines.features.length}, snapped TIPLOCs: ${r.snapped}, unsnapped: ${r.unsnapped.length}, paths cached: ${r.paths}`);
if (r.unsnapped.length) console.log(`unsnapped sample: ${r.unsnapped.slice(0, 20).join(', ')}`);
db.close();
