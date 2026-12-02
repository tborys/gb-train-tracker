/**
 * npm run track-paths -- [--db data/gbtt.sqlite] [--out apps/web/public/geo/paths]
 * Writes the cached TIPLOC-to-TIPLOC track paths (from npm run geometry) as
 * shard files the map loads for the area in view, so trains move along the line.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { shardPaths } from '../apps/web/lib/track.ts';

const { values } = parseArgs({ options: { db: { type: 'string' }, out: { type: 'string' } } });
const db = new DatabaseSync(values.db ?? process.env.GBTT_DB_PATH ?? 'data/gbtt.sqlite', { readOnly: true });
const out = values.out ?? 'apps/web/public/geo/paths';
const rows = (db.prepare('SELECT from_tiploc, to_tiploc, coords FROM tiploc_path').all() as Array<{ from_tiploc: string; to_tiploc: string; coords: string }>).map((r) => ({
  from: r.from_tiploc,
  to: r.to_tiploc,
  coords: (JSON.parse(r.coords) as Array<[number, number]>).map(([lon, lat]) => ({ lat, lon })),
}));
const shards = shardPaths(rows);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
let bytes = 0;
for (const [file, shard] of shards) {
  const body = JSON.stringify(shard);
  bytes += body.length;
  writeFileSync(join(out, file), body);
}
writeFileSync(join(out, 'index.json'), JSON.stringify([...shards.keys()].sort()));
console.log(`paths: ${rows.length}, shards: ${shards.size}, ${(bytes / 1e6).toFixed(1)} MB`);
