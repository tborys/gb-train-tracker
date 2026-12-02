-- Milestone 3, task T3: Darwin (National Rail) forecasts, platforms,
-- cancellations and reasons on the card and departures.
--
-- The worker matches Darwin's per-call state to our calls and publishes it
-- with the rest of the call (apps/worker/src/publish/supabase.ts):
--  * arr_expected, dep_expected  Darwin forecasts; null when Darwin has none
--  * delayed                     Darwin says "Delayed" (no usable estimate)
--  * platform_live               Darwin's platform (null when it has none or hides it);
--                                `platform` stays the timetable's booked one
--  * platform_hidden             Darwin says not to show a platform at this call
--  * arr_actual, dep_actual and cancelled keep their meaning and are now filled
--    from TRUST first, then Darwin (an actual only Darwin saw still counts)
-- On service: the Darwin RID and the cancel and late reason codes.
-- Reason text comes from Darwin's reference data (Darwin Timetable Files),
-- loaded into darwin_reason by `npm run darwin:reasons`. Until it is loaded,
-- reasons are not shown at all (a bare code means nothing to a passenger).
--
-- The read RPCs prefer Darwin values and fall back to the TRUST derived ones
-- (scheduled + the service's delay). Adding nullable columns and columns with
-- constant defaults is a catalogue change only: no table rewrite.
-- Apply before deploying the worker that publishes these columns.

alter table public.service
  add column darwin_rid text,
  add column cancel_reason smallint,
  add column late_reason smallint;

alter table public.service_call
  add column arr_expected timestamptz,
  add column dep_expected timestamptz,
  add column delayed boolean not null default false,
  add column platform_live text,
  add column platform_hidden boolean not null default false;

create table public.darwin_reason (
  kind text not null check (kind in ('late', 'cancel')),
  code smallint not null,
  text text not null,
  primary key (kind, code)
);
alter table public.darwin_reason enable row level security;
revoke all on public.darwin_reason from anon, authenticated;
grant select on public.darwin_reason to anon, authenticated;
create policy "public rail data" on public.darwin_reason for select to anon, authenticated using (true);

-- The platform passengers see at a call: Darwin's, else the booked one, never a hidden one.
create function public.gbtt_platform(platform text, platform_live text, platform_hidden boolean) returns text
language sql immutable security invoker
set search_path = ''
as $$
  select case when not gbtt_platform.platform_hidden then coalesce(gbtt_platform.platform_live, gbtt_platform.platform) end
$$;

-- As in 20261118120000_planned_stock.sql, plus per call 'arr_exp', 'dep_exp',
-- 'delayed', 'plat_booked' (set only when Darwin moved the train to another
-- platform) and 'platform' now the one passengers see; on the card 'darwin'
-- (Darwin knows this train) and the reason texts, null when unknown.
create or replace function public.service_card(service_id text) returns json
language sql stable security invoker
set search_path = ''
as $$
  select json_build_object(
    'service', to_json(s),
    'powerType', s.power_type,
    'plannedClass', public.gbtt_planned_class(s.power_type, s.timing_load),
    'darwin', s.darwin_rid is not null,
    'cancelReason', (select r.text from public.darwin_reason r where r.kind = 'cancel' and r.code = s.cancel_reason),
    'lateReason', (select r.text from public.darwin_reason r where r.kind = 'late' and r.code = s.late_reason),
    'places', (
      select json_object_agg(l.tiploc, json_build_object('name', l.name, 'crs', l.crs))
      from public.location l
      where l.tiploc in (s.origin_tiploc, s.destination_tiploc, s.cancelled_at_tiploc)
    ),
    'calls', coalesce((
      select json_agg(json_build_object(
        'tiploc', c.tiploc, 'name', l.name, 'crs', l.crs, 'public', c.is_public,
        'platform', public.gbtt_platform(c.platform, c.platform_live, c.platform_hidden),
        'plat_booked', case when not c.platform_hidden and c.platform_live is distinct from c.platform and c.platform_live is not null then c.platform end,
        'arr_sched', c.arr_sched, 'dep_sched', c.dep_sched, 'arr_actual', c.arr_actual, 'dep_actual', c.dep_actual,
        'arr_exp', c.arr_expected, 'dep_exp', c.dep_expected, 'delayed', c.delayed,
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

-- As in 20261117210000_read_api.sql, with Darwin first: the expected
-- departure is Darwin's forecast, else scheduled + the service's delay.
-- Adds dep_exp (the one used), delayed, darwin, plat_booked and the cancel
-- reason text; platform is the one passengers see.
create or replace function public.departures(crs text, from_time timestamptz default null, to_time timestamptz default null) returns json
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
           c.dep_sched, s.delay_min,
           coalesce(c.dep_expected, c.dep_sched + make_interval(mins => coalesce(s.delay_min, 0))) as dep_exp,
           c.delayed, s.darwin_rid is not null as darwin,
           public.gbtt_platform(c.platform, c.platform_live, c.platform_hidden) as platform,
           case when not c.platform_hidden and c.platform_live is distinct from c.platform and c.platform_live is not null then c.platform end as plat_booked,
           (c.cancelled or s.status = 'cancelled') as cancelled,
           case when c.cancelled or s.status = 'cancelled' then (
             select r.text from public.darwin_reason r where r.kind = 'cancel' and r.code = s.cancel_reason
           ) end as reason
    from w
    join public.crs_tiplocs(departures.crs) t (tiploc) on true
    join public.service_call c on c.tiploc = t.tiploc
    join public.service s on s.service_id = c.service_id
    left join public.location d on d.tiploc = s.destination_tiploc
    where c.is_public
      and c.dep_actual is null
      and c.dep_sched >= w.t0 - interval '2 hours'
      and c.dep_sched <= w.t1
      and coalesce(c.dep_expected, c.dep_sched + make_interval(mins => coalesce(s.delay_min, 0))) >= w.t0
    order by c.dep_sched, c.service_id
    limit 15
  ) r
$$;

revoke all on function public.gbtt_platform(text, text, boolean), public.service_card(text), public.departures(text, timestamptz, timestamptz) from public;
grant execute on function public.gbtt_platform(text, text, boolean), public.service_card(text), public.departures(text, timestamptz, timestamptz) to anon, authenticated;
