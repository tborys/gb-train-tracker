-- Journey search from a place with many stations: "London to Sunningdale".
--
-- search_journeys takes one station per side. "London" matches about twenty
-- stations, and the web app used to try only the best three name matches
-- (Blackfriars, London Bridge, Cannon Street), none of which runs to
-- Sunningdale. search_journeys_any takes a list per side, at most 20 CRS
-- codes each (a longer or empty list returns no rows), and answers as
-- search_journeys does: services calling at one of `from_crs` and later at
-- one of `to_crs`, leaving from `depart_after` (default: 10 min ago) within
-- the next 3 hours, at most 10 rows. A service that calls at two of the
-- stations (Charing Cross, then London Bridge) comes back once, from its
-- first matching departure to its first matching arrival after it.
--
-- SECURITY DEFINER and owned by postgres, as the other read RPCs since
-- 20261121100000_close_anon_table_reads.sql: anon has no table grants.
-- Default grants are gone (20261119100000_public_hardening.sql), so EXECUTE
-- is granted explicitly. Safe to apply before or after the web deploy: the
-- web app falls back to one search_journeys call per pair while this
-- function is missing.

create function public.search_journeys_any(from_crs text[], to_crs text[], depart_after timestamptz default null) returns json
language sql stable security definer
set search_path = ''
as $$
  with w as (select coalesce(search_journeys_any.depart_after, now() - interval '10 minutes') as t0),
  ok as (
    select 1 where cardinality(search_journeys_any.from_crs) between 1 and 20
               and cardinality(search_journeys_any.to_crs) between 1 and 20
  ),
  fa as (select distinct t.tiploc from ok, unnest(search_journeys_any.from_crs) c (crs), public.crs_tiplocs(c.crs) t (tiploc)),
  fb as (select distinct t.tiploc from ok, unnest(search_journeys_any.to_crs) c (crs), public.crs_tiplocs(c.crs) t (tiploc)),
  hit as (
    select distinct on (a.service_id)
           a.service_id, s.headcode, coalesce(s.operator_name, s.atoc_code) as operator,
           la.name as origin, lb.name as destination, a.dep_sched, b.arr_sched, a.platform, s.status, s.delay_min,
           (a.cancelled or b.cancelled) as cancelled,
           case when s.cancelled_at_tiploc <> s.origin_tiploc then lc.name end as cut_short_at
    from w
    join fa on true
    join public.service_call a on a.tiploc = fa.tiploc and a.dep_sched >= w.t0 and a.dep_sched < w.t0 + interval '3 hours'
    join public.service_call b on b.service_id = a.service_id and b.seq > a.seq
    join fb on fb.tiploc = b.tiploc
    join public.service s on s.service_id = a.service_id
    left join public.location la on la.tiploc = a.tiploc
    left join public.location lb on lb.tiploc = b.tiploc
    left join public.location lc on lc.tiploc = s.cancelled_at_tiploc
    where a.is_public and b.is_public
    order by a.service_id, a.seq, b.seq
  )
  select coalesce(json_agg(r order by r.dep_sched, r.service_id), '[]'::json)
  from (select * from hit order by dep_sched, service_id limit 10) r
$$;

alter function public.search_journeys_any(text[], text[], timestamptz) owner to postgres;
revoke all on function public.search_journeys_any(text[], text[], timestamptz) from public;
grant execute on function public.search_journeys_any(text[], text[], timestamptz) to anon, authenticated;
