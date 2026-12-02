-- Milestone 2: carry the track segment through Supabase so trains glide along
-- the track. The worker computes run_ms (the scheduled run time its position
-- engine interpolates over); SQL cannot, because service_call holds only
-- public stops and the segment ends are often passing points.
-- Apply before deploying the worker that writes run_ms.

alter table public.train_position add column run_ms integer;

-- As in 20261117210000_read_api.sql, plus 'seg': {f, t, r?} (from and to
-- TIPLOC, run ms), the same shape as the Realtime `pos` message, or null.
create or replace function public.snapshot(tiles text[] default null) returns json
language sql stable security invoker
set search_path = ''
as $$
  select json_build_object(
    'heartbeat', (
      select json_build_object('last_seen', f.last_seen, 'last_feed_at', f.last_feed_at, 'mode', f.mode)
      from public.freshness f where f.component = 'feed-worker'
    ),
    'trains', coalesce((
      select json_agg(json_build_object(
        'id', p.service_id, 'hc', s.headcode, 'op', coalesce(s.operator_name, s.atoc_code),
        'o', s.origin_tiploc, 'on', o.name, 'oc', o.crs,
        'd', s.destination_tiploc, 'dn', d.name, 'dc', d.crs,
        'lat', p.lat, 'lon', p.lon, 'brg', p.bearing, 'm', p.method, 'obs', p.observed_at,
        'pt', p.position_text, 'dl', p.delay_min, 'st', s.status,
        'seg', case when p.from_tiploc is not null and p.to_tiploc is not null
                    then json_strip_nulls(json_build_object('f', p.from_tiploc, 't', p.to_tiploc, 'r', p.run_ms)) end
      ))
      from public.train_position p
      join public.service s on s.service_id = p.service_id
      left join public.location o on o.tiploc = s.origin_tiploc
      left join public.location d on d.tiploc = s.destination_tiploc
      where (snapshot.tiles is null or p.tile = any (snapshot.tiles))
        and s.status not in ('terminated', 'cancelled')
        and p.observed_at > now() - interval '30 minutes'
    ), '[]'::json)
  )
$$;

revoke all on function public.snapshot(text[]) from public;
grant execute on function public.snapshot(text[]) to anon, authenticated;
