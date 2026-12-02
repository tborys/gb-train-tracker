-- Search results name the stop a part cancelled train was cut short at
-- (milestone 2, T9), so a train that ended early reads "Terminated at
-- Surbiton" instead of "Arrived", as its card does. Adds `cut_short_at` (the
-- stop's name, null unless the cancellation point is after the origin) to
-- search_trains and search_journeys; nothing else changes. CREATE OR REPLACE
-- keeps the existing grants.

create or replace function public.search_trains(q text) returns json
language sql stable security invoker
set search_path = ''
as $$
  with t as (select upper(btrim(search_trains.q)) as q)
  select coalesce(json_agg(r order by r.dist, r.service_id), '[]'::json)
  from (
    select s.service_id, s.headcode, coalesce(s.operator_name, s.atoc_code) as operator,
           o.name as origin, d.name as destination, s.origin_dep, s.status,
           case when s.cancelled_at_tiploc <> s.origin_tiploc then c.name end as cut_short_at,
           abs(extract(epoch from s.origin_dep - now())) as dist
    from t
    -- the range lets service_headcode_prefix serve a non-constant prefix; like keeps it exact
    join public.service s on s.headcode operator(pg_catalog.~>=~) t.q and s.headcode operator(pg_catalog.~<~) (t.q || '~')
      and s.headcode like t.q || '%'
    left join public.location o on o.tiploc = s.origin_tiploc
    left join public.location d on d.tiploc = s.destination_tiploc
    left join public.location c on c.tiploc = s.cancelled_at_tiploc
    where t.q ~ '^[0-9][A-Z][0-9]{0,2}$'
      and s.run_date >= (now() at time zone 'Europe/London')::date - 1
    order by dist, s.service_id
    limit 50
  ) r
$$;

create or replace function public.search_journeys(from_crs text, to_crs text, depart_after timestamptz default null) returns json
language sql stable security invoker
set search_path = ''
as $$
  with w as (select coalesce(search_journeys.depart_after, now() - interval '10 minutes') as t0)
  select coalesce(json_agg(r order by r.dep_sched, r.service_id), '[]'::json)
  from (
    select a.service_id, s.headcode, coalesce(s.operator_name, s.atoc_code) as operator,
           la.name as origin, lb.name as destination, a.dep_sched, b.arr_sched, a.platform, s.status, s.delay_min,
           (a.cancelled or b.cancelled) as cancelled,
           case when s.cancelled_at_tiploc <> s.origin_tiploc then lc.name end as cut_short_at
    from w
    join public.crs_tiplocs(search_journeys.from_crs) fa (tiploc) on true
    join public.service_call a on a.tiploc = fa.tiploc and a.dep_sched >= w.t0 and a.dep_sched < w.t0 + interval '3 hours'
    join public.service_call b on b.service_id = a.service_id and b.seq > a.seq
    join public.crs_tiplocs(search_journeys.to_crs) fb (tiploc) on fb.tiploc = b.tiploc
    join public.service s on s.service_id = a.service_id
    left join public.location la on la.tiploc = a.tiploc
    left join public.location lb on lb.tiploc = b.tiploc
    left join public.location lc on lc.tiploc = s.cancelled_at_tiploc
    where a.is_public and b.is_public
    order by a.dep_sched, a.service_id
    limit 10
  ) r
$$;
