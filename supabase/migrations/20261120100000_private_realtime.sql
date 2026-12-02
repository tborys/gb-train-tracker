-- Private Realtime channels and viewer tracking without Presence
-- (docs/security.md, docs/design.md §6.4).
--
-- 1. Policies on realtime.messages. They apply only to private channels.
--    Anon (and authenticated) may receive broadcasts on `tile:*` and `svc:*`
--    and nothing else. There is no insert policy, so a browser can neither
--    broadcast nor track presence on a private channel. The worker sends as
--    the service role, which bypasses RLS. Public channels ignore these
--    policies until "Allow public access" is turned off in the Realtime
--    settings, so applying this migration changes nothing for old clients.
-- 2. live_watch: what each browser watches, with a time to live. Browsers
--    write it through watch_live (one row per tab, at most 6 tiles and
--    1 service, at most 1000 live rows) and the worker reads it through
--    live_watched. This replaces Presence on `viewers`, which delivered every
--    join and change to every member: messages grew with viewers squared.
--    Now a browser costs one small RPC a minute and no Realtime messages.
-- 3. live_reader: when the worker last read live_watch. watch_live answers 0
--    ("nobody publishes, keep polling") unless the worker read it in the last
--    30 s. So a browser never waits for pushes from a worker that is stopped,
--    not yet restarted onto this code, or has publishing switched off.

create policy gbtt_receive_live on realtime.messages
  for select to anon, authenticated
  using (
    realtime.messages.extension = 'broadcast'
    and (realtime.topic() like 'tile:%' or realtime.topic() like 'svc:%')
  );

-- Unlogged: losing it in a crash costs one minute of pushes until browsers
-- announce again, and it keeps these writes out of the WAL.
create unlogged table public.live_watch (
  viewer uuid primary key,
  channels text[] not null,
  expires_at timestamptz not null
);
create index live_watch_expires on public.live_watch (expires_at);
alter table public.live_watch enable row level security;
-- no policies and no grants: only the two functions below touch it

create unlogged table public.live_reader (
  id boolean primary key default true check (id),
  read_at timestamptz not null
);
alter table public.live_reader enable row level security;

-- Announce what this tab watches for the next 150 s. Invalid names are
-- dropped, duplicates removed, and only the first 6 tiles and the first
-- service kept, so one client cannot make the worker publish everywhere.
-- An empty list removes the tab. Returns the seconds the announcement lasts,
-- or 0 when nothing will be pushed to it: the table is full, or the worker
-- has not read it in the last 30 s. On 0 the tab keeps polling and announces
-- again later.
create function public.watch_live(viewer uuid, channels text[]) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_clean text[];
  v_ttl constant integer := 150;
begin
  if watch_live.viewer is null then
    raise exception 'watch_live: viewer is required' using errcode = '22023';
  end if;
  if cardinality(watch_live.channels) > 32 then
    raise exception 'watch_live: too many channels' using errcode = '22023';
  end if;

  with x as (
    select u.name, u.ord,
           case when u.name ~ '^tile:z8/[0-9]{1,3}/[0-9]{1,3}$'
                     and split_part(u.name, '/', 2)::int < 256 and split_part(u.name, '/', 3)::int < 256 then 't'
                when u.name ~ '^svc:[A-Za-z0-9_:-]{1,64}$' then 's' end as kind
    from unnest(coalesce(watch_live.channels, '{}')) with ordinality as u(name, ord)
  ),
  valid as (
    select x.name, x.kind, min(x.ord) as first from x where x.kind is not null group by x.name, x.kind
  ),
  ranked as (
    select v.name, v.kind, row_number() over (partition by v.kind order by v.first) as rn from valid v
  )
  select coalesce(array_agg(r.name order by r.kind desc, r.rn), '{}') into v_clean
  from ranked r
  where (r.kind = 't' and r.rn <= 6) or (r.kind = 's' and r.rn = 1);

  delete from public.live_watch w where w.expires_at < now();

  if cardinality(v_clean) = 0 then
    delete from public.live_watch w where w.viewer = watch_live.viewer;
    return v_ttl;
  end if;

  if not exists (select 1 from public.live_watch w where w.viewer = watch_live.viewer)
     and (select count(*) from public.live_watch) >= 1000 then
    return 0;
  end if;

  insert into public.live_watch as w (viewer, channels, expires_at)
  values (watch_live.viewer, v_clean, now() + make_interval(secs => v_ttl))
  on conflict on constraint live_watch_pkey do update set channels = excluded.channels, expires_at = excluded.expires_at;

  if not exists (select 1 from public.live_reader r where r.read_at > now() - interval '30 seconds') then
    return 0;
  end if;
  return v_ttl;
end;
$$;

-- The worker's view: how many tabs watch, and the distinct channels they
-- watch. `since` is the `v` of the previous answer; when nothing changed the
-- answer leaves out the channel list, which keeps the worker's 5 s poll to a
-- few dozen bytes. Each call also records that the worker is reading.
create function public.live_watched(since text default null) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_viewers bigint;
  v_list text[];
  v_v text;
begin
  insert into public.live_reader as r (id, read_at) values (true, now())
  on conflict on constraint live_reader_pkey do update set read_at = excluded.read_at;

  select count(*), coalesce((select array_agg(distinct c order by c)
                             from public.live_watch w2, unnest(w2.channels) c
                             where w2.expires_at >= now()), '{}')
  into v_viewers, v_list
  from public.live_watch w
  where w.expires_at >= now();
  v_v := md5(array_to_string(v_list, ','));

  if v_v = live_watched.since then
    return jsonb_build_object('v', v_v, 'viewers', v_viewers);
  end if;
  return jsonb_build_object('v', v_v, 'viewers', v_viewers, 'channels', to_jsonb(v_list));
end;
$$;

revoke all on table public.live_watch, public.live_reader from public, anon, authenticated;
revoke all on function public.watch_live(uuid, text[]) from public;
revoke all on function public.live_watched(text) from public, anon, authenticated;
grant execute on function public.watch_live(uuid, text[]) to anon, authenticated, service_role;
grant execute on function public.live_watched(text) to service_role;
