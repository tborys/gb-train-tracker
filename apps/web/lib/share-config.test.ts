import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { shareConfig } from './share-config.ts';

const supa = { DATA_MODE: 'supabase', NEXT_PUBLIC_SUPABASE_URL: 'https://x.supabase.co', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'k' };

describe('shareConfig', () => {
  it('demo mode needs nothing; Supabase mode hands out the public URL and key', () => {
    assert.deepEqual(shareConfig({}), { mode: 'mock' });
    assert.deepEqual(shareConfig(supa), { mode: 'supabase', url: 'https://x.supabase.co', anonKey: 'k' });
    assert.deepEqual(shareConfig({ DATA_MODE: 'supabase' }), { mode: 'off' });
  });

  it('GBTT_REALTIME=off keeps sharing but turns Realtime off, so the browser polls', () => {
    for (const v of ['off', 'OFF', '0', 'false']) {
      assert.deepEqual(shareConfig({ ...supa, GBTT_REALTIME: v }), { mode: 'supabase', url: 'https://x.supabase.co', anonKey: 'k', realtime: false });
    }
    assert.equal('realtime' in shareConfig({ ...supa, GBTT_REALTIME: 'on' }), false);
  });
});
