-- Active droppers are exclusive per model. Chatters are exclusive per overlapping shift.
create or replace function private.assert_no_employee_model_conflict(
  p_user_id uuid,
  p_model_id uuid,
  p_check_dropper boolean
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_role text;
  v_model_id uuid;
  v_model_name text;
  v_other_name text;
  v_day int;
  v_start time;
  v_end time;
  v_day_name text;
begin
  -- Serialize assignment checks with concurrent role and schedule changes for this employee.
  perform pg_advisory_xact_lock(hashtextextended('employee-model-user:' || p_user_id::text, 0));

  select role into v_role
  from public.profiles
  where id = p_user_id
    and role in ('chatter', 'dropper')
    and is_active;

  if v_role is null or (v_role = 'dropper' and not p_check_dropper) then
    return;
  end if;

  -- Use the same lock order for employees who share several models.
  for v_model_id in
    select model_id
    from public.model_assignments
    where user_id = p_user_id
    order by model_id
  loop
    perform pg_advisory_xact_lock(
      hashtextextended('employee-model:' || v_role || ':' || v_model_id::text, 0)
    );
  end loop;

  select
    coalesce(nullif(trim(m.name), ''), nullif(trim(m.handle), ''), 'Modelo'),
    coalesce(nullif(trim(other.full_name), ''), other.username),
    s1.day_of_week,
    s1.start_time,
    s1.end_time
  into v_model_name, v_other_name, v_day, v_start, v_end
  from public.model_assignments as ma1
  join public.model_assignments as ma2
    on ma2.model_id = ma1.model_id
   and ma2.user_id <> ma1.user_id
  join public.profiles as other
    on other.id = ma2.user_id
   and other.role = v_role
   and other.is_active
  join public.models as m on m.id = ma1.model_id
  left join public.schedules as s1 on s1.user_id = ma1.user_id and v_role = 'chatter'
  left join public.schedules as s2 on s2.user_id = ma2.user_id and v_role = 'chatter'
  where ma1.user_id = p_user_id
    and (v_role = 'chatter' or p_model_id is null or ma1.model_id = p_model_id)
    and (
      v_role = 'dropper'
      or private.schedule_slots_overlap(
        s1.day_of_week, s1.start_time, s1.end_time,
        s2.day_of_week, s2.start_time, s2.end_time
      )
    )
  order by s1.day_of_week, s1.start_time, other.username, m.id
  limit 1;

  if not found then
    return;
  end if;

  if v_role = 'dropper' then
    raise exception 'La modelo % ya está asignada al dropper %.', v_model_name, v_other_name
      using errcode = '23505';
  end if;

  v_day_name := (array['Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo'])[v_day + 1];
  raise exception 'La modelo % ya está asignada a % en el mismo turno (% %–%).',
    v_model_name, v_other_name, v_day_name, to_char(v_start, 'HH24:MI'), to_char(v_end, 'HH24:MI')
    using errcode = '23505';
end;
$$;

revoke all on function private.assert_no_employee_model_conflict(uuid, uuid, boolean) from public, anon, authenticated;

create or replace function private.trg_check_chatter_model_shift_conflict()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_table_name = 'model_assignments' then
    if tg_op = 'UPDATE' and old.user_id = new.user_id and old.model_id = new.model_id then
      return null;
    end if;

    perform private.assert_no_employee_model_conflict(new.user_id, new.model_id, true);
  else
    perform private.assert_no_employee_model_conflict(new.user_id, null, false);
  end if;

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
  perform private.assert_no_employee_model_conflict(new.id, null, true);
  return null;
end;
$$;

drop trigger if exists check_chatter_model_shift_on_profiles on public.profiles;
create constraint trigger check_chatter_model_shift_on_profiles
  after update of role, is_active on public.profiles
  deferrable initially deferred
  for each row
  when (
    new.role in ('chatter', 'dropper')
    and new.is_active
    and (old.role is distinct from new.role or old.is_active is distinct from new.is_active)
  )
  execute function private.trg_check_chatter_model_shift_conflict_profile();

drop function private.assert_no_chatter_model_shift_conflict(uuid);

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
  v_model_ids uuid[] := array_remove(coalesce(p_model_ids, '{}'::uuid[]), null);
begin
  if not (select private.is_manager()) then
    raise exception 'Solo owner y admin pueden gestionar empleados' using errcode = '42501';
  end if;
  if p_user_id is null then
    raise exception 'Falta el empleado' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('employee-model-user:' || p_user_id::text, 0));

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
    -- Keep retained rows so edits can proceed with existing shared dropper assignments.
    delete from public.model_assignments
    where user_id = p_user_id
      and not (model_id = any(v_model_ids));

    insert into public.model_assignments (user_id, model_id, assigned_by)
    select p_user_id, model_id, v_caller
    from unnest(v_model_ids) as model_ids(model_id)
    on conflict (user_id, model_id) do nothing;
  end if;
end;
$$;
