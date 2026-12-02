-- Milestone 2: the planned train type on the card. The timetable's power type
-- (EMU, DMU, D, E, HST, ...) and timing load (a class number for most multiple
-- units) per service. Planned, not the unit actually running.
-- Apply before deploying the worker that writes these columns: the publisher
-- names them in its upsert and fails until they exist.

alter table public.service add column power_type text, add column timing_load text;

-- The planned class ("800", "378"), or null. Same rule as plannedClass() in
-- packages/shared/src/stock.ts (tests/db/planned-class-parity.test.ts): only
-- multiple units, because a locomotive hauled train's timing load is its
-- trailing weight in tonnes.
create function public.gbtt_planned_class(power_type text, timing_load text) returns text
language sql immutable security invoker
set search_path = ''
as $$
  select case when gbtt_planned_class.power_type in ('EMU', 'DMU', 'DEM', 'EML')
               and gbtt_planned_class.timing_load ~ '^[1-9][0-9]{1,2}$'
              then gbtt_planned_class.timing_load end
$$;

revoke all on function public.gbtt_planned_class(text, text) from public;
grant execute on function public.gbtt_planned_class(text, text) to anon, authenticated;

-- As in 20261118110000_position_segment.sql, plus 'pw' (power type) and 'pc'
-- (planned class), short keys like the rest of the payload.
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
                    then json_strip_nulls(json_build_object('f', p.from_tiploc, 't', p.to_tiploc, 'r', p.run_ms)) end,
        'pw', s.power_type, 'pc', public.gbtt_planned_class(s.power_type, s.timing_load)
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

-- As in 20261117210000_read_api.sql, plus 'powerType' and 'plannedClass'.
create or replace function public.service_card(service_id text) returns json
language sql stable security invoker
set search_path = ''
as $$
  select json_build_object(
    'service', to_json(s),
    'powerType', s.power_type,
    'plannedClass', public.gbtt_planned_class(s.power_type, s.timing_load),
    'places', (
      select json_object_agg(l.tiploc, json_build_object('name', l.name, 'crs', l.crs))
      from public.location l
      where l.tiploc in (s.origin_tiploc, s.destination_tiploc, s.cancelled_at_tiploc)
    ),
    'calls', coalesce((
      select json_agg(json_build_object(
        'tiploc', c.tiploc, 'name', l.name, 'crs', l.crs, 'platform', c.platform, 'public', c.is_public,
        'arr_sched', c.arr_sched, 'dep_sched', c.dep_sched, 'arr_actual', c.arr_actual, 'dep_actual', c.dep_actual,
        'cancelled', c.cancelled
      ) order by c.seq)
      from public.service_call c
      left join public.location l on l.tiploc = c.tiploc
      where c.service_id = s.service_id
    ), '[]'::json),
    'position', (select to_json(p) from public.train_position p where p.service_id = s.service_id)
  )
  from public.service s
  where s.service_id = service_card.service_id
$$;

revoke all on function public.snapshot(text[]), public.service_card(text) from public;
grant execute on function public.snapshot(text[]), public.service_card(text) to anon, authenticated;
