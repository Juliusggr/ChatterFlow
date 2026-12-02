-- 1. Enforce that two active chatters cannot share the same model in overlapping weekly shifts.
-- 2. Auto-checkout active chatter/dropper shifts when their scheduled shift window ends.

create or replace function private.schedule_slots_overlap(
  p_day1 int,
  p_start1 time,
  p_end1 time,
  p_day2 int,
  p_start2 time,
  p_end2 time
)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_week constant int := 10080; -- 7 * 1440 minutes
  s1 int;
  e1 int;
  s2 int;
  e2 int;
  a1_s int;
  a1_e int;
  a2_s int;
  a2_e int;
  b1_s int;
  b1_e int;
  b2_s int;
  b2_e int;
begin
  if p_day1 is null or p_start1 is null or p_end1 is null
     or p_day2 is null or p_start2 is null or p_end2 is null then
    return false;
  end if;
  if p_start1 = p_end1 or p_start2 = p_end2 then
    return false;
  end if;

  s1 := p_day1 * 1440 + extract(hour from p_start1)::int * 60 + extract(minute from p_start1)::int;
  e1 := p_day1 * 1440 + extract(hour from p_end1)::int * 60 + extract(minute from p_end1)::int;
  if e1 <= s1 then
    e1 := e1 + 1440;
  end if;

  s2 := p_day2 * 1440 + extract(hour from p_start2)::int * 60 + extract(minute from p_start2)::int;
  e2 := p_day2 * 1440 + extract(hour from p_end2)::int * 60 + extract(minute from p_end2)::int;
  if e2 <= s2 then
    e2 := e2 + 1440;
  end if;

  if e1 <= v_week then
    a1_s := s1;
    a1_e := e1;
    a2_s := null;
    a2_e := null;
  else
    a1_s := s1;
    a1_e := v_week;
    a2_s := 0;
    a2_e := e1 - v_week;
  end if;

  if e2 <= v_week then
    b1_s := s2;
    b1_e := e2;
    b2_s := null;
    b2_e := null;
  else
    b1_s := s2;
    b1_e := v_week;
    b2_s := 0;
    b2_e := e2 - v_week;
  end if;

  if a1_s < b1_e and b1_s < a1_e then
    return true;
  end if;
  if b2_s is not null and a1_s < b2_e and b2_s < a1_e then
    return true;
  end if;
  if a2_s is not null and a2_s < b1_e and b1_s < a2_e then
    return true;
  end if;
  if a2_s is not null and b2_s is not null and a2_s < b2_e and b2_s < a2_e then
    return true;
  end if;

  return false;
end;
$$;

create or replace function private.assert_no_chatter_model_shift_conflict(p_user_id uuid)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_model_name text;
  v_other_name text;
  v_day int;
  v_start_str text;
  v_end_str text;
  v_day_name text;
begin
  if p_user_id is null then
    return;
  end if;

  if not exists (
    select 1
    from public.profiles
    where id = p_user_id
      and role = 'chatter'
      and is_active = true
  ) then
    return;
  end if;

  select
    coalesce(nullif(trim(m.name), ''), nullif(trim(m.handle), ''), 'Modelo'),
    coalesce(nullif(trim(p2.full_name), ''), p2.username),
    s1.day_of_week,
    to_char(s1.start_time, 'HH24:MI'),
    to_char(s1.end_time, 'HH24:MI')
  into v_model_name, v_other_name, v_day, v_start_str, v_end_str
  from public.model_assignments as ma1
  join public.schedules as s1 on s1.user_id = ma1.user_id
  join public.model_assignments as ma2
    on ma2.model_id = ma1.model_id
   and ma2.user_id <> ma1.user_id
  join public.profiles as p2
    on p2.id = ma2.user_id
   and p2.role = 'chatter'
   and p2.is_active = true
  join public.schedules as s2 on s2.user_id = ma2.user_id
  join public.models as m on m.id = ma1.model_id
  where ma1.user_id = p_user_id
    and private.schedule_slots_overlap(
      s1.day_of_week, s1.start_time, s1.end_time,
      s2.day_of_week, s2.start_time, s2.end_time
    )
  order by s1.day_of_week, s1.start_time, p2.username
  limit 1;

  if found then
    v_day_name := case v_day
      when 0 then 'Lunes'
      when 1 then 'Martes'
      when 2 then 'Miércoles'
      when 3 then 'Jueves'
      when 4 then 'Viernes'
      when 5 then 'Sábado'
      when 6 then 'Domingo'
      else 'Día'
    end;
    raise exception 'La modelo % ya está asignada a % en el mismo turno (% %–%).',
      v_model_name, v_other_name, v_day_name, v_start_str, v_end_str
      using errcode = '23505';
  end if;
end;
$$;

create or replace function private.trg_check_chatter_model_shift_conflict()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.assert_no_chatter_model_shift_conflict(new.user_id);
  return null;
end;
$$;

create or replace function private.trg_check_chatter_model_shift_conflict_profile()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.assert_no_chatter_model_shift_conflict(new.id);
  return null;
end;
$$;

drop trigger if exists check_chatter_model_shift_on_assignments on public.model_assignments;
create constraint trigger check_chatter_model_shift_on_assignments
  after insert or update on public.model_assignments
  deferrable initially deferred
  for each row
  execute function private.trg_check_chatter_model_shift_conflict();

drop trigger if exists check_chatter_model_shift_on_schedules on public.schedules;
create constraint trigger check_chatter_model_shift_on_schedules
  after insert or update on public.schedules
  deferrable initially deferred
  for each row
  execute function private.trg_check_chatter_model_shift_conflict();

drop trigger if exists check_chatter_model_shift_on_profiles on public.profiles;
create constraint trigger check_chatter_model_shift_on_profiles
  after update of role, is_active on public.profiles
  deferrable initially deferred
  for each row
  when (new.role = 'chatter' and new.is_active = true)
  execute function private.trg_check_chatter_model_shift_conflict_profile();

create or replace function public.save_employee_schedule_and_assignments(
  p_user_id uuid,
  p_days jsonb,
  p_model_ids uuid[],
  p_replace_assignments boolean default true
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_caller uuid := (select auth.uid());
begin
  if not (select private.is_manager()) then
    raise exception 'Solo owner y admin pueden gestionar empleados' using errcode = '42501';
  end if;
  if p_user_id is null then
    raise exception 'Falta el empleado' using errcode = '22023';
  end if;

  delete from public.schedules where user_id = p_user_id;

  insert into public.schedules (user_id, day_of_week, start_time, end_time)
  select
    p_user_id,
    x.day_of_week,
    x.start_time,
    x.end_time
  from jsonb_to_recordset(coalesce(p_days, '[]'::jsonb)) as x(
    day_of_week int,
    start_time time,
    end_time time
  )
  where x.day_of_week between 0 and 6
    and x.start_time is not null
    and x.end_time is not null
    and x.start_time <> x.end_time;

  if p_replace_assignments then
    delete from public.model_assignments where user_id = p_user_id;

    insert into public.model_assignments (user_id, model_id, assigned_by)
    select distinct
      p_user_id,
      m_id,
      v_caller
    from unnest(coalesce(p_model_ids, '{}'::uuid[])) as m_id
    where m_id is not null;
  end if;
end;
$$;

revoke all on function private.schedule_slots_overlap(int, time, time, int, time, time) from public, anon;
revoke all on function private.assert_no_chatter_model_shift_conflict(uuid) from public, anon;
revoke all on function private.trg_check_chatter_model_shift_conflict() from public, anon;
revoke all on function private.trg_check_chatter_model_shift_conflict_profile() from public, anon;
revoke all on function public.save_employee_schedule_and_assignments(uuid, jsonb, uuid[], boolean) from public, anon;

grant execute on function private.schedule_slots_overlap(int, time, time, int, time, time) to authenticated, service_role;
grant execute on function private.assert_no_chatter_model_shift_conflict(uuid) to authenticated, service_role;
grant execute on function public.save_employee_schedule_and_assignments(uuid, jsonb, uuid[], boolean) to authenticated;

-- Auto check-out for chatters and droppers at the end of their scheduled shift.
create extension if not exists pg_cron;

create or replace function public.auto_checkout_expired_shifts(p_tz text default 'America/Caracas')
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tz text := 'America/Caracas';
  v_updated integer := 0;
begin
  if p_tz is not null and exists (select 1 from pg_timezone_names where name = p_tz) then
    v_tz := p_tz;
  end if;

  with expired as (
    select
      s.id,
      greatest(s.clock_in, win.window_end) as effective_clock_out
    from public.shifts as s
    join public.profiles as p on p.id = s.user_id
    cross join lateral private.clock_in_schedule_window(s.user_id, s.clock_in, v_tz) as win
    where s.status = 'active'
      and p.role in ('chatter', 'dropper')
      and now() >= win.window_end
  )
  update public.shifts as target
  set
    clock_out = expired.effective_clock_out,
    status = 'completed',
    total_minutes = greatest(
      0,
      floor(extract(epoch from (expired.effective_clock_out - target.clock_in)) / 60)::integer
    )
  from expired
  where target.id = expired.id
    and target.status = 'active';

  get diagnostics v_updated = row_count;
  return v_updated;
end;
$$;

revoke all on function public.auto_checkout_expired_shifts(text) from public, anon;
grant execute on function public.auto_checkout_expired_shifts(text) to authenticated, service_role;

create or replace function public.clock_in()
returns public.shifts
language plpgsql
security definer
set search_path = ''
as $$
declare
  created public.shifts;
begin
  if not (select private.is_active_member()) then
    raise exception 'Cuenta inactiva' using errcode = '42501';
  end if;
  perform public.auto_checkout_expired_shifts();
  if (select private.has_active_shift((select auth.uid()))) then
    raise exception 'Ya tienes un turno activo' using errcode = '23505';
  end if;
  insert into public.shifts (user_id, clock_in, status)
  values ((select auth.uid()), now(), 'active')
  returning * into created;
  return created;
end;
$$;

do $$
declare
  v_job_id bigint;
begin
  for v_job_id in
    select jobid from cron.job where jobname = 'auto-checkout-expired-shifts'
  loop
    perform cron.unschedule(v_job_id);
  end loop;
  perform cron.schedule(
    'auto-checkout-expired-shifts',
    '* * * * *',
    'select public.auto_checkout_expired_shifts();'
  );
end;
$$;

select public.auto_checkout_expired_shifts();
