import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { httpRpc, supabaseSource, supabaseSourceFromEnv } from './supabase-source.ts';

describe('Supabase RPC over HTTPS', () => {
  it('posts named arguments to PostgREST with the anon key', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response('[]', { status: 200 });
    }) as unknown as typeof fetch;
    assert.deepEqual(await httpRpc('https://x.supabase.co/', 'anon-key', fake)('departures', { crs: 'YRK' }), []);
    assert.equal(seen[0]!.url, 'https://x.supabase.co/rest/v1/rpc/departures');
    assert.equal((seen[0]!.init.headers as Record<string, string>).apikey, 'anon-key');
    assert.equal(seen[0]!.init.body, '{"crs":"YRK"}');
  });

  it('turns an HTTP error into a thrown error', async () => {
    const fake = (async () => new Response('nope', { status: 404 })) as unknown as typeof fetch;
    await assert.rejects(httpRpc('https://x.supabase.co', 'k', fake)('snapshot', {}), /snapshot failed: 404/);
  });

  it('needs the URL and anon key', () => {
    assert.throws(() => supabaseSourceFromEnv({}), /SUPABASE_URL/);
    assert.equal(supabaseSourceFromEnv({ NEXT_PUBLIC_SUPABASE_URL: 'https://x', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'k' }).mode, 'supabase');
  });
});

describe('Supabase source: track segment', () => {
  const now = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  const train = (id: string, seg: unknown) => ({ id, hc: '1D10', o: 'WATRLMN', d: 'GUILDFD', lat: 51.3, lon: -0.5, brg: 90, m: 'trust_interp', obs: iso(now - 60_000), pt: 'x', st: 'running', seg });

  it('maps the snapshot seg with the same rules as the local source', async () => {
    const src = supabaseSource(async () => ({
      heartbeat: { last_seen: iso(now), mode: 'live' },
      trains: [train('A', { f: 'YORK', t: 'BRKWD', r: 240_000 }), train('B', { f: 'YORK', t: 'BRKWD', r: 2_000 }), train('C', null), train('D', { f: 'YORK' })],
    }));
    const segs = (await src.snapshot(now)).trains.map((t) => [t.serviceId, t.segment]);
    assert.deepEqual(segs, [
      ['A', { from: 'YORK', to: 'BRKWD', runMs: 240_000 }],
      ['B', { from: 'YORK', to: 'BRKWD', runMs: 30_000 }],
      ['C', undefined],
      ['D', undefined],
    ]);
  });

  it('maps the card position row columns', async () => {
    const position = { lat: 51.3, lon: -0.5, bearing: 90, method: 'trust_interp', observed_at: iso(now - 60_000), position_text: 'x', from_tiploc: 'YORK', to_tiploc: 'BRKWD', run_ms: 240_000 };
    const src = supabaseSource(async () => ({ service: { status: 'running', origin_tiploc: 'WATRLMN', destination_tiploc: 'GUILDFD' }, calls: [], position }));
    assert.deepEqual((await src.card('A', now))!.position?.segment, { from: 'YORK', to: 'BRKWD', runMs: 240_000 });
  });
});

describe('Supabase source: journeys from several stations', () => {
  const row = (id: string, dep: string) => ({ service_id: id, headcode: '1A01', operator: 'X', origin: 'o', destination: 'd', dep_sched: dep, status: 'running' });

  it('calls search_journeys_any once', async () => {
    const calls: string[] = [];
    const src = supabaseSource(async (fn, args) => {
      calls.push(`${fn} ${JSON.stringify(args)}`);
      return [row('S1', '2026-11-19T18:50:00Z')];
    });
    assert.deepEqual((await src.journeysAny(['WAT', 'CLJ'], ['SNG'], null, 0)).map((h) => h.serviceId), ['S1']);
    assert.deepEqual(calls, ['search_journeys_any {"from_crs":["WAT","CLJ"],"to_crs":["SNG"]}']);
  });

  it('falls back to one search_journeys per pair while the migration is not applied', async () => {
    const src = supabaseSource(async (fn, args) => {
      if (fn === 'search_journeys_any') throw new Error('Supabase RPC search_journeys_any failed: 404 {"code":"PGRST202"}');
      if (args.from_crs === 'WAT') return [row('S1', '2026-11-19T18:50:00Z')];
      if (args.from_crs === 'CLJ') return [row('S1', '2026-11-19T18:57:00Z'), row('S2', '2026-11-19T18:40:00Z')];
      return [];
    });
    const hits = await src.journeysAny(['WAT', 'CLJ'], ['SNG'], null, 0);
    assert.deepEqual(hits.map((h) => [h.serviceId, new Date(h.departs).toISOString()]), [
      ['S2', '2026-11-19T18:40:00.000Z'],
      ['S1', '2026-11-19T18:50:00.000Z'],
    ]);
  });

  it('does not hide other errors', async () => {
    const src = supabaseSource(async () => {
      throw new Error('Supabase RPC search_journeys_any failed: 500 boom');
    });
    await assert.rejects(src.journeysAny(['WAT'], ['SNG'], null, 0), /500 boom/);
  });
});
