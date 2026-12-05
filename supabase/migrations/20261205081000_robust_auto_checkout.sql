-- Robust auto-checkout for chatters and droppers.
--
-- Problems fixed:
--   1. The auto-checkout recalculated the shift window every minute against the
--      CURRENT schedule. If the schedule changed while the shift was open (or the
--      clock-in did not match any slot, e.g. checking in 5h early or on a day whose
--      slot was moved), no window was found and the shift ran forever (30h+).
--   2. Mixed schedules (morning one day, night another day) are resolved per
--      calendar occurrence of each slot, so the correct slot is picked.
--
-- New rules (evaluated once, at clock-in, and frozen in shifts.scheduled_end):
--   a) Slot that contains the clock-in (allowing up to 90 min early) -> its end.
--   b) Otherwise the next slot that starts within 12h -> its end.
--   c) Otherwise clock-in + 8h.
--   Always capped at clock-in + 14h (no shift can run longer than that).

alter table public.shifts
  add column if not exists scheduled_end timestamptz;

comment on column public.shifts.scheduled_end is
  'Auto-checkout time frozen at clock-in (schedule changes later do not move it).';

create or replace function private.shift_auto_end(
  p_user uuid,
  p_clock_in timestamptz,
  p_tz text default 'America/Caracas'
)
returns timestamptz
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_tz text := 'America/Caracas';
  v_date date;
  v_end timestamptz;
begin
  if p_user is null or p_clock_in is null then
    return null;
  end if;
  if p_tz is not null and exists (select 1 from pg_timezone_names where name = p_tz) then
    v_tz := p_tz;
  end if;

  v_date := (p_clock_in at time zone v_tz)::date;

  -- Concrete occurrences of the weekly slots for yesterday, today and tomorrow.
  with occ as (
    select
      ((v_date + d.n) + s.start_time) at time zone v_tz as start_ts,
      ((v_date + d.n + case when s.end_time <= s.start_time then 1 else 0 end) + s.end_time)
        at time zone v_tz as end_ts
    from public.schedules as s
    cross join generate_series(-1, 1) as d(n)
    where s.user_id = p_user
      and s.start_time <> s.end_time
      and s.day_of_week = ((extract(dow from (v_date + d.n))::int + 6) % 7)
  )
  select occ.end_ts into v_end
  from occ
  where p_clock_in >= occ.start_ts - interval '90 minutes'
    and p_clock_in < occ.end_ts
  order by (p_clock_in < occ.start_ts), occ.start_ts
  limit 1;

  if v_end is null then
    with occ as (
      select
        ((v_date + d.n) + s.start_time) at time zone v_tz as start_ts,
        ((v_date + d.n + case when s.end_time <= s.start_time then 1 else 0 end) + s.end_time)
          at time zone v_tz as end_ts
      from public.schedules as s
      cross join generate_series(-1, 1) as d(n)
      where s.user_id = p_user
        and s.start_time <> s.end_time
        and s.day_of_week = ((extract(dow from (v_date + d.n))::int + 6) % 7)
    )
    select occ.end_ts into v_end
    from occ
    where occ.start_ts > p_clock_in
      and occ.start_ts <= p_clock_in + interval '12 hours'
    order by occ.start_ts
    limit 1;
  end if;

  v_end := coalesce(v_end, p_clock_in + interval '8 hours');
  v_end := least(v_end, p_clock_in + interval '14 hours');
  return greatest(v_end, p_clock_in);
end;
$$;

create or replace function private.trg_set_shift_scheduled_end()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status = 'active' and new.scheduled_end is null then
    if exists (
      select 1 from public.profiles
      where id = new.user_id and role in ('chatter', 'dropper')
    ) then
      new.scheduled_end := private.shift_auto_end(new.user_id, new.clock_in);
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists set_shift_scheduled_end on public.shifts;
create trigger set_shift_scheduled_end
  before insert on public.shifts
  for each row
  execute function private.trg_set_shift_scheduled_end();

-- Backfill currently open chatter/dropper shifts.
update public.shifts as s
set scheduled_end = private.shift_auto_end(s.user_id, s.clock_in)
from public.profiles as p
where p.id = s.user_id
  and p.role in ('chatter', 'dropper')
  and s.status = 'active'
  and s.scheduled_end is null;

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
      greatest(
        s.clock_in,
        least(
          coalesce(s.scheduled_end, private.shift_auto_end(s.user_id, s.clock_in, v_tz)),
          s.clock_in + interval '14 hours'
        )
      ) as effective_clock_out
    from public.shifts as s
    join public.profiles as p on p.id = s.user_id
    where s.status = 'active'
      and p.role in ('chatter', 'dropper')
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
    and target.status = 'active'
    and now() >= expired.effective_clock_out;

  get diagnostics v_updated = row_count;
  return v_updated;
end;
$$;
