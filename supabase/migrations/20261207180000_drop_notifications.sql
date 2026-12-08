-- Phase 1 cleanup: completely remove legacy notification tables, policies,
-- indexes, helper RPCs, realtime publication entries, and muted-fan state.
-- Core CRM tables (models, model_assignments, shifts, sales, model_transactions,
-- fans, ppv_timeline, chat_tips, publications, fan_arrivals) remain untouched.

-- 1. Safely remove notification tables from supabase_realtime publication
do $$
declare
  tbl text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach tbl in array array[
      'notification_history',
      'notified_events',
      'account_notify_state'
    ]
    loop
      if exists (
        select 1
        from pg_publication_tables
        where pubname = 'supabase_realtime'
          and schemaname = 'public'
          and tablename = tbl
      ) then
        execute format('alter publication supabase_realtime drop table public.%I', tbl);
      end if;
    end loop;
  end if;
end $$;

-- 2. Drop RLS policies exclusive to notification tables (guarded if table already absent)
do $$
begin
  if to_regclass('public.notification_history') is not null then
    execute 'drop policy if exists notification_history_access on public.notification_history';
  end if;
  if to_regclass('public.notified_events') is not null then
    execute 'drop policy if exists notified_events_access on public.notified_events';
  end if;
  if to_regclass('public.account_notify_state') is not null then
    execute 'drop policy if exists account_notify_state_access on public.account_notify_state';
  end if;
end $$;

-- 3. Drop auxiliary RPCs & indexes exclusive to notifications / muted fans
drop function if exists public.prune_my_notified_events(timestamptz);
drop function if exists public.set_fan_muted(uuid, text, boolean);

drop index if exists public.notification_history_created_idx;
drop index if exists public.notified_events_at_idx;
drop index if exists public.notified_events_user_at_idx;
drop index if exists public.account_notify_state_unread_idx;
drop index if exists public.fans_model_muted_idx;

-- 4. Restore clean public.upsert_fans_batch without is_muted dependency, then drop fans.is_muted
create or replace function public.upsert_fans_batch(
  p_model_id uuid,
  p_items jsonb
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rows integer := 0;
begin
  if not (select private.can_access_model(p_model_id)) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    return 0;
  end if;

  with parsed as (
    select distinct on (btrim(item ->> 'of_fan_id'))
      btrim(item ->> 'of_fan_id') as of_fan_id,
      coalesce(btrim(item ->> 'username'), '') as username,
      nullif(btrim(item ->> 'sub_status'), '') as sub_status,
      (item ->> 'sub_cost')::numeric(12, 2) as sub_cost,
      nullif(btrim(item ->> 'sub_duration'), '') as sub_duration,
      (item ->> 'auto_renewal')::boolean as auto_renewal,
      (item ->> 'total_spend')::numeric(12, 2) as total_spend,
      (item ->> 'ppv_total')::numeric(12, 2) as ppv_total,
      (item ->> 'tip_total')::numeric(12, 2) as tip_total,
      coalesce((item ->> 'official_spend')::boolean, false) as official_spend,
      nullif(btrim(item ->> 'last_spend_at'), '')::timestamptz as last_spend_at,
      (item ->> 'highest_spend')::numeric(12, 2) as highest_spend,
      item -> 'lists_json' as lists_json
    from jsonb_array_elements(p_items) as item
    where coalesce(btrim(item ->> 'of_fan_id'), '') <> ''
  )
  insert into public.fans (
    model_id,
    of_fan_id,
    username,
    sub_status,
    sub_cost,
    sub_duration,
    auto_renewal,
    total_spend,
    ppv_total,
    tip_total,
    official_spend,
    last_spend_at,
    highest_spend,
    lists_json,
    updated_at
  )
  select
    p_model_id,
    parsed.of_fan_id,
    parsed.username,
    parsed.sub_status,
    parsed.sub_cost,
    parsed.sub_duration,
    parsed.auto_renewal,
    coalesce(parsed.total_spend, 0),
    coalesce(parsed.ppv_total, 0),
    coalesce(parsed.tip_total, 0),
    parsed.official_spend,
    parsed.last_spend_at,
    coalesce(parsed.highest_spend, 0),
    coalesce(parsed.lists_json, '[]'::jsonb),
    now()
  from parsed
  on conflict (model_id, of_fan_id) do update set
    username = case when excluded.username <> '' then excluded.username else public.fans.username end,
    sub_status = coalesce(excluded.sub_status, public.fans.sub_status),
    sub_cost = coalesce(excluded.sub_cost, public.fans.sub_cost),
    sub_duration = coalesce(excluded.sub_duration, public.fans.sub_duration),
    auto_renewal = coalesce(excluded.auto_renewal, public.fans.auto_renewal),
    total_spend = case
      when excluded.official_spend then greatest(excluded.total_spend, public.fans.total_spend)
      when not public.fans.official_spend and excluded.total_spend > 0 then excluded.total_spend
      else public.fans.total_spend
    end,
    ppv_total = case when excluded.ppv_total > 0 then excluded.ppv_total else public.fans.ppv_total end,
    tip_total = case when excluded.tip_total > 0 then excluded.tip_total else public.fans.tip_total end,
    official_spend = public.fans.official_spend or excluded.official_spend,
    last_spend_at = coalesce(excluded.last_spend_at, public.fans.last_spend_at),
    highest_spend = greatest(excluded.highest_spend, public.fans.highest_spend),
    lists_json = case
      when excluded.lists_json is not null and excluded.lists_json <> '[]'::jsonb then excluded.lists_json
      else public.fans.lists_json
    end,
    updated_at = now();

  get diagnostics v_rows = row_count;
  return v_rows;
end;
$$;

revoke all on function public.upsert_fans_batch(uuid, jsonb) from public, anon;
grant execute on function public.upsert_fans_batch(uuid, jsonb) to authenticated;

alter table public.fans drop column if exists is_muted;

-- 5. Drop notification tables
drop table if exists public.notification_history cascade;
drop table if exists public.notified_events cascade;
drop table if exists public.account_notify_state cascade;
