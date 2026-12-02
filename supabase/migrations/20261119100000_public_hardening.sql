-- Hardening before the repo goes public (docs/security.md). Nothing here
-- changes what the web app reads or how it reads it.
--
-- 1. New tables, views, functions and sequences in `public` are no longer
--    granted to anon and authenticated by default. Supabase's default
--    privileges hand them full rights, so a future table created without RLS
--    would be writable by anyone with the publishable key. Every migration
--    already grants what it needs explicitly; keep doing that.
-- 2. The `station` and `freshness` views carry those default write grants.
--    They are security_invoker views over tables anon can only read, so the
--    grants do nothing today; revoke them so they never matter.
-- 3. search_stations refuses queries over 80 characters (the web route
--    already cuts them to 80), so a direct PostgREST call cannot feed
--    word_similarity a huge string.
-- 4. create_share adds a per-client cap of 10 shares an hour on top of the
--    global caps (50 live, 30 an hour). The client is the caller's IP from
--    the request headers PostgREST passes in, kept only as a sha256 for the
--    hour that share_created keeps its rows. No header (a direct database
--    call, the test suite) means no per-client cap, so the global caps still
--    bound everything.

alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on functions from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated;
-- PUBLIC gets EXECUTE on new functions by default as well. A per-schema rule
-- cannot take away a global default, so this one is global: functions that
-- postgres creates in any schema start with no EXECUTE for PUBLIC.
alter default privileges for role postgres revoke execute on functions from public;

revoke insert, update, delete, truncate, references, trigger on public.station, public.freshness from anon, authenticated;

create or replace function public.search_stations(q text) returns json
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
    where length(t.q) between 2 and 80
      and (s.crs = upper(t.q) or s.name ilike '%' || t.pat || '%' or extensions.word_similarity(t.q, s.name) >= 0.45)
    order by s.crs, length(s.name), s.tiploc
  )
  select coalesce(json_agg(json_build_object('tiploc', h.tiploc, 'name', h.name, 'crs', h.crs, 'lat', h.lat, 'lon', h.lon)
                           order by h.exact desc, h.prefix desc, h.sim desc, h.name), '[]'::json)
  from (select * from hit order by exact desc, prefix desc, sim desc, name limit 8) h
$$;

alter table public.share_created add column client bytea;

-- The caller, as sha256 of its IP, or null when the request carries no IP.
-- cf-connecting-ip is set by the edge in front of the Supabase API; the first
-- x-forwarded-for entry is the fallback.
create function public.share_client() returns bytea
language sql stable
set search_path = ''
as $$
  select case when h.ip is not null then sha256(convert_to(h.ip, 'UTF8')) end
  from (
    select nullif(btrim(coalesce(
      r.headers ->> 'cf-connecting-ip',
      split_part(r.headers ->> 'x-forwarded-for', ',', 1)
    )), '') as ip
    from (select nullif(current_setting('request.headers', true), '')::json as headers) r
  ) h
$$;

create or replace function public.create_share(service_id text, alight_tiploc text default null) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  s public.service;
  v_alight_seq smallint;
  v_current smallint;
  v_arrive timestamptz;
  v_hard timestamptz;
  v_client bytea := public.share_client();
  v_token bytea := extensions.gen_random_bytes(32);
  v_revoke bytea := extensions.gen_random_bytes(32);
begin
  select * into s from public.service where public.service.service_id = create_share.service_id;
  if not found then
    raise exception 'share: unknown service' using errcode = 'P0002';
  end if;
  if s.status not in ('activated', 'running') then
    raise exception 'share: service is %', s.status using errcode = '22023';
  end if;

  if alight_tiploc is not null then
    select coalesce(max(c.seq) filter (where c.arr_actual is not null or c.dep_actual is not null), min(c.seq)) into v_current
    from public.service_call c
    where c.service_id = s.service_id;
    select c.seq, coalesce(c.arr_sched, c.dep_sched) into v_alight_seq, v_arrive
    from public.service_call c
    where c.service_id = s.service_id and c.tiploc = create_share.alight_tiploc and c.seq > v_current and c.is_public and not c.cancelled
    order by c.seq
    limit 1;
    if v_alight_seq is null then
      raise exception 'share: alighting stop is not a later calling point' using errcode = '22023';
    end if;
  else
    v_arrive := coalesce(s.dest_arr, (select c.arr_sched from public.service_call c where c.service_id = s.service_id order by c.seq desc limit 1));
  end if;

  v_hard := least(v_arrive + interval '3 hours', now() + interval '24 hours');
  if v_hard <= now() then
    raise exception 'share: journey is already past its hard expiry' using errcode = '22023';
  end if;

  -- Serialise creators so two calls cannot both squeeze under a cap.
  perform pg_advisory_xact_lock(hashtext('gbtt.create_share'));
  if (select count(*) from public.share sh where now() < sh.hard_expires_at and (sh.delete_after is null or now() < sh.delete_after)) >= 50
     or (select count(*) from public.share_created sc where sc.created_at > now() - interval '1 hour') >= 30
     or (v_client is not null
         and (select count(*) from public.share_created sc where sc.client = v_client and sc.created_at > now() - interval '1 hour') >= 10) then
    -- one message for every cap, so the browser shows the same "busy" notice
    raise exception 'share: sharing is busy, try later' using errcode = '53400';
  end if;

  insert into public.share (token_hash, service_id, alight_tiploc, alight_seq, hard_expires_at, revoke_hash)
  values (sha256(v_token), s.service_id, create_share.alight_tiploc, v_alight_seq, v_hard, sha256(v_revoke));
  insert into public.share_created (created_at, client) values (now(), v_client);

  return jsonb_build_object('token', public.share_encode(v_token), 'revoke_key', public.share_encode(v_revoke), 'hard_expires_at', v_hard);
end;
$$;

revoke all on function public.share_client() from public, anon, authenticated;
