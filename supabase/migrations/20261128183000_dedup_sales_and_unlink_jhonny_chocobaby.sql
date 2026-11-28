-- 1. Unlink the $16.99 chocobaby sale from jhonny on today's report (2026-11-28 America/Caracas)
--    without deleting any creator/transaction records from model_transactions or model_earnings.
delete from public.sales as s
using public.profiles as p, public.models as m
where p.id = s.employee_id
  and m.id = s.model_id
  and (
    lower(trim(p.username)) = 'jhonny'
    or lower(trim(p.full_name)) like '%jhonny%'
  )
  and (
    replace(lower(coalesce(m.name, '')), ' ', '') like '%chocobaby%'
    or replace(lower(coalesce(m.handle, '')), '@', '') like '%chocobaby%'
    or lower(coalesce(m.external_key, '')) like '%chocobaby%'
    or not exists (
      select 1
      from public.model_assignments as ma
      where ma.user_id = s.employee_id
        and ma.model_id = s.model_id
    )
  )
  and round(s.amount_gross, 2) = 16.99
  and (s.recorded_at at time zone 'America/Caracas')::date = date '2026-11-28';

-- 2. Deduplicate both PPV and Tip sales in record_sale, serialize concurrent calls
--    per (model, category, amount) with an advisory lock, and allow empty fan_platform_id
--    from one source to match a populated fan_platform_id from another source.
create or replace function public.record_sale(
  p_external_key text,
  p_fan_platform_id text,
  p_amount_gross numeric,
  p_amount_net numeric,
  p_category text,
  p_recorded_at timestamptz,
  p_source_id text,
  p_timezone text default 'America/Caracas'
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_model uuid;
  v_user uuid := (select auth.uid());
  v_role text;
  v_event_at timestamptz := coalesce(p_recorded_at, now());
  v_id uuid;
  v_fan text := regexp_replace(coalesce(trim(p_fan_platform_id), ''), '^[uU]', '');
  v_dedup_seconds int;
begin
  if v_user is null or not (select private.is_active_member()) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select profile.role into v_role
  from public.profiles as profile
  where profile.id = v_user;
  if v_role <> 'chatter' then
    raise exception 'Solo los chatters registran ventas' using errcode = '42501';
  end if;
  if not (select private.chatter_sale_allowed(v_user, v_event_at, p_timezone)) then
    raise exception 'La venta está fuera del horario del turno' using errcode = '42501';
  end if;
  select id into v_model
  from public.models
  where external_key = p_external_key;
  if v_model is null or not (select private.can_access_model(v_model)) then
    raise exception 'Modelo no asignado' using errcode = '42501';
  end if;

  if p_category in ('ppv', 'tip') then
    perform pg_advisory_xact_lock(
      hashtext(v_model::text || ':' || p_category || ':' || round(p_amount_gross, 2)::text)
    );
    v_dedup_seconds := case when p_category = 'ppv' then 300 else 120 end;
    if exists (
      select 1
      from public.sales as existing
      where existing.employee_id = v_user
        and existing.model_id = v_model
        and existing.category = p_category
        and abs(existing.amount_gross - p_amount_gross) <= 0.01
        and (
          v_fan = ''
          or existing.fan_platform_id = ''
          or regexp_replace(existing.fan_platform_id, '^[uU]', '') = v_fan
        )
        and abs(extract(epoch from (existing.recorded_at - v_event_at))) < v_dedup_seconds
    ) then
      return null;
    end if;
  end if;

  insert into public.sales (
    model_id,
    employee_id,
    fan_platform_id,
    amount_gross,
    amount_net,
    category,
    recorded_at,
    source_id
  )
  values (
    v_model,
    v_user,
    v_fan,
    p_amount_gross,
    p_amount_net,
    p_category,
    v_event_at,
    p_source_id
  )
  on conflict (source_id) do nothing
  returning id into v_id;
  return v_id;
end;
$$;

-- 3. Remove any existing duplicate PPV or Tip sales already stored under different source_ids.
delete from public.sales as later
where later.category in ('ppv', 'tip')
  and exists (
    select 1
    from public.sales as earlier
    where earlier.id <> later.id
      and earlier.employee_id = later.employee_id
      and earlier.model_id = later.model_id
      and earlier.category = later.category
      and abs(earlier.amount_gross - later.amount_gross) <= 0.01
      and (
        earlier.fan_platform_id = ''
        or later.fan_platform_id = ''
        or regexp_replace(earlier.fan_platform_id, '^[uU]', '') = regexp_replace(later.fan_platform_id, '^[uU]', '')
      )
      and abs(extract(epoch from (later.recorded_at - earlier.recorded_at)))
          < (case when later.category = 'ppv' then 300 else 120 end)
      and (
        earlier.recorded_at < later.recorded_at
        or (earlier.recorded_at = later.recorded_at and earlier.id < later.id)
      )
  );
