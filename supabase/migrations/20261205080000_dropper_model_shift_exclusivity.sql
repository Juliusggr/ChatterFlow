-- Extend model/shift exclusivity to droppers.
-- Two active employees of the SAME role (chatter vs chatter, dropper vs dropper)
-- cannot share a model in overlapping weekly shifts. Chatters and droppers can
-- still share a model with each other.

create or replace function private.assert_no_chatter_model_shift_conflict(p_user_id uuid)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_role text;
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

  select role into v_role
  from public.profiles
  where id = p_user_id
    and role in ('chatter', 'dropper')
    and is_active = true;

  if v_role is null then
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
   and p2.role = v_role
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

drop trigger if exists check_chatter_model_shift_on_profiles on public.profiles;
create constraint trigger check_chatter_model_shift_on_profiles
  after update of role, is_active on public.profiles
  deferrable initially deferred
  for each row
  when (new.role in ('chatter', 'dropper') and new.is_active = true)
  execute function private.trg_check_chatter_model_shift_conflict_profile();
