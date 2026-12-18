-- Configurable shift templates (turnos) managed from "Equipos y Roles".
-- Existing hardcoded defaults are seeded idempotently so current schedules remain valid.

create table if not exists public.shift_templates (
  id uuid primary key default gen_random_uuid(),
  role text not null,
  name text not null,
  start_time time not null,
  end_time time not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint shift_templates_role_check check (role in ('chatter', 'dropper')),
  constraint shift_templates_name_check check (name in ('Diurno', 'Tarde', 'Noche')),
  constraint shift_templates_time_check check (start_time <> end_time),
  constraint shift_templates_role_times_unique unique (role, start_time, end_time)
);

create index if not exists shift_templates_role_start_idx
  on public.shift_templates (role, start_time, end_time);

-- Normalize existing rows if an earlier version of this migration was already applied.
update public.shift_templates
set name = case
  when lower(trim(name)) = 'diurno' then 'Diurno'
  when lower(trim(name)) = 'tarde' then 'Tarde'
  when lower(trim(name)) = 'noche' then 'Noche'
  when end_time < start_time or start_time >= time '18:00' or start_time < time '05:00' then 'Noche'
  when start_time >= time '12:00' then 'Tarde'
  else 'Diurno'
end
where name not in ('Diurno', 'Tarde', 'Noche') or name is null;

alter table public.shift_templates drop constraint if exists shift_templates_name_length;
alter table public.shift_templates drop constraint if exists shift_templates_name_check;
alter table public.shift_templates alter column name drop default;
alter table public.shift_templates alter column name set not null;
alter table public.shift_templates
  add constraint shift_templates_name_check check (name in ('Diurno', 'Tarde', 'Noche'));

insert into public.shift_templates (role, name, start_time, end_time)
values
  ('dropper', 'Diurno', time '09:00', time '18:00'),
  ('dropper', 'Noche', time '18:00', time '02:00'),
  ('chatter', 'Diurno', time '08:00', time '14:00'),
  ('chatter', 'Tarde', time '14:00', time '21:00'),
  ('chatter', 'Noche', time '21:00', time '04:00')
on conflict (role, start_time, end_time) do nothing;

alter table public.shift_templates enable row level security;
alter table public.shift_templates force row level security;

drop policy if exists shift_templates_select_members on public.shift_templates;
create policy shift_templates_select_members on public.shift_templates
  for select to authenticated
  using ((select private.is_active_member()));

drop policy if exists shift_templates_insert_managers on public.shift_templates;
create policy shift_templates_insert_managers on public.shift_templates
  for insert to authenticated
  with check ((select private.is_manager()));

drop policy if exists shift_templates_update_managers on public.shift_templates;
create policy shift_templates_update_managers on public.shift_templates
  for update to authenticated
  using ((select private.is_manager()))
  with check ((select private.is_manager()));

drop policy if exists shift_templates_delete_managers on public.shift_templates;
create policy shift_templates_delete_managers on public.shift_templates
  for delete to authenticated
  using ((select private.is_manager()));

revoke all on public.shift_templates from public, anon;
grant select, insert, update, delete on public.shift_templates to authenticated;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (
      select 1
      from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = 'shift_templates'
    ) then
      execute 'alter publication supabase_realtime add table public.shift_templates';
    end if;
  end if;
end;
$$;

create or replace function public.update_shift_template(
  p_id uuid,
  p_role text,
  p_name text default null,
  p_start_time time default null,
  p_end_time time default null,
  p_update_schedules boolean default true
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old public.shift_templates%rowtype;
  v_clean_name text := trim(coalesce(p_name, ''));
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

    -- Keep at least one template for the previous role.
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
    updated_at = now()
  where id = p_id;

  if p_update_schedules and v_hours_changed then
    -- Lock affected employees in deterministic order to avoid deadlocks.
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

create or replace function public.delete_shift_template(p_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old public.shift_templates%rowtype;
  v_other_shares_old boolean := false;
  v_assigned_count integer := 0;
begin
  if not (select private.is_manager()) then
    raise exception 'Solo owner y admin pueden gestionar turnos' using errcode = '42501';
  end if;

  if p_id is null then
    raise exception 'Falta el turno a eliminar' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('shift-templates-write', 0));

  select * into v_old
  from public.shift_templates
  where id = p_id
  for update;

  if not found then
    raise exception 'No se encontró el turno solicitado' using errcode = 'P0002';
  end if;

  if (
    select count(*)
    from public.shift_templates
    where role = v_old.role
  ) <= 1 then
    raise exception 'Debe existir al menos un turno para %. Crea otro antes de eliminar este.',
      case when v_old.role = 'dropper' then 'Droppers' else 'Chatters' end
      using errcode = '22023';
  end if;

  select exists (
    select 1
    from public.shift_templates as st
    where st.id <> p_id
      and st.start_time = v_old.start_time
      and st.end_time = v_old.end_time
  ) into v_other_shares_old;

  select count(distinct s.user_id)::int into v_assigned_count
  from public.schedules as s
  join public.profiles as p on p.id = s.user_id
  where s.start_time = v_old.start_time
    and s.end_time = v_old.end_time
    and (
      p.role = v_old.role
      or (not v_other_shares_old and p.role in ('owner', 'admin'))
    );

  if v_assigned_count > 0 then
    raise exception 'No puedes eliminar este turno porque está asignado a % empleado(s). Reasígnalos primero.',
      v_assigned_count
      using errcode = '23505';
  end if;

  delete from public.shift_templates where id = p_id;
end;
$$;

revoke all on function public.update_shift_template(uuid, text, text, time, time, boolean) from public, anon;
grant execute on function public.update_shift_template(uuid, text, text, time, time, boolean) to authenticated, service_role;

revoke all on function public.delete_shift_template(uuid) from public, anon;
grant execute on function public.delete_shift_template(uuid) to authenticated, service_role;
