-- Anon reads rail data only through the read RPCs (docs/security.md).
--
-- Until now anon could SELECT the rail tables and the station and freshness
-- views straight through PostgREST (/rest/v1/service?...). The data is public
-- by design, but a scraper paging those tables could use up the 5 GB monthly
-- egress. The web app never reads a table: it calls the RPCs below
-- (apps/web/lib/supabase-source.ts, share-client.ts). Every one of them
-- returns a bounded answer (one service, a row limit, or the live trains).
--
-- 1. The read RPCs become SECURITY DEFINER, owned by postgres, keeping their
--    empty search_path. They read the tables as postgres, so they no longer
--    need anon's table grants. Their bodies and grants are unchanged.
-- 2. crs_tiplocs stays SECURITY INVOKER so the planner can still inline it
--    into departures and search_journeys, which now run as postgres. The web
--    app never calls it, so anon and authenticated lose EXECUTE on it.
-- 3. Anon and authenticated lose SELECT on location, service, service_call,
--    train_position, darwin_reason, the station and freshness views and the
--    liveness columns of worker_heartbeat. Their read policies go too, so
--    the tables have RLS on and nothing that lets anon in.
--
-- The worker writes over the database URL as postgres and reads live_watched
-- as the service role; Realtime private channels authorise on
-- realtime.messages. Neither depends on these grants. The share RPCs and
-- watch_live were already SECURITY DEFINER. gbtt_planned_class and
-- gbtt_platform read no table and stay as they are.
--
-- Safe to apply before or after the web deploy: the RPCs keep their
-- signatures and answers.

alter function public.stations() security definer;
alter function public.snapshot(text[]) security definer;
alter function public.service_card(text) security definer;
alter function public.departures(text, timestamptz, timestamptz) security definer;
alter function public.search_stations(text) security definer;
alter function public.search_trains(text) security definer;
alter function public.search_journeys(text, text, timestamptz) security definer;

alter function public.stations() owner to postgres;
alter function public.snapshot(text[]) owner to postgres;
alter function public.service_card(text) owner to postgres;
alter function public.departures(text, timestamptz, timestamptz) owner to postgres;
alter function public.search_stations(text) owner to postgres;
alter function public.search_trains(text) owner to postgres;
alter function public.search_journeys(text, text, timestamptz) owner to postgres;
alter function public.crs_tiplocs(text) owner to postgres;

revoke execute on function public.crs_tiplocs(text) from public, anon, authenticated;

revoke all on public.location, public.service, public.service_call, public.train_position, public.darwin_reason,
  public.worker_heartbeat, public.station, public.freshness from anon, authenticated;
-- column grants are separate from table grants
revoke select (component, last_seen, last_feed_at, mode) on public.worker_heartbeat from anon, authenticated;

drop policy "public rail data" on public.location;
drop policy "public rail data" on public.service;
drop policy "public rail data" on public.service_call;
drop policy "public rail data" on public.train_position;
drop policy "public rail data" on public.darwin_reason;
drop policy "worker liveness" on public.worker_heartbeat;
