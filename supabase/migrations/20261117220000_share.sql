-- Milestone 2, tasks T6 and T7: share links (design §7, decisions Q1 to Q6).
--
-- The browser never touches `share` directly; it calls create_share,
-- resolve_share and revoke_share. Tokens and revoke keys are 32 random bytes,
-- handed out once as base64url without padding (43 characters, safe in a URL
-- fragment) and stored only as sha256.
--
-- End of journey is detected here, by triggers on the rows the publisher
-- mirrors (service.status, ended_at, cancelled_at_tiploc and the
-- service_call actuals), so the worker knows nothing about shares.
--
-- Differences from design §5.1, on purpose:
--  * `alight_seq` records which call the alighting stop is, because a TIPLOC
--    can appear twice in one schedule.
--  * `share_created` keeps one bare timestamp per created share for an hour.
--    Shares are deleted on revoke, so counting `share` rows alone would let
--    create and revoke in a loop bypass the 30 per hour cap.

create extension if not exists pgcrypto with schema extensions;

create table public.share (
  token_hash bytea primary key,
  service_id text not null references public.service (service_id) on delete cascade,
  alight_tiploc text,
  alight_seq smallint,
  created_at timestamptz not null default now(),
  hard_expires_at timestamptz not null,
  ended_at timestamptz,
  ended_reason text check (ended_reason in ('arrived', 'terminated', 'cancelled')),
  delete_after timestamptz,
  revoke_hash bytea not null
);
create index share_service on public.share (service_id);

create table public.share_created (created_at timestamptz not null);

alter table public.share enable row level security;
alter table public.share_created enable row level security;
revoke all on public.share, public.share_created from public, anon, authenticated;

-- 43 base64url characters to 32 bytes, or null for anything else.
create function public.share_decode(p text) returns bytea
language sql immutable
set search_path = ''
as $$
  select case when p ~ '^[A-Za-z0-9_-]{43}$' then decode(translate(p, '-_', '+/') || '=', 'base64') end;
$$;

create function public.share_encode(p bytea) returns text
language sql immutable
set search_path = ''
as $$
  select rtrim(translate(encode(p, 'base64'), '+/', '-_'), '=');
$$;

-- Where a share's journey ended, from the published data alone; null while it
-- has not. `p_target` is the alighting call, or null for the destination.
create function public.share_journey_end(p_service_id text, p_target smallint, out reason text, out at timestamptz)
language plpgsql stable
set search_path = ''
as $$
declare
  s public.service;
  v_target smallint := p_target;
  v_first smallint;
  v_cancel smallint;
begin
  select * into s from public.service where service_id = p_service_id;
  if not found then
    return;
  end if;
  select min(seq), coalesce(v_target, max(seq)) into v_first, v_target from public.service_call where service_id = p_service_id;

  -- Any report at or beyond the stop means the train got there, even if the
  -- arrival itself was missed.
  select min(coalesce(c.arr_actual, c.dep_actual)) into at
  from public.service_call c
  where c.service_id = p_service_id and c.seq >= v_target and coalesce(c.arr_actual, c.dep_actual) is not null;
  if at is not null then
    reason := 'arrived';
    return;
  end if;

  if s.status = 'cancelled' then
    select min(seq) into v_cancel from public.service_call where service_id = p_service_id and tiploc = s.cancelled_at_tiploc;
    if v_cancel is null or v_cancel <= v_first then
      reason := 'cancelled';
    elsif v_target is null or v_cancel < v_target then
      reason := 'terminated';
    else
      return; -- cancelled only after the stop: the journey goes on
    end if;
    at := coalesce(s.ended_at, now());
  elsif s.status = 'terminated' then
    reason := case when v_target is null then 'arrived' else 'terminated' end;
    at := coalesce(s.ended_at, s.last_report_at, now());
  end if;
end;
$$;

-- Recompute every share of a service from current data. A share past its
-- grace period is left alone, so a late reinstatement cannot revive it.
create function public.share_sync(p_service_id text) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r record;
  e record;
begin
  for r in select token_hash, alight_seq, ended_at, ended_reason, delete_after from public.share where service_id = p_service_id for update loop
    if r.delete_after is not null and now() >= r.delete_after then
      continue;
    end if;
    e := public.share_journey_end(p_service_id, r.alight_seq);
    if e.at is distinct from r.ended_at or e.reason is distinct from r.ended_reason then
      update public.share
      set ended_at = e.at, ended_reason = e.reason, delete_after = e.at + interval '30 minutes'
      where token_hash = r.token_hash;
    end if;
  end loop;
end;
$$;

create function public.share_on_feed_change() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.share_sync(new.service_id);
  return null;
end;
$$;

create trigger share_end_on_service
  after update of status, ended_at, cancelled_at_tiploc on public.service
  for each row
  when (old.status is distinct from new.status or old.ended_at is distinct from new.ended_at or old.cancelled_at_tiploc is distinct from new.cancelled_at_tiploc)
  execute function public.share_on_feed_change();

create trigger share_end_on_call_update
  after update of arr_actual, dep_actual on public.service_call
  for each row
  when (old.arr_actual is distinct from new.arr_actual or old.dep_actual is distinct from new.dep_actual)
  execute function public.share_on_feed_change();

create trigger share_end_on_call_insert
  after insert on public.service_call
  for each row
  when (new.arr_actual is not null or new.dep_actual is not null)
  execute function public.share_on_feed_change();

create function public.create_share(service_id text, alight_tiploc text default null) returns jsonb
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
     or (select count(*) from public.share_created sc where sc.created_at > now() - interval '1 hour') >= 30 then
    raise exception 'share: sharing is busy, try later' using errcode = '53400';
  end if;

  insert into public.share (token_hash, service_id, alight_tiploc, alight_seq, hard_expires_at, revoke_hash)
  values (sha256(v_token), s.service_id, create_share.alight_tiploc, v_alight_seq, v_hard, sha256(v_revoke));
  insert into public.share_created (created_at) values (now());

  return jsonb_build_object('token', public.share_encode(v_token), 'revoke_key', public.share_encode(v_revoke), 'hard_expires_at', v_hard);
end;
$$;

create function public.resolve_share(token text) returns jsonb
language sql stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'service_id', sh.service_id,
    'alight_tiploc', sh.alight_tiploc,
    'live_until', least(sh.hard_expires_at, sh.delete_after),
    'ended_at', sh.ended_at,
    'ended_reason', sh.ended_reason)
  from public.share sh
  where sh.token_hash = sha256(public.share_decode(resolve_share.token))
    and now() < sh.hard_expires_at
    and (sh.delete_after is null or now() < sh.delete_after);
$$;

create function public.revoke_share(token text, revoke_key text) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.share sh
  where sh.token_hash = sha256(public.share_decode(revoke_share.token))
    and sh.revoke_hash = sha256(public.share_decode(revoke_share.revoke_key));
  return found;
end;
$$;

create function public.share_cleanup() returns void
language sql
security definer
set search_path = ''
as $$
  delete from public.share where now() > delete_after or now() > hard_expires_at;
  delete from public.share_created where created_at < now() - interval '1 hour';
$$;

revoke all on function
  public.share_decode(text), public.share_encode(bytea), public.share_journey_end(text, smallint),
  public.share_sync(text), public.share_on_feed_change(), public.share_cleanup(),
  public.create_share(text, text), public.resolve_share(text), public.revoke_share(text, text)
from public, anon, authenticated;
grant execute on function public.create_share(text, text), public.resolve_share(text), public.revoke_share(text, text) to anon, authenticated;

do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron with schema pg_catalog;
    perform cron.schedule('gbtt-share-expiry', '* * * * *', 'select public.share_cleanup()');
  end if;
end
$$;
