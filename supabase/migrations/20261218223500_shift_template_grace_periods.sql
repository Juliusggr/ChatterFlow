-- Configurable grace periods per shift template:
-- - Droppers: grace_before_minutes and grace_after_minutes (for subscriber attribution).
-- - Chatters: grace_after_minutes only (for sale attribution after shift end).

do $$
declare
  v_had_grace_before boolean;
  v_had_grace_after boolean;
begin
  select exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'shift_templates' and column_name = 'grace_before_minutes'
  ) into v_had_grace_before;

  select exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'shift_templates' and column_name = 'grace_after_minutes'
  ) into v_had_grace_after;

  if not v_had_grace_before then
    alter table public.shift_templates
      add column grace_before_minutes integer not null default 0;
  end if;

  if not v_had_grace_after then
    alter table public.shift_templates
      add column grace_after_minutes integer not null default 0;
  end if;

  -- Preserve existing live overnight windows only on the first run of this migration.
  if not v_had_grace_after then
    update public.shift_templates
    set grace_after_minutes = 120
    where role = 'dropper'
      and start_time = time '18:00'
      and end_time = time '02:00'
      and grace_after_minutes = 0;

    update public.shift_templates
    set grace_after_minutes = 60
    where role = 'chatter'
      and start_time = time '21:00'
      and end_time = time '04:00'
      and grace_after_minutes = 0;
  end if;
end;
$$;

update public.shift_templates
set grace_before_minutes = 0
where role = 'chatter'
  and grace_before_minutes <> 0;

alter table public.shift_templates drop constraint if exists shift_templates_grace_before_range;
alter table public.shift_templates drop constraint if exists shift_templates_grace_after_range;
alter table public.shift_templates drop constraint if exists shift_templates_chatter_no_grace_before;

alter table public.shift_templates
  add constraint shift_templates_grace_before_range check (grace_before_minutes between 0 and 720),
  add constraint shift_templates_grace_after_range check (grace_after_minutes between 0 and 720),
  add constraint shift_templates_chatter_no_grace_before check (role <> 'chatter' or grace_before_minutes = 0);

drop function if exists public.update_shift_template(uuid, text, text, time, time, boolean);

create or replace function public.update_shift_template(
  p_id uuid,
  p_role text,
  p_name text default null,
  p_start_time time default null,
  p_end_time time default null,
  p_update_schedules boolean default true,
  p_grace_before_minutes integer default 0,
  p_grace_after_minutes integer default 0
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old public.shift_templates%rowtype;
  v_clean_name text := trim(coalesce(p_name, ''));
  v_grace_before integer := coalesce(p_grace_before_minutes, 0);
  v_grace_after integer := coalesce(p_grace_after_minutes, 0);
  v_hours_changed boolean;
  v_other_shares_old boolean := false;
  v_assigned_count integer := 0;
  v_updated_schedules integer := 0;
  v_affected_user uuid;
begin
  if not (select private.is_manager()) then
    raise exception 'Solo owner y admin pueden gestionar turnos' using errcode = '42501';
  end if;

  if p_id is null then
    raise exception 'Falta el turno a modificar' using errcode = '22023';
  end if;
  if p_role not in ('chatter', 'dropper') then
    raise exception 'El rol del turno debe ser chatter o dropper' using errcode = '22023';
  end if;
  if p_start_time is null or p_end_time is null then
    raise exception 'Debes indicar la hora de inicio y fin' using errcode = '22023';
  end if;
  if p_start_time = p_end_time then
    raise exception 'La hora de fin debe ser distinta a la de inicio' using errcode = '22023';
  end if;
  if v_clean_name not in ('Diurno', 'Tarde', 'Noche') then
    raise exception 'El nombre del turno debe ser Diurno, Tarde o Noche' using errcode = '22023';
  end if;
  if v_grace_before < 0 or v_grace_before > 720 then
    raise exception 'El período de gracia antes del turno debe estar entre 0 y 720 minutos' using errcode = '22023';
  end if;
  if v_grace_after < 0 or v_grace_after > 720 then
    raise exception 'El período de gracia después del turno debe estar entre 0 y 720 minutos' using errcode = '22023';
  end if;
  if p_role = 'chatter' and v_grace_before <> 0 then
    raise exception 'En Chatters el período de gracia solo aplica después del turno' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('shift-templates-write', 0));

  select * into v_old
  from public.shift_templates
  where id = p_id
  for update;

  if not found then
    raise exception 'No se encontró el turno solicitado' using errcode = 'P0002';
  end if;

  select exists (
    select 1
    from public.shift_templates as st
    where st.id <> p_id
      and st.start_time = v_old.start_time
      and st.end_time = v_old.end_time
  ) into v_other_shares_old;

  if p_role <> v_old.role then
    select count(distinct s.user_id)::int into v_assigned_count
    from public.schedules as s
    join public.profiles as p on p.id = s.user_id
    where s.start_time = v_old.start_time
      and s.end_time = v_old.end_time
      and p.role = v_old.role;

    if v_assigned_count > 0 then
      raise exception 'No puedes cambiar el rol de este turno mientras haya % empleado(s) asignado(s).',
        v_assigned_count
        using errcode = '23505';
    end if;

    if (
      select count(*)
      from public.shift_templates
      where role = v_old.role
    ) <= 1 then
      raise exception 'Debe existir al menos un turno para %.',
        case when v_old.role = 'dropper' then 'Droppers' else 'Chatters' end
        using errcode = '22023';
    end if;
  end if;

  if exists (
    select 1
    from public.shift_templates as st
    where st.id <> p_id
      and st.role = p_role
      and st.start_time = p_start_time
      and st.end_time = p_end_time
  ) then
    raise exception 'Ya existe un turno con ese horario (%–%) para %.',
      to_char(p_start_time, 'HH24:MI'),
      to_char(p_end_time, 'HH24:MI'),
      case when p_role = 'dropper' then 'Droppers' else 'Chatters' end
      using errcode = '23505';
  end if;

  v_hours_changed := (v_old.start_time <> p_start_time or v_old.end_time <> p_end_time);

  update public.shift_templates
  set
    role = p_role,
    name = v_clean_name,
    start_time = p_start_time,
    end_time = p_end_time,
    grace_before_minutes = v_grace_before,
    grace_after_minutes = v_grace_after,
    updated_at = now()
  where id = p_id;

  if p_update_schedules and v_hours_changed then
    for v_affected_user in
      select distinct s.user_id
      from public.schedules as s
      join public.profiles as p on p.id = s.user_id
      where s.start_time = v_old.start_time
        and s.end_time = v_old.end_time
        and (
          p.role = v_old.role
          or (not v_other_shares_old and p.role in ('owner', 'admin'))
        )
      order by s.user_id
    loop
      perform pg_advisory_xact_lock(hashtextextended('employee-model-user:' || v_affected_user::text, 0));
    end loop;

    update public.schedules as s
    set
      start_time = p_start_time,
      end_time = p_end_time
    from public.profiles as p
    where p.id = s.user_id
      and s.start_time = v_old.start_time
      and s.end_time = v_old.end_time
      and (
        p.role = v_old.role
        or (not v_other_shares_old and p.role in ('owner', 'admin'))
      );

    get diagnostics v_updated_schedules = row_count;
  end if;

  return v_updated_schedules;
end;
$$;

revoke all on function public.update_shift_template(uuid, text, text, time, time, boolean, integer, integer) from public, anon;
grant execute on function public.update_shift_template(uuid, text, text, time, time, boolean, integer, integer) to authenticated, service_role;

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
    left join public.shift_templates as st
      on st.role = 'chatter'
     and st.start_time = (win.window_start at time zone v_tz)::time
     and st.end_time = (win.window_end at time zone v_tz)::time
    where shift.user_id = p_user
      and (shift.clock_in at time zone 'America/Caracas')::date >= date '2026-11-27'
      and p_at >= win.window_start
      and p_at < (
        case
          when st.id is not null then win.window_end + make_interval(mins => st.grace_after_minutes)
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
