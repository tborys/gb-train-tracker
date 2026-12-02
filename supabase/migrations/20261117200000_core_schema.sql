-- Milestone 2, task T0: the tables the web app reads (design §5), mirrored from
-- the worker's local SQLite by the publisher. Timestamps are timestamptz (UTC).
--
-- Differences from design §5.1, on purpose:
--  * No foreign keys to `location`: schedules name TIPLOCs that have no
--    coordinates or CORPUS row, and a missing reference row must not block a
--    service from being published.
--  * `service_call` holds public stops plus origin and destination only, and no
--    expected-time columns: expected times are scheduled + delay until Darwin (milestone 3).
--  * No `trust_train_id` (nothing reads it) and no `movement_event` (the first
--    size lever in design §5.3).
--  * `worker_heartbeat.last_feed_at` is its own column so anon can read it
--    without seeing `stats`.

create extension if not exists pg_trgm with schema extensions;

create table public.location (
  tiploc text primary key,
  stanox text,
  crs text,
  name text not null,
  lat double precision,
  lon double precision,
  is_station boolean not null default false
);
create index location_stanox on public.location (stanox);
create index location_crs on public.location (crs) where crs is not null;

create table public.service (
  service_id text primary key,
  train_uid text not null,
  run_date date not null,
  headcode text,
  atoc_code text,
  operator_name text,
  train_category text,
  origin_tiploc text,
  destination_tiploc text,
  origin_dep timestamptz,
  dest_arr timestamptz,
  status text not null check (status in ('scheduled', 'activated', 'running', 'terminated', 'cancelled')),
  delay_min integer,
  last_report_at timestamptz,
  cancelled_at_tiploc text,
  ended_at timestamptz,
  updated_at timestamptz not null default now()
);
create index service_headcode on public.service (headcode, run_date);
create index service_run_date on public.service (run_date);

create table public.service_call (
  service_id text not null references public.service (service_id) on delete cascade,
  seq smallint not null,
  tiploc text not null,
  platform text,
  is_public boolean not null default true,
  arr_sched timestamptz,
  dep_sched timestamptz,
  arr_actual timestamptz,
  dep_actual timestamptz,
  cancelled boolean not null default false,
  primary key (service_id, seq)
);
create index service_call_departures on public.service_call (tiploc, dep_sched);

create table public.train_position (
  service_id text primary key references public.service (service_id) on delete cascade,
  lat double precision not null,
  lon double precision not null,
  bearing smallint not null,
  method text not null check (method in ('td_berth', 'trust_interp', 'trust_at', 'darwin_interp')),
  observed_at timestamptz not null,
  computed_at timestamptz not null,
  tile text not null,
  position_text text not null,
  from_tiploc text,
  to_tiploc text,
  delay_min integer
);
create index train_position_tile on public.train_position (tile);

create table public.worker_heartbeat (
  component text primary key,
  last_seen timestamptz not null,
  last_feed_at timestamptz,
  mode text not null check (mode in ('live', 'mock')),
  stats jsonb not null default '{}'
);

-- Row-level security (design §5.5). The browser uses the anon key and may
-- only read public rail data. The worker connects as `postgres`, which
-- bypasses RLS. TRUNCATE is not covered by RLS, so privileges are revoked
-- first and only SELECT is granted back.
alter table public.location enable row level security;
alter table public.service enable row level security;
alter table public.service_call enable row level security;
alter table public.train_position enable row level security;
alter table public.worker_heartbeat enable row level security;

revoke all on public.location, public.service, public.service_call, public.train_position, public.worker_heartbeat from anon, authenticated;
grant select on public.location, public.service, public.service_call, public.train_position to anon, authenticated;
grant select (component, last_seen, last_feed_at, mode) on public.worker_heartbeat to anon, authenticated;

create policy "public rail data" on public.location for select to anon, authenticated using (true);
create policy "public rail data" on public.service for select to anon, authenticated using (true);
create policy "public rail data" on public.service_call for select to anon, authenticated using (true);
create policy "public rail data" on public.train_position for select to anon, authenticated using (true);
create policy "worker liveness" on public.worker_heartbeat for select to anon, authenticated using (true);

create view public.freshness with (security_invoker = true) as
  select component, last_seen, last_feed_at, mode from public.worker_heartbeat;
grant select on public.freshness to anon, authenticated;

-- Retention (design §5.2). Services are kept for the London run day; the
-- previous day's services stay only while they may still be running across
-- midnight. Positions without a real report for 30 min are not shown (§4.5).
create function public.gbtt_retention() returns void
language sql
set search_path = ''
as $$
  delete from public.service s
  where s.run_date < (now() at time zone 'Europe/London')::date
    and (
      s.run_date < (now() at time zone 'Europe/London')::date - 1
      or s.ended_at < now() - interval '1 hour'
      or coalesce(s.dest_arr, s.origin_dep) < now() - interval '3 hours'
    );
  delete from public.train_position p where p.observed_at < now() - interval '30 minutes';
$$;
revoke all on function public.gbtt_retention() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron with schema pg_catalog;
    perform cron.schedule('gbtt-retention', '*/10 * * * *', 'select public.gbtt_retention()');
  end if;
end
$$;
