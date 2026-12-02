-- Milestone 2, tasks T1 and T5: the read RPCs the web app calls through
-- PostgREST with the anon key (design §5.4, §6.1). All are SECURITY INVOKER:
-- the tables are already readable by anon under RLS, so these functions grant
-- nothing new. Timestamps come back as ISO strings inside compact JSON.

create index location_station_name_trgm on public.location using gin (name extensions.gin_trgm_ops) where is_station;
create index service_headcode_prefix on public.service (headcode text_pattern_ops);

-- Stations as passengers know them. Reference data puts many CRS codes on the
-- CORPUS row (WATRLOO) rather than the TIPLOC that schedules call at
-- (WATRLMN, London Waterloo), so a station without its own CRS borrows one
-- from a row with the same STANOX, preferring real codes over X/Z group codes.
create view public.station with (security_invoker = true) as
  select l.tiploc, l.name, l.lat, l.lon, l.stanox,
         coalesce(l.crs, (
           select o.crs from public.location o
           where o.stanox = l.stanox and o.crs is not null
           order by o.crs ~ '^[XZ]', o.crs limit 1
         )) as crs
  from public.location l
  where l.is_station and l.lat is not null;
grant select on public.station to anon, authenticated;

-- Every TIPLOC that belongs to a CRS: its own rows plus the rows that share their STANOX.
create function public.crs_tiplocs(crs text) returns setof text
language sql stable security invoker
set search_path = ''
as $$
  select l.tiploc from public.location l where l.crs = upper(btrim(crs_tiplocs.crs))
  union
  select o.tiploc from public.location l join public.location o on o.stanox = l.stanox
  where l.crs = upper(btrim(crs_tiplocs.crs))
$$;

-- Map station dots, one per TIPLOC.
create function public.stations() returns json
language sql stable security invoker
set search_path = ''
as $$
  select coalesce(json_agg(json_build_object('tiploc', s.tiploc, 'name', s.name, 'crs', s.crs, 'lat', s.lat, 'lon', s.lon) order by s.tiploc), '[]'::json)
  from public.station s
$$;

-- Trains on the map, optionally limited to z8 tiles, minus the ones the §4.5
-- rules remove (terminated, cancelled, no real report for 30 min).
create function public.snapshot(tiles text[] default null) returns json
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
        'pt', p.position_text, 'dl', p.delay_min, 'st', s.status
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

-- One train's card: the service, its calls in order, named places and the
-- current position (even a stale one; the web app decides how to show it).
create function public.service_card(service_id text) returns json
language sql stable security invoker
set search_path = ''
as $$
  select json_build_object(
    'service', to_json(s),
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

-- Next departures from a station (every TIPLOC of the CRS) that have not
-- left yet, by expected time: scheduled + the service's current delay.
create function public.departures(crs text, from_time timestamptz default null, to_time timestamptz default null) returns json
language sql stable security invoker
set search_path = ''
as $$
  with w as (
    select coalesce(departures.from_time, now() - interval '5 minutes') as t0,
           coalesce(departures.to_time, now() + interval '90 minutes') as t1
  )
  select coalesce(json_agg(r order by r.dep_sched, r.service_id), '[]'::json)
  from (
    select c.service_id, s.headcode, coalesce(s.operator_name, s.atoc_code) as operator, d.name as destination,
           c.dep_sched, s.delay_min, c.platform, (c.cancelled or s.status = 'cancelled') as cancelled
    from w
    join public.crs_tiplocs(departures.crs) t (tiploc) on true
    join public.service_call c on c.tiploc = t.tiploc
    join public.service s on s.service_id = c.service_id
    left join public.location d on d.tiploc = s.destination_tiploc
    where c.is_public
      and c.dep_actual is null
      and c.dep_sched >= w.t0 - interval '2 hours'
      and c.dep_sched <= w.t1
      and c.dep_sched + make_interval(mins => coalesce(s.delay_min, 0)) >= w.t0
    order by c.dep_sched, c.service_id
    limit 15
  ) r
$$;

-- Stations by exact CRS first, then name (prefix, substring, then word
-- similarity for typos). One row per CRS: Clapham Junction has five TIPLOCs.
create function public.search_stations(q text) returns json
language sql stable security invoker
set search_path = ''
as $$
  with t as (
    select btrim(search_stations.q) as q,
           replace(replace(replace(btrim(search_stations.q), '\', '\\'), '%', '\%'), '_', '\_') as pat
  ),
  hit as (
    select distinct on (s.crs) s.tiploc, s.name, s.crs, s.lat, s.lon,
           s.crs = upper(t.q) as exact, s.name ilike t.pat || '%' as prefix, extensions.word_similarity(t.q, s.name) as sim
    from t
    join public.station s on s.crs is not null
    where length(t.q) >= 2
      and (s.crs = upper(t.q) or s.name ilike '%' || t.pat || '%' or extensions.word_similarity(t.q, s.name) >= 0.45)
    order by s.crs, length(s.name), s.tiploc
  )
  select coalesce(json_agg(json_build_object('tiploc', h.tiploc, 'name', h.name, 'crs', h.crs, 'lat', h.lat, 'lon', h.lon)
                           order by h.exact desc, h.prefix desc, h.sim desc, h.name), '[]'::json)
  from (select * from hit order by exact desc, prefix desc, sim desc, name limit 8) h
$$;

-- Services by headcode (exact, or a prefix while typing) over today and
-- yesterday. Headcodes repeat through the day, so every match comes back,
-- nearest departure first, and the UI offers the choice.
create function public.search_trains(q text) returns json
language sql stable security invoker
set search_path = ''
as $$
  with t as (select upper(btrim(search_trains.q)) as q)
  select coalesce(json_agg(r order by r.dist, r.service_id), '[]'::json)
  from (
    select s.service_id, s.headcode, coalesce(s.operator_name, s.atoc_code) as operator,
           o.name as origin, d.name as destination, s.origin_dep, s.status,
           abs(extract(epoch from s.origin_dep - now())) as dist
    from t
    -- the range lets service_headcode_prefix serve a non-constant prefix; like keeps it exact
    join public.service s on s.headcode operator(pg_catalog.~>=~) t.q and s.headcode operator(pg_catalog.~<~) (t.q || '~')
      and s.headcode like t.q || '%'
    left join public.location o on o.tiploc = s.origin_tiploc
    left join public.location d on d.tiploc = s.destination_tiploc
    where t.q ~ '^[0-9][A-Z][0-9]{0,2}$'
      and s.run_date >= (now() at time zone 'Europe/London')::date - 1
    order by dist, s.service_id
    limit 50
  ) r
$$;

-- Journeys calling at one station and later at another (SEARCH-2), leaving
-- from `depart_after` (default: 10 min ago) within the next 3 hours.
create function public.search_journeys(from_crs text, to_crs text, depart_after timestamptz default null) returns json
language sql stable security invoker
set search_path = ''
as $$
  with w as (select coalesce(search_journeys.depart_after, now() - interval '10 minutes') as t0)
  select coalesce(json_agg(r order by r.dep_sched, r.service_id), '[]'::json)
  from (
    select a.service_id, s.headcode, coalesce(s.operator_name, s.atoc_code) as operator,
           la.name as origin, lb.name as destination, a.dep_sched, b.arr_sched, a.platform, s.status, s.delay_min,
           (a.cancelled or b.cancelled) as cancelled
    from w
    join public.crs_tiplocs(search_journeys.from_crs) fa (tiploc) on true
    join public.service_call a on a.tiploc = fa.tiploc and a.dep_sched >= w.t0 and a.dep_sched < w.t0 + interval '3 hours'
    join public.service_call b on b.service_id = a.service_id and b.seq > a.seq
    join public.crs_tiplocs(search_journeys.to_crs) fb (tiploc) on fb.tiploc = b.tiploc
    join public.service s on s.service_id = a.service_id
    left join public.location la on la.tiploc = a.tiploc
    left join public.location lb on lb.tiploc = b.tiploc
    where a.is_public and b.is_public
    order by a.dep_sched, a.service_id
    limit 10
  ) r
$$;

revoke all on function public.crs_tiplocs(text), public.stations(), public.snapshot(text[]), public.service_card(text), public.departures(text, timestamptz, timestamptz),
  public.search_stations(text), public.search_trains(text), public.search_journeys(text, text, timestamptz) from public;
grant execute on function public.crs_tiplocs(text), public.stations(), public.snapshot(text[]), public.service_card(text), public.departures(text, timestamptz, timestamptz),
  public.search_stations(text), public.search_trains(text), public.search_journeys(text, text, timestamptz) to anon, authenticated;
