-- 1. Fix publication authorship: wall scrapes (p_author_user_id IS NULL) must NOT stamp the viewer as author.
-- 2. Extend chatter overnight sale attribution window until 5:00 a. m. (keeping auto-checkout at 4:00 a. m.).
-- 3. Update morning dropper schedule preset from 09:00-17:00 to 09:00-18:00.
-- 4. Clean up misattributed daytime wall-scraped posts and accidental 0-post dropper_shift_reports rows.

create or replace function public.record_publication(
  p_model_id uuid,
  p_of_post_id text,
  p_created_at timestamp with time zone,
  p_author_user_id uuid default null
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_post_id text := btrim(coalesce(p_of_post_id, ''));
  v_created timestamptz := coalesce(p_created_at, now());
  v_caller uuid := (select auth.uid());
  v_author uuid := null;
  v_rows integer := 0;
begin
  if not (select private.can_access_model(p_model_id)) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if v_post_id = '' then
    return false;
  end if;
  if (v_created at time zone 'America/Caracas')::date <= date '2026-11-25' then
    return false;
  end if;

  if p_author_user_id is not null
     and (p_author_user_id = v_caller or (select private.is_manager())) then
    select id into v_author
    from public.profiles
    where id = p_author_user_id
      and role = 'dropper'
      and is_active;
  end if;

  insert into public.publications (model_id, of_post_id, created_at, author_user_id)
  values (p_model_id, v_post_id, v_created, v_author)
  on conflict (model_id, of_post_id) do update
    set author_user_id = coalesce(public.publications.author_user_id, excluded.author_user_id)
    where public.publications.author_user_id is null and excluded.author_user_id is not null;

  get diagnostics v_rows = row_count;
  return v_rows > 0;
end;
$$;

create or replace function public.record_publications_batch(
  p_model_id uuid,
  p_items jsonb,
  p_author_user_id uuid default null
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller uuid := (select auth.uid());
  v_author uuid := null;
  v_rows integer := 0;
begin
  if not (select private.can_access_model(p_model_id)) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    return 0;
  end if;

  if p_author_user_id is not null
     and (p_author_user_id = v_caller or (select private.is_manager())) then
    select id into v_author
    from public.profiles
    where id = p_author_user_id
      and role = 'dropper'
      and is_active;
  end if;

  with parsed as (
    select distinct on (btrim(item ->> 'of_post_id'))
      btrim(item ->> 'of_post_id') as of_post_id,
      coalesce(nullif(btrim(item ->> 'created_at'), '')::timestamptz, now()) as created_at
    from jsonb_array_elements(p_items) as item
    where coalesce(btrim(item ->> 'of_post_id'), '') <> ''
  )
  insert into public.publications (model_id, of_post_id, created_at, author_user_id)
  select p_model_id, parsed.of_post_id, parsed.created_at, v_author
  from parsed
  where (parsed.created_at at time zone 'America/Caracas')::date > date '2026-11-25'
  on conflict (model_id, of_post_id) do update
    set author_user_id = coalesce(public.publications.author_user_id, excluded.author_user_id)
    where public.publications.author_user_id is null and excluded.author_user_id is not null;

  get diagnostics v_rows = row_count;
  return v_rows;
end;
$$;

revoke all on function public.record_publication(uuid, text, timestamptz, uuid) from public, anon;
revoke all on function public.record_publications_batch(uuid, jsonb, uuid) from public, anon;
grant execute on function public.record_publication(uuid, text, timestamptz, uuid) to authenticated, service_role;
grant execute on function public.record_publications_batch(uuid, jsonb, uuid) to authenticated, service_role;

create or replace function private.chatter_sale_allowed(
  p_user uuid,
  p_at timestamptz,
  p_tz text default 'America/Caracas'
)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_tz text := 'America/Caracas';
begin
  if p_at is null then
    return false;
  end if;
  if p_tz is not null and exists (select 1 from pg_timezone_names where name = p_tz) then
    v_tz := p_tz;
  end if;

  if (p_at at time zone 'America/Caracas')::date <= date '2026-11-26' then
    return false;
  end if;
  if (p_at at time zone v_tz)::date <= date '2026-11-26' then
    return false;
  end if;

  if not exists (select 1 from public.schedules where user_id = p_user) then
    return private.event_in_clock_shift(p_user, p_at);
  end if;

  return exists (
    select 1
    from public.shifts as shift
    cross join lateral private.clock_in_schedule_window(shift.user_id, shift.clock_in, v_tz) as win
    where shift.user_id = p_user
      and (shift.clock_in at time zone 'America/Caracas')::date >= date '2026-11-27'
      and p_at >= win.window_start
      and p_at < (
        case
          when (win.window_end at time zone v_tz)::time > time '00:00'
           and (win.window_end at time zone v_tz)::time < time '05:00'
          then (date_trunc('day', win.window_end at time zone v_tz) + time '05:00') at time zone v_tz
          else win.window_end
        end
      )
  );
end;
$$;

revoke all on function private.chatter_sale_allowed(uuid, timestamptz, text) from public, anon;
grant execute on function private.chatter_sale_allowed(uuid, timestamptz, text) to authenticated, service_role;

revoke all on function public.record_sale(text, text, numeric, numeric, text, timestamptz, text, text) from public, anon;
grant execute on function public.record_sale(text, text, numeric, numeric, text, timestamptz, text, text) to authenticated, service_role;

update public.schedules as s
set end_time = time '18:00'
from public.profiles as p
where p.id = s.user_id
  and p.role = 'dropper'
  and s.start_time = time '09:00'
  and s.end_time = time '17:00';

update public.publications
set author_user_id = '91f34481-e9b7-474e-96cb-99b22f50a22e'
where model_id = '8648d4a0-adf9-44cd-86c0-72252071609f'
  and author_user_id = '243d6bac-f54d-4b25-baf4-309c68a8ff50'
  and created_at >= timestamp '2026-12-04 09:00:00' at time zone 'America/Caracas'
  and created_at <  timestamp '2026-12-04 18:00:00' at time zone 'America/Caracas';

update public.publications
set author_user_id = null
where author_user_id = '243d6bac-f54d-4b25-baf4-309c68a8ff50'
  and (created_at at time zone 'America/Caracas')::time >= time '05:00:00'
  and (created_at at time zone 'America/Caracas')::time <  time '18:00:00';

delete from public.dropper_shift_reports as dsr
where dsr.publications_count = 0
  and not exists (
    select 1
    from public.model_assignments as ma
    where ma.user_id = dsr.dropper_user_id
      and ma.model_id = dsr.model_id
  );

update public.dropper_shift_reports as dsr
set
  schedule_label = '9:00 a. m. – 6:00 p. m.',
  publications_count = (
    select count(*)::int
    from public.publications as pub
    where pub.model_id = dsr.model_id
      and pub.created_at >= timestamp '2026-12-04 09:00:00' at time zone 'America/Caracas'
      and pub.created_at <  timestamp '2026-12-04 18:00:00' at time zone 'America/Caracas'
      and (pub.author_user_id = dsr.dropper_user_id or pub.author_user_id is null)
  ),
  subscriptions_count = (
    select count(*)::int
    from public.fan_arrivals as fa
    where fa.model_id = dsr.model_id
      and fa.arrived_at >= timestamp '2026-12-04 09:00:00' at time zone 'America/Caracas'
      and fa.arrived_at <  timestamp '2026-12-04 18:00:00' at time zone 'America/Caracas'
  ),
  updated_at = now()
where dsr.shift_id = '35c9e47b-2c8f-43ef-8ed6-5275475e2e1a'
  and dsr.dropper_user_id = '91f34481-e9b7-474e-96cb-99b22f50a22e';

-- Restore amdres's 152 Choco Baby drops reported at checkout on Dec 4 (lost while unassigned during live drop rotation).
update public.dropper_shift_reports
set
  publications_count = 152,
  subscriptions_count = 5,
  updated_at = now()
where shift_id = '35c9e47b-2c8f-43ef-8ed6-5275475e2e1a'
  and dropper_user_id = '91f34481-e9b7-474e-96cb-99b22f50a22e'
  and model_id = '8648d4a0-adf9-44cd-86c0-72252071609f';

-- Move juliocesar's late 5 dic check-in to the 4 dic night shift (18:00 -> 02:00 Caracas) and complete checkout.
update public.shifts
set
  clock_in = timestamp '2026-12-04 18:00:00' at time zone 'America/Caracas',
  clock_out = timestamp '2026-12-05 02:00:00' at time zone 'America/Caracas',
  status = 'completed',
  total_minutes = 480
where id = '92745c6e-7d05-45b8-9a12-f2bdb18b84b6'
  and user_id = '1fcb2ce9-1a27-45c5-a53b-ea179947ee42';

insert into public.dropper_shift_reports (
  shift_id,
  dropper_user_id,
  model_id,
  shift_start,
  shift_end,
  schedule_label,
  status,
  publications_count,
  subscriptions_count,
  updated_at
)
select
  '92745c6e-7d05-45b8-9a12-f2bdb18b84b6'::uuid,
  ma.user_id,
  ma.model_id,
  timestamp '2026-12-04 18:00:00' at time zone 'America/Caracas',
  timestamp '2026-12-05 02:00:00' at time zone 'America/Caracas',
  '6:00 p. m. – 2:00 a. m.',
  'completed',
  (
    select count(*)::int
    from public.publications pub
    where pub.model_id = ma.model_id
      and pub.created_at >= timestamp '2026-12-04 18:00:00' at time zone 'America/Caracas'
      and pub.created_at <= timestamp '2026-12-05 02:00:00' at time zone 'America/Caracas'
      and (pub.author_user_id = ma.user_id or pub.author_user_id is null)
  ),
  (
    select count(*)::int
    from public.fan_arrivals fa
    where fa.model_id = ma.model_id
      and fa.arrived_at >= timestamp '2026-12-04 18:00:00' at time zone 'America/Caracas'
      and fa.arrived_at <  timestamp '2026-12-05 04:00:00' at time zone 'America/Caracas'
  ),
  now()
from public.model_assignments ma
where ma.user_id = '1fcb2ce9-1a27-45c5-a53b-ea179947ee42'
on conflict (shift_id, model_id) do update
set
  shift_start = excluded.shift_start,
  shift_end = excluded.shift_end,
  schedule_label = excluded.schedule_label,
  status = 'completed',
  publications_count = excluded.publications_count,
  subscriptions_count = excluded.subscriptions_count,
  updated_at = now();
