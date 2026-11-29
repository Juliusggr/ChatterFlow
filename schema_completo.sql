


SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;


CREATE SCHEMA IF NOT EXISTS "private";


ALTER SCHEMA "private" OWNER TO "postgres";


CREATE SCHEMA IF NOT EXISTS "public";


ALTER SCHEMA "public" OWNER TO "pg_database_owner";


COMMENT ON SCHEMA "public" IS 'standard public schema';



CREATE OR REPLACE FUNCTION "private"."can_access_model"("target_model" "uuid") RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
  select (select private.is_manager())
    or exists (
      select 1
      from public.model_assignments assignment
      join public.profiles profile on profile.id = assignment.user_id
      where assignment.model_id = target_model
        and assignment.user_id = (select auth.uid())
        and profile.is_active
        and profile.role in ('chatter', 'dropper')
    );
$$;


ALTER FUNCTION "private"."can_access_model"("target_model" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "private"."chatter_sale_allowed"("p_user" "uuid", "p_at" timestamp with time zone, "p_tz" "text" DEFAULT 'America/Caracas'::"text") RETURNS boolean
    LANGUAGE "plpgsql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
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
      and p_at < win.window_end
  );
end;
$$;


ALTER FUNCTION "private"."chatter_sale_allowed"("p_user" "uuid", "p_at" timestamp with time zone, "p_tz" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "private"."clock_in_schedule_window"("p_user" "uuid", "p_clock_in" timestamp with time zone, "p_tz" "text" DEFAULT 'America/Caracas'::"text") RETURNS TABLE("window_start" timestamp with time zone, "window_end" timestamp with time zone)
    LANGUAGE "plpgsql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
declare
  v_tz text := 'America/Caracas';
  v_local timestamp without time zone;
  v_date date;
  v_dow int;
  v_prev_dow int;
  v_minutes int;
  v_start_min int;
  v_end_min int;
  v_slot_day int;
  v_slot_start time;
  v_slot_end time;
begin
  if p_clock_in is null then
    return;
  end if;
  if p_tz is not null and exists (select 1 from pg_timezone_names where name = p_tz) then
    v_tz := p_tz;
  end if;

  v_local := p_clock_in at time zone v_tz;
  v_date := v_local::date;
  v_dow := (extract(dow from v_local)::int + 6) % 7;
  v_prev_dow := (v_dow + 6) % 7;
  v_minutes := floor(extract(hour from v_local))::int * 60
    + floor(extract(minute from v_local))::int;

  select sched.day_of_week, sched.start_time, sched.end_time
    into v_slot_day, v_slot_start, v_slot_end
  from public.schedules as sched
  where sched.user_id = p_user
    and sched.start_time <> sched.end_time
    and (
      (
        sched.start_time < sched.end_time
        and sched.day_of_week = v_dow
        and v_minutes >= (
          extract(hour from sched.start_time)::int * 60
          + extract(minute from sched.start_time)::int
        )
        and v_minutes < (
          extract(hour from sched.end_time)::int * 60
          + extract(minute from sched.end_time)::int
        )
      )
      or (
        sched.start_time > sched.end_time
        and sched.day_of_week = v_dow
        and v_minutes >= (
          extract(hour from sched.start_time)::int * 60
          + extract(minute from sched.start_time)::int
        )
      )
      or (
        sched.start_time > sched.end_time
        and sched.day_of_week = v_prev_dow
        and v_minutes < (
          extract(hour from sched.end_time)::int * 60
          + extract(minute from sched.end_time)::int
        )
      )
    )
  order by sched.start_time
  limit 1;

  if v_slot_start is null then
    -- Early check-in, up to 90 minutes before the slot starts.
    select sched.day_of_week, sched.start_time, sched.end_time
      into v_slot_day, v_slot_start, v_slot_end
    from public.schedules as sched
    where sched.user_id = p_user
      and sched.day_of_week = v_dow
      and sched.start_time <> sched.end_time
      and (
        extract(hour from sched.start_time)::int * 60
        + extract(minute from sched.start_time)::int
      ) >= v_minutes
      and (
        extract(hour from sched.start_time)::int * 60
        + extract(minute from sched.start_time)::int
        - v_minutes
      ) <= 90
    order by sched.start_time
    limit 1;
  end if;

  if v_slot_start is null then
    return;
  end if;

  v_start_min := extract(hour from v_slot_start)::int * 60 + extract(minute from v_slot_start)::int;
  v_end_min := extract(hour from v_slot_end)::int * 60 + extract(minute from v_slot_end)::int;

  if v_start_min < v_end_min then
    window_start := (v_date + v_slot_start) at time zone v_tz;
    window_end := (v_date + v_slot_end) at time zone v_tz;
  elsif v_slot_day = v_dow then
    window_start := (v_date + v_slot_start) at time zone v_tz;
    window_end := ((v_date + 1) + v_slot_end) at time zone v_tz;
  else
    window_start := ((v_date - 1) + v_slot_start) at time zone v_tz;
    window_end := (v_date + v_slot_end) at time zone v_tz;
  end if;
  return next;
end;
$$;


ALTER FUNCTION "private"."clock_in_schedule_window"("p_user" "uuid", "p_clock_in" timestamp with time zone, "p_tz" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "private"."event_in_chatter_shift"("p_user" "uuid", "p_at" timestamp with time zone) RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
  select exists (
    select 1
    from public.shifts as shift
    where shift.user_id = p_user
      and p_at >= shift.clock_in - interval '60 seconds'
      and p_at <= coalesce(shift.clock_out, now()) + interval '60 seconds'
  );
$$;


ALTER FUNCTION "private"."event_in_chatter_shift"("p_user" "uuid", "p_at" timestamp with time zone) OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "private"."event_in_clock_shift"("p_user" "uuid", "p_at" timestamp with time zone) RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
  select exists (
    select 1
    from public.shifts as shift
    where shift.user_id = p_user
      and p_at >= shift.clock_in - interval '60 seconds'
      and p_at <= coalesce(shift.clock_out, now()) + interval '60 seconds'
  );
$$;


ALTER FUNCTION "private"."event_in_clock_shift"("p_user" "uuid", "p_at" timestamp with time zone) OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "private"."event_in_scheduled_slot"("p_user" "uuid", "p_at" timestamp with time zone, "p_tz" "text" DEFAULT 'America/Caracas'::"text") RETURNS boolean
    LANGUAGE "plpgsql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
declare
  v_tz text := 'America/Caracas';
  v_local timestamp without time zone;
  v_dow int;
  v_prev_dow int;
  v_minutes int;
  v_start_min int;
  v_end_min int;
begin
  if p_tz is not null and exists (select 1 from pg_timezone_names where name = p_tz) then
    v_tz := p_tz;
  end if;
  v_local := (p_at at time zone v_tz);
  v_dow := (extract(dow from v_local)::int + 6) % 7;
  v_prev_dow := (v_dow + 6) % 7;
  v_minutes := floor(extract(hour from v_local))::int * 60
    + floor(extract(minute from v_local))::int;

  return exists (
    select 1
    from public.schedules as sched
    where sched.user_id = p_user
      and (
        (
          sched.start_time < sched.end_time
          and sched.day_of_week = v_dow
          and v_minutes >= (
            extract(hour from sched.start_time)::int * 60
            + extract(minute from sched.start_time)::int
          )
          and v_minutes < (
            extract(hour from sched.end_time)::int * 60
            + extract(minute from sched.end_time)::int
          )
        )
        or (
          sched.start_time > sched.end_time
          and sched.day_of_week = v_dow
          and v_minutes >= (
            extract(hour from sched.start_time)::int * 60
            + extract(minute from sched.start_time)::int
          )
        )
        or (
          sched.start_time > sched.end_time
          and sched.day_of_week = v_prev_dow
          and v_minutes < (
            extract(hour from sched.end_time)::int * 60
            + extract(minute from sched.end_time)::int
          )
        )
      )
  );
end;
$$;


ALTER FUNCTION "private"."event_in_scheduled_slot"("p_user" "uuid", "p_at" timestamp with time zone, "p_tz" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "private"."guard_last_owner"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
begin
  if old.role = 'owner'
    and (new.role <> 'owner' or new.is_active = false)
    and not exists (
      select 1
      from public.profiles
      where role = 'owner'
        and is_active
        and id <> old.id
    )
  then
    raise exception 'Debe quedar al menos un owner activo';
  end if;
  return new;
end;
$$;


ALTER FUNCTION "private"."guard_last_owner"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "private"."guard_last_owner_delete"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
begin
  if old.role = 'owner' and old.is_active then
    if not exists (
      select 1
      from public.profiles
      where id <> old.id
        and role = 'owner'
        and is_active
    ) then
      raise exception 'Debe quedar al menos un owner activo' using errcode = '23514';
    end if;
  end if;
  return old;
end;
$$;


ALTER FUNCTION "private"."guard_last_owner_delete"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "private"."handle_new_user"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
declare
  v_username text := lower(coalesce(new.raw_app_meta_data ->> 'username', split_part(new.email, '@', 1)));
  v_role text := coalesce(new.raw_app_meta_data ->> 'role', 'chatter');
begin
  if v_role not in ('owner', 'admin', 'chatter', 'dropper') then
    v_role := 'chatter';
  end if;
  insert into public.profiles (id, username, full_name, role)
  values (
    new.id,
    v_username,
    coalesce(new.raw_app_meta_data ->> 'full_name', v_username),
    v_role
  )
  on conflict (id) do nothing;
  return new;
end;
$$;


ALTER FUNCTION "private"."handle_new_user"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "private"."has_active_shift"("target_user" "uuid") RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
  select exists (
    select 1
    from public.shifts
    where user_id = target_user
      and status = 'active'
  );
$$;


ALTER FUNCTION "private"."has_active_shift"("target_user" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "private"."is_active_member"() RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
  select exists (
    select 1
    from public.profiles
    where id = (select auth.uid())
      and is_active
  );
$$;


ALTER FUNCTION "private"."is_active_member"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "private"."is_manager"() RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
  select exists (
    select 1
    from public.profiles
    where id = (select auth.uid())
      and is_active
      and role in ('owner', 'admin')
  );
$$;


ALTER FUNCTION "private"."is_manager"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "private"."is_owner"() RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
  select exists (
    select 1
    from public.profiles
    where id = (select auth.uid())
      and is_active
      and role = 'owner'
  );
$$;


ALTER FUNCTION "private"."is_owner"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "private"."my_assigned_model_ids"() RETURNS "uuid"[]
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
  select coalesce(array_agg(assignment.model_id), '{}'::uuid[])
  from public.model_assignments assignment
  join public.profiles profile on profile.id = assignment.user_id
  where assignment.user_id = (select auth.uid())
    and profile.is_active
    and profile.role in ('chatter', 'dropper');
$$;


ALTER FUNCTION "private"."my_assigned_model_ids"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."adopt_model_partition"("p_placeholder_id" "uuid", "p_of_user_id" "text", "p_username" "text", "p_display_name" "text", "p_avatar_url" "text") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
declare
  v_existing public.models;
  v_placeholder public.models;
  v_old_partition text;
  v_updated public.models;
begin
  if not (select private.is_manager()) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_of_user_id is null or btrim(p_of_user_id) = '' then
    return null;
  end if;
  select * into v_existing
  from public.models
  where of_user_id = btrim(p_of_user_id)
    and id <> p_placeholder_id
  limit 1;
  if not found then
    return null;
  end if;
  select * into v_placeholder
  from public.models
  where id = p_placeholder_id
    and (of_user_id is null or of_user_id = '');
  if not found then
    return null;
  end if;
  v_old_partition := v_existing.partition_id;
  delete from public.models where id = p_placeholder_id;
  update public.models
  set
    partition_id = v_placeholder.partition_id,
    external_key = 'partition:' || v_placeholder.partition_id,
    handle = case when coalesce(btrim(p_username), '') <> '' then btrim(p_username) else handle end,
    name = case when coalesce(btrim(p_display_name), '') <> '' then btrim(p_display_name) else name end,
    avatar_url = coalesce(nullif(btrim(p_avatar_url), ''), avatar_url),
    last_synced_at = now()
  where id = v_existing.id
  returning * into v_updated;
  return jsonb_build_object(
    'model', to_jsonb(v_updated),
    'old_partition', v_old_partition
  );
end;
$$;


ALTER FUNCTION "public"."adopt_model_partition"("p_placeholder_id" "uuid", "p_of_user_id" "text", "p_username" "text", "p_display_name" "text", "p_avatar_url" "text") OWNER TO "postgres";

SET default_tablespace = '';

SET default_table_access_method = "heap";


CREATE TABLE IF NOT EXISTS "public"."shifts" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "clock_in" timestamp with time zone DEFAULT "now"() NOT NULL,
    "clock_out" timestamp with time zone,
    "status" "text" DEFAULT 'active'::"text" NOT NULL,
    "total_minutes" integer,
    CONSTRAINT "shifts_completed_check" CHECK (((("status" = 'active'::"text") AND ("clock_out" IS NULL) AND ("total_minutes" IS NULL)) OR (("status" = 'completed'::"text") AND ("clock_out" IS NOT NULL) AND ("total_minutes" IS NOT NULL) AND ("clock_out" >= "clock_in")))),
    CONSTRAINT "shifts_status_check" CHECK (("status" = ANY (ARRAY['active'::"text", 'completed'::"text"])))
);

ALTER TABLE ONLY "public"."shifts" FORCE ROW LEVEL SECURITY;


ALTER TABLE "public"."shifts" OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."clock_in"() RETURNS "public"."shifts"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
declare
  created public.shifts;
begin
  if not (select private.is_active_member()) then
    raise exception 'Cuenta inactiva' using errcode = '42501';
  end if;
  if (select private.has_active_shift((select auth.uid()))) then
    raise exception 'Ya tienes un turno activo' using errcode = '23505';
  end if;
  insert into public.shifts (user_id, clock_in, status)
  values ((select auth.uid()), now(), 'active')
  returning * into created;
  return created;
end;
$$;


ALTER FUNCTION "public"."clock_in"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."clock_out"() RETURNS "public"."shifts"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
declare
  closed public.shifts;
begin
  update public.shifts
  set
    clock_out = now(),
    status = 'completed',
    total_minutes = greatest(0, floor(extract(epoch from (now() - clock_in)) / 60)::integer)
  where user_id = (select auth.uid())
    and status = 'active'
  returning * into closed;
  if not found then
    raise exception 'No tienes un turno activo' using errcode = 'P0002';
  end if;
  return closed;
end;
$$;


ALTER FUNCTION "public"."clock_out"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."creator_report_agg"("p_from" timestamp with time zone, "p_to" timestamp with time zone, "p_prev_from" timestamp with time zone, "p_prev_to" timestamp with time zone, "p_bucket" "text", "p_tz" "text") RETURNS "jsonb"
    LANGUAGE "plpgsql" STABLE
    SET "search_path" TO ''
    AS $$
declare
  v_tz text := 'UTC';
  v_min_from timestamptz;
  v_max_to timestamptz;
  v_result jsonb;
begin
  if p_tz is not null and exists (select 1 from pg_timezone_names where name = p_tz) then
    v_tz := p_tz;
  end if;

  if p_from is not null and p_prev_from is not null then
    v_min_from := least(p_from, p_prev_from);
  else
    v_min_from := p_from;
  end if;
  v_max_to := coalesce(greatest(p_to, p_prev_to), p_to);

  with scoped as (
    select
      e.model_id,
      e.type,
      e.gross_amount,
      e.net_amount,
      e.created_at,
      (p_from is null or e.created_at >= p_from) and e.created_at < p_to as in_cur,
      (p_prev_from is not null and p_prev_to is not null and e.created_at >= p_prev_from and e.created_at < p_prev_to) as in_prev
    from public.model_earnings as e
    where (v_min_from is null or e.created_at >= v_min_from)
      and e.created_at < v_max_to
  ),
  cur_totals as (
    select
      coalesce(sum(gross_amount), 0) as total_gross,
      coalesce(sum(net_amount), 0) as total_net,
      coalesce(sum(gross_amount) filter (where type = 'sub'), 0) as sub_gross,
      coalesce(sum(net_amount) filter (where type = 'sub'), 0) as sub_net,
      coalesce(sum(gross_amount) filter (where type = 'message'), 0) as msg_gross,
      coalesce(sum(net_amount) filter (where type = 'message'), 0) as msg_net,
      coalesce(sum(gross_amount) filter (where type = 'tip'), 0) as tip_gross,
      coalesce(sum(net_amount) filter (where type = 'tip'), 0) as tip_net
    from scoped
    where in_cur
  ),
  prev_totals as (
    select
      coalesce(sum(gross_amount), 0) as total_gross,
      coalesce(sum(net_amount), 0) as total_net,
      coalesce(sum(gross_amount) filter (where type = 'sub'), 0) as sub_gross,
      coalesce(sum(net_amount) filter (where type = 'sub'), 0) as sub_net,
      coalesce(sum(gross_amount) filter (where type = 'message'), 0) as msg_gross,
      coalesce(sum(net_amount) filter (where type = 'message'), 0) as msg_net,
      coalesce(sum(gross_amount) filter (where type = 'tip'), 0) as tip_gross,
      coalesce(sum(net_amount) filter (where type = 'tip'), 0) as tip_net
    from scoped
    where in_prev
  ),
  buckets as (
    select
      case
        when p_bucket = 'day' then to_char(created_at at time zone v_tz, 'YYYY-MM-DD')
        else to_char(created_at at time zone v_tz, 'YYYY-MM')
      end as bucket_key,
      coalesce(sum(gross_amount), 0) as gross,
      coalesce(sum(net_amount), 0) as net
    from scoped
    where in_cur
    group by 1
  ),
  per_model as (
    select
      model_id,
      coalesce(sum(gross_amount) filter (where type = 'message'), 0) as msg_gross,
      coalesce(sum(net_amount) filter (where type = 'message'), 0) as msg_net,
      coalesce(sum(gross_amount), 0) as total_gross,
      coalesce(sum(net_amount), 0) as total_net
    from scoped
    where in_cur
    group by model_id
  )
  select jsonb_build_object(
    'cur', (select to_jsonb(cur_totals) from cur_totals),
    'prev', case when p_prev_from is not null then (select to_jsonb(prev_totals) from prev_totals) else null end,
    'buckets', coalesce((select jsonb_agg(to_jsonb(buckets)) from buckets), '[]'::jsonb),
    'models', coalesce((select jsonb_agg(to_jsonb(per_model)) from per_model), '[]'::jsonb)
  )
  into v_result;

  return v_result;
end;
$$;


ALTER FUNCTION "public"."creator_report_agg"("p_from" timestamp with time zone, "p_to" timestamp with time zone, "p_prev_from" timestamp with time zone, "p_prev_to" timestamp with time zone, "p_bucket" "text", "p_tz" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."delete_employee_account"("p_user_id" "uuid") RETURNS "void"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
begin
  if not (select private.is_manager()) then
    raise exception 'Solo owner y admin pueden eliminar empleados' using errcode = '42501';
  end if;
  if p_user_id is null then
    raise exception 'Falta el empleado' using errcode = '22023';
  end if;
  if p_user_id = (select auth.uid()) then
    raise exception 'No puedes eliminar tu propia cuenta activa' using errcode = '23514';
  end if;
  if exists (
    select 1 from public.profiles where id = p_user_id and role = 'owner'
  ) and not (select private.is_owner()) then
    raise exception 'Solo un owner puede eliminar a otro owner' using errcode = '42501';
  end if;

  -- Deleting from public.profiles runs profiles_guard_last_owner_delete first
  -- and sets public.sales.employee_id = NULL so historical revenue is preserved.
  delete from public.profiles
  where id = p_user_id;

  delete from auth.users
  where id = p_user_id;
end;
$$;


ALTER FUNCTION "public"."delete_employee_account"("p_user_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."fan_spend_breakdown"("p_model_id" "uuid", "p_of_fan_id" "text") RETURNS TABLE("ppv_spent" numeric, "tip_spent" numeric, "sub_spent" numeric, "other_spent" numeric, "total_spend_gross" numeric, "total_earned_net" numeric, "last_spend_at" timestamp with time zone, "highest_spend" numeric)
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  with fan_tx as (
    select
      coalesce(sum(gross_amount) filter (where type = 'message'), 0) as ppv_gross,
      coalesce(sum(gross_amount) filter (where type = 'tip'), 0) as tip_gross,
      coalesce(sum(gross_amount) filter (where type = 'sub'), 0) as sub_gross,
      coalesce(sum(gross_amount) filter (where type in ('post', 'stream', 'referral')), 0) as other_gross,
      coalesce(sum(gross_amount), 0) as tx_total_gross,
      coalesce(sum(net_amount), 0) as tx_total_net,
      max(created_at) as last_tx_at,
      max(gross_amount) as highest_tx_gross
    from public.model_transactions
    where model_id = p_model_id
      and of_fan_id = p_of_fan_id
      and of_transaction_id not like 'chart:%'
  ),
  ppv_gap as (
    select coalesce(sum(price), 0) as amount
    from public.ppv_timeline
    where model_id = p_model_id
      and of_fan_id = p_of_fan_id
      and purchased
      and (select ppv_gross from fan_tx) = 0
  ),
  tip_gap as (
    select coalesce(sum(amount), 0) as amount
    from public.chat_tips
    where model_id = p_model_id
      and of_fan_id = p_of_fan_id
      and (select tip_gross from fan_tx) = 0
  ),
  ppv_seen as (
    select max(created_at) as last_at, max(price) as highest
    from public.ppv_timeline
    where model_id = p_model_id
      and of_fan_id = p_of_fan_id
      and purchased
  ),
  tip_seen as (
    select max(created_at) as last_at, max(amount) as highest
    from public.chat_tips
    where model_id = p_model_id
      and of_fan_id = p_of_fan_id
  )
  select
    case
      when fan_tx.ppv_gross > 0 then fan_tx.ppv_gross
      else greatest(coalesce(f.ppv_total, 0), ppv_gap.amount)
    end as ppv_spent,
    case
      when fan_tx.tip_gross > 0 then fan_tx.tip_gross
      else greatest(coalesce(f.tip_total, 0), tip_gap.amount)
    end as tip_spent,
    coalesce(fan_tx.sub_gross, 0) as sub_spent,
    coalesce(fan_tx.other_gross, 0) as other_spent,
    case
      when f.official_spend then greatest(
        f.total_spend,
        coalesce(fan_tx.tx_total_gross, 0),
        case when fan_tx.ppv_gross = 0 then ppv_gap.amount else 0 end
          + case when fan_tx.tip_gross = 0 then tip_gap.amount else 0 end
      )
      else coalesce(
        nullif(
          coalesce(fan_tx.tx_total_gross, 0)
            + case when fan_tx.ppv_gross = 0 then ppv_gap.amount else 0 end
            + case when fan_tx.tip_gross = 0 then tip_gap.amount else 0 end,
          0
        ),
        f.total_spend
      )
    end as total_spend_gross,
    coalesce(fan_tx.tx_total_net, 0) as total_earned_net,
    (
      select max(stamp)
      from (
        values
          (f.last_spend_at),
          (fan_tx.last_tx_at),
          (ppv_seen.last_at),
          (tip_seen.last_at)
      ) as stamps(stamp)
    ) as last_spend_at,
    greatest(
      coalesce(f.highest_spend, 0),
      coalesce(fan_tx.highest_tx_gross, 0),
      coalesce(ppv_seen.highest, 0),
      coalesce(tip_seen.highest, 0)
    ) as highest_spend
  from public.fans f
  cross join fan_tx
  cross join ppv_gap
  cross join tip_gap
  cross join ppv_seen
  cross join tip_seen
  where f.model_id = p_model_id
    and f.of_fan_id = p_of_fan_id;
$$;


ALTER FUNCTION "public"."fan_spend_breakdown"("p_model_id" "uuid", "p_of_fan_id" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."get_model_session"("p_model_id" "uuid") RETURNS "jsonb"
    LANGUAGE "plpgsql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
begin
  if p_model_id is null or not private.can_access_model(p_model_id) then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  return coalesce(
    (select session_data from public.models where id = p_model_id),
    '{}'::jsonb
  );
end;
$$;


ALTER FUNCTION "public"."get_model_session"("p_model_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."model_session"("p_model_id" "uuid") RETURNS "jsonb"
    LANGUAGE "plpgsql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
begin
  if not (select private.is_manager()) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return (
    select session_data
    from public.models
    where id = p_model_id
  );
end;
$$;


ALTER FUNCTION "public"."model_session"("p_model_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."owner_delete_shift"("p_shift_id" "text", "p_dropper_user_id" "uuid" DEFAULT NULL::"uuid", "p_shift_start" timestamp with time zone DEFAULT NULL::timestamp with time zone, "p_shift_end" timestamp with time zone DEFAULT NULL::timestamp with time zone) RETURNS "void"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $_$
declare
  v_key text := btrim(coalesce(p_shift_id, ''));
  v_shift_uuid uuid;
  v_user_id uuid := p_dropper_user_id;
  v_user_role text;
  v_start timestamptz := p_shift_start;
  v_end timestamptz := p_shift_end;
begin
  if not (select private.is_owner()) then
    raise exception 'Solo el owner puede eliminar turnos' using errcode = '42501';
  end if;
  if v_key = '' then
    raise exception 'Falta el turno a eliminar' using errcode = '22023';
  end if;

  if v_key ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    v_shift_uuid := v_key::uuid;

    select s.user_id, p.role, coalesce(v_start, s.clock_in), coalesce(v_end, s.clock_out, now())
    into v_user_id, v_user_role, v_start, v_end
    from public.shifts as s
    left join public.profiles as p on p.id = s.user_id
    where s.id = v_shift_uuid;

    if v_user_id is null then
      v_user_id := p_dropper_user_id;
    end if;

    delete from public.dropper_shift_reports
    where shift_id = v_shift_uuid;

    delete from public.shifts
    where id = v_shift_uuid;
  end if;

  if v_user_id is not null and (p_dropper_user_id is not null or v_user_role = 'dropper') then
    insert into public.dismissed_dropper_shifts (
      dropper_user_id,
      shift_key,
      window_start,
      window_end
    )
    values (
      v_user_id,
      v_key,
      v_start,
      coalesce(v_end, now())
    )
    on conflict (dropper_user_id, shift_key) do update set
      window_start = coalesce(excluded.window_start, public.dismissed_dropper_shifts.window_start),
      window_end = coalesce(excluded.window_end, public.dismissed_dropper_shifts.window_end);
  end if;
end;
$_$;


ALTER FUNCTION "public"."owner_delete_shift"("p_shift_id" "text", "p_dropper_user_id" "uuid", "p_shift_start" timestamp with time zone, "p_shift_end" timestamp with time zone) OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."record_fan_arrival"("p_model_id" "uuid", "p_of_fan_id" "text", "p_arrived_at" timestamp with time zone) RETURNS boolean
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
declare
  v_fan_id text := btrim(coalesce(p_of_fan_id, ''));
  v_arrived timestamptz := coalesce(p_arrived_at, now());
  v_rows integer := 0;
begin
  if not (select private.can_access_model(p_model_id)) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if v_fan_id = '' then
    return false;
  end if;
  if (v_arrived at time zone 'America/Caracas')::date <= date '2026-11-25' then
    return false;
  end if;

  insert into public.fan_arrivals (model_id, of_fan_id, arrived_at)
  values (p_model_id, v_fan_id, v_arrived)
  on conflict (model_id, of_fan_id) do nothing;

  get diagnostics v_rows = row_count;
  return v_rows > 0;
end;
$$;


ALTER FUNCTION "public"."record_fan_arrival"("p_model_id" "uuid", "p_of_fan_id" "text", "p_arrived_at" timestamp with time zone) OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."record_fan_arrivals_batch"("p_model_id" "uuid", "p_items" "jsonb") RETURNS integer
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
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
      coalesce(nullif(btrim(item ->> 'arrived_at'), '')::timestamptz, now()) as arrived_at
    from jsonb_array_elements(p_items) as item
    where coalesce(btrim(item ->> 'of_fan_id'), '') <> ''
  )
  insert into public.fan_arrivals (model_id, of_fan_id, arrived_at)
  select p_model_id, parsed.of_fan_id, parsed.arrived_at
  from parsed
  on conflict (model_id, of_fan_id) do nothing;

  get diagnostics v_rows = row_count;
  return v_rows;
end;
$$;


ALTER FUNCTION "public"."record_fan_arrivals_batch"("p_model_id" "uuid", "p_items" "jsonb") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."record_publication"("p_model_id" "uuid", "p_of_post_id" "text", "p_created_at" timestamp with time zone, "p_author_user_id" "uuid" DEFAULT NULL::"uuid") RETURNS boolean
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
declare
  v_post_id text := btrim(coalesce(p_of_post_id, ''));
  v_created timestamptz := coalesce(p_created_at, now());
  v_author uuid := p_author_user_id;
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

  if v_author is null then
    select id into v_author
    from public.profiles
    where id = (select auth.uid())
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


ALTER FUNCTION "public"."record_publication"("p_model_id" "uuid", "p_of_post_id" "text", "p_created_at" timestamp with time zone, "p_author_user_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."record_publications_batch"("p_model_id" "uuid", "p_items" "jsonb", "p_author_user_id" "uuid" DEFAULT NULL::"uuid") RETURNS integer
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
declare
  v_author uuid;
  v_rows integer := 0;
begin
  if not (select private.can_access_model(p_model_id)) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    return 0;
  end if;

  v_author := p_author_user_id;
  if v_author is null then
    select id into v_author
    from public.profiles
    where id = (select auth.uid())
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
  on conflict (model_id, of_post_id) do update
    set author_user_id = coalesce(public.publications.author_user_id, excluded.author_user_id)
    where public.publications.author_user_id is null and excluded.author_user_id is not null;

  get diagnostics v_rows = row_count;
  return v_rows;
end;
$$;


ALTER FUNCTION "public"."record_publications_batch"("p_model_id" "uuid", "p_items" "jsonb", "p_author_user_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."record_sale"("p_external_key" "text", "p_fan_platform_id" "text", "p_amount_gross" numeric, "p_amount_net" numeric, "p_category" "text", "p_recorded_at" timestamp with time zone, "p_source_id" "text") RETURNS "uuid"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
declare
  v_model uuid;
  v_user uuid := (select auth.uid());
  v_role text;
  v_event_at timestamptz := coalesce(p_recorded_at, now());
  v_id uuid;
begin
  if v_user is null or not (select private.is_active_member()) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select profile.role into v_role
  from public.profiles as profile
  where profile.id = v_user;
  if v_role = 'dropper' then
    raise exception 'Los droppers no registran ventas' using errcode = '42501';
  end if;
  if not (select private.event_in_chatter_shift(v_user, v_event_at)) then
    raise exception 'La venta está fuera del horario del turno' using errcode = '42501';
  end if;
  select id into v_model
  from public.models
  where external_key = p_external_key;
  if v_model is null or not (select private.can_access_model(v_model)) then
    raise exception 'Modelo no asignado' using errcode = '42501';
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
    coalesce(p_fan_platform_id, ''),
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


ALTER FUNCTION "public"."record_sale"("p_external_key" "text", "p_fan_platform_id" "text", "p_amount_gross" numeric, "p_amount_net" numeric, "p_category" "text", "p_recorded_at" timestamp with time zone, "p_source_id" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."record_sale"("p_external_key" "text", "p_fan_platform_id" "text", "p_amount_gross" numeric, "p_amount_net" numeric, "p_category" "text", "p_recorded_at" timestamp with time zone, "p_source_id" "text", "p_timezone" "text" DEFAULT 'America/Caracas'::"text") RETURNS "uuid"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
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


ALTER FUNCTION "public"."record_sale"("p_external_key" "text", "p_fan_platform_id" "text", "p_amount_gross" numeric, "p_amount_net" numeric, "p_category" "text", "p_recorded_at" timestamp with time zone, "p_source_id" "text", "p_timezone" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."refresh_fan_spend_peaks"("p_model_id" "uuid") RETURNS "void"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
begin
  update public.fans as fan
  set last_spend_at = case
        when peaks.last_spend_at is null then fan.last_spend_at
        when fan.last_spend_at is null or peaks.last_spend_at > fan.last_spend_at then peaks.last_spend_at
        else fan.last_spend_at
      end,
      highest_spend = greatest(fan.highest_spend, coalesce(peaks.highest_spend, 0))
  from (
    select of_fan_id,
           max(spent_at) as last_spend_at,
           max(amount) as highest_spend
    from (
      select of_fan_id, created_at as spent_at, gross_amount as amount
      from public.model_transactions
      where model_id = p_model_id
        and of_fan_id is not null
        and btrim(of_fan_id) <> ''
        and of_transaction_id not like 'chart:%'
      union all
      select of_fan_id, created_at, price
      from public.ppv_timeline
      where model_id = p_model_id
        and purchased
        and of_fan_id is not null
        and btrim(of_fan_id) <> ''
      union all
      select of_fan_id, created_at, amount
      from public.chat_tips
      where model_id = p_model_id
        and of_fan_id is not null
        and btrim(of_fan_id) <> ''
    ) spend
    group by of_fan_id
  ) peaks
  where fan.model_id = p_model_id
    and fan.of_fan_id = peaks.of_fan_id;
end;
$$;


ALTER FUNCTION "public"."refresh_fan_spend_peaks"("p_model_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."rls_auto_enable"() RETURNS "event_trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'pg_catalog'
    AS $$
DECLARE
  cmd record;
  tbl name;
BEGIN
  FOR cmd IN
    SELECT *
    FROM pg_event_trigger_ddl_commands()
    WHERE command_tag IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      AND object_type IN ('table','partitioned table')
  LOOP
     IF cmd.schema_name IS NOT NULL AND cmd.schema_name IN ('public') AND cmd.schema_name NOT IN ('pg_catalog','information_schema') AND cmd.schema_name NOT LIKE 'pg_toast%' AND cmd.schema_name NOT LIKE 'pg_temp%' THEN
      BEGIN
        SELECT c.relname INTO tbl FROM pg_catalog.pg_class c WHERE c.oid = cmd.objid;
        EXECUTE format('alter table if exists %I.%I enable row level security', cmd.schema_name, tbl);
        RAISE LOG 'rls_auto_enable: enabled RLS on %', cmd.object_identity;
      EXCEPTION
        WHEN OTHERS THEN
          RAISE LOG 'rls_auto_enable: failed to enable RLS on %', cmd.object_identity;
      END;
     ELSE
        RAISE LOG 'rls_auto_enable: skip % (either system schema or not in enforced list: %.)', cmd.object_identity, cmd.schema_name;
     END IF;
  END LOOP;
END;
$$;


ALTER FUNCTION "public"."rls_auto_enable"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."save_model_cookies"("p_model_id" "uuid", "p_cookies" "jsonb", "p_fingerprint" "text", "p_local_storage" "jsonb" DEFAULT '{}'::"jsonb", "p_user_agent" "text" DEFAULT ''::"text") RETURNS "void"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
declare
  v_has_auth_id boolean;
  v_has_sess boolean;
begin
  if p_model_id is null or p_fingerprint is null or length(p_fingerprint) > 128 then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_cookies is null or jsonb_typeof(p_cookies) <> 'array' or jsonb_array_length(p_cookies) > 80 then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_local_storage is not null and jsonb_typeof(p_local_storage) <> 'object' then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_user_agent is not null and length(p_user_agent) > 512 then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if not private.can_access_model(p_model_id) then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  -- Never allow a logged-out guest session (which has `sess` but no `auth_id`) to overwrite a real session.
  select
    exists (
      select 1
      from jsonb_array_elements(p_cookies) c
      where c ->> 'name' = 'auth_id'
        and coalesce(trim(c ->> 'value'), '') <> ''
        and trim(c ->> 'value') <> '0'
    ),
    exists (
      select 1
      from jsonb_array_elements(p_cookies) c
      where c ->> 'name' = 'sess'
        and coalesce(trim(c ->> 'value'), '') <> ''
    )
  into v_has_auth_id, v_has_sess;

  if not (v_has_auth_id and v_has_sess) then
    return;
  end if;

  update public.models
     set session_data = coalesce(session_data, '{}'::jsonb) || jsonb_build_object(
           'cookies', p_cookies,
           'cookies_fp', p_fingerprint,
           'local_storage', coalesce(p_local_storage, '{}'::jsonb),
           'user_agent', coalesce(p_user_agent, ''),
           'cookies_saved_at', to_jsonb(now())
         )
   where id = p_model_id;
end;
$$;


ALTER FUNCTION "public"."save_model_cookies"("p_model_id" "uuid", "p_cookies" "jsonb", "p_fingerprint" "text", "p_local_storage" "jsonb", "p_user_agent" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."set_employee_active"("p_user_id" "uuid", "p_is_active" boolean) RETURNS "void"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
begin
  if not (select private.is_manager()) then
    raise exception 'Solo owner y admin pueden gestionar empleados' using errcode = '42501';
  end if;
  if p_user_id is null then
    raise exception 'Falta el empleado' using errcode = '22023';
  end if;
  if not coalesce(p_is_active, false) and p_user_id = (select auth.uid()) then
    raise exception 'No puedes desactivar tu propia cuenta' using errcode = '23514';
  end if;
  if exists (
    select 1 from public.profiles where id = p_user_id and role = 'owner'
  ) and not (select private.is_owner()) then
    raise exception 'Solo un owner puede modificar a otro owner' using errcode = '42501';
  end if;

  update public.profiles
  set is_active = coalesce(p_is_active, false)
  where id = p_user_id;

  if not found then
    raise exception 'Empleado no encontrado' using errcode = 'P0002';
  end if;

  update auth.users
  set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb)
    || jsonb_build_object('is_active', coalesce(p_is_active, false))
  where id = p_user_id;

  if not coalesce(p_is_active, false) then
    update public.shifts
    set clock_out = greatest(now(), clock_in),
        status = 'completed',
        total_minutes = greatest(
          0,
          floor(extract(epoch from (greatest(now(), clock_in) - clock_in)) / 60)::integer
        )
    where user_id = p_user_id
      and status = 'active';
  end if;
end;
$$;


ALTER FUNCTION "public"."set_employee_active"("p_user_id" "uuid", "p_is_active" boolean) OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."set_fan_muted"("p_model_id" "uuid", "p_of_fan_id" "text", "p_muted" boolean) RETURNS "void"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
declare
  v_fan_id text := regexp_replace(btrim(coalesce(p_of_fan_id, '')), '^[uU]', '');
begin
  if not (select private.can_access_model(p_model_id)) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if v_fan_id = '' then
    return;
  end if;

  insert into public.fans (model_id, of_fan_id, is_muted, updated_at)
  values (p_model_id, v_fan_id, coalesce(p_muted, false), now())
  on conflict (model_id, of_fan_id) do update set
    is_muted = excluded.is_muted,
    updated_at = now();
end;
$$;


ALTER FUNCTION "public"."set_fan_muted"("p_model_id" "uuid", "p_of_fan_id" "text", "p_muted" boolean) OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."upsert_fans_batch"("p_model_id" "uuid", "p_items" "jsonb") RETURNS integer
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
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


ALTER FUNCTION "public"."upsert_fans_batch"("p_model_id" "uuid", "p_items" "jsonb") OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."account_notify_state" (
    "model_id" "uuid" NOT NULL,
    "last_seen_message_id" "text" DEFAULT ''::"text" NOT NULL,
    "last_message_timestamp" timestamp with time zone,
    "unread_count" integer DEFAULT 0 NOT NULL,
    "inbox_seeded" boolean DEFAULT false NOT NULL,
    "transactions_seeded" boolean DEFAULT false NOT NULL
);

ALTER TABLE ONLY "public"."account_notify_state" FORCE ROW LEVEL SECURITY;


ALTER TABLE "public"."account_notify_state" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."chat_tips" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "model_id" "uuid" NOT NULL,
    "of_fan_id" "text" NOT NULL,
    "of_message_id" "text" NOT NULL,
    "amount" numeric(12,2) NOT NULL,
    "created_at" timestamp with time zone NOT NULL
);

ALTER TABLE ONLY "public"."chat_tips" FORCE ROW LEVEL SECURITY;


ALTER TABLE "public"."chat_tips" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."dismissed_dropper_shifts" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "dropper_user_id" "uuid" NOT NULL,
    "shift_key" "text" NOT NULL,
    "window_start" timestamp with time zone,
    "window_end" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE ONLY "public"."dismissed_dropper_shifts" FORCE ROW LEVEL SECURITY;


ALTER TABLE "public"."dismissed_dropper_shifts" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."dropper_shift_reports" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "shift_id" "uuid" NOT NULL,
    "dropper_user_id" "uuid" NOT NULL,
    "model_id" "uuid" NOT NULL,
    "shift_start" timestamp with time zone NOT NULL,
    "shift_end" timestamp with time zone,
    "schedule_label" "text" DEFAULT ''::"text" NOT NULL,
    "status" "text" DEFAULT 'active'::"text" NOT NULL,
    "publications_count" integer DEFAULT 0 NOT NULL,
    "subscriptions_count" integer DEFAULT 0 NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "dropper_shift_reports_counts_check" CHECK ((("publications_count" >= 0) AND ("subscriptions_count" >= 0))),
    CONSTRAINT "dropper_shift_reports_status_check" CHECK (("status" = ANY (ARRAY['active'::"text", 'completed'::"text"])))
);

ALTER TABLE ONLY "public"."dropper_shift_reports" FORCE ROW LEVEL SECURITY;


ALTER TABLE "public"."dropper_shift_reports" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."fan_arrivals" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "model_id" "uuid" NOT NULL,
    "of_fan_id" "text" NOT NULL,
    "arrived_at" timestamp with time zone NOT NULL
);

ALTER TABLE ONLY "public"."fan_arrivals" FORCE ROW LEVEL SECURITY;


ALTER TABLE "public"."fan_arrivals" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."fan_notes" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "model_id" "uuid" NOT NULL,
    "fan_platform_id" "text" NOT NULL,
    "fan_username" "text" DEFAULT ''::"text" NOT NULL,
    "notes" "text" DEFAULT ''::"text" NOT NULL,
    "updated_by" "uuid",
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE ONLY "public"."fan_notes" REPLICA IDENTITY FULL;

ALTER TABLE ONLY "public"."fan_notes" FORCE ROW LEVEL SECURITY;


ALTER TABLE "public"."fan_notes" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."fans" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "model_id" "uuid" NOT NULL,
    "of_fan_id" "text" NOT NULL,
    "username" "text" DEFAULT ''::"text" NOT NULL,
    "nickname" "text" DEFAULT ''::"text" NOT NULL,
    "total_spend" numeric(12,2) DEFAULT 0 NOT NULL,
    "last_spend_at" timestamp with time zone,
    "highest_spend" numeric(12,2) DEFAULT 0 NOT NULL,
    "ppv_total" numeric(12,2) DEFAULT 0 NOT NULL,
    "tip_total" numeric(12,2) DEFAULT 0 NOT NULL,
    "sub_status" "text",
    "sub_cost" numeric(12,2),
    "sub_duration" "text",
    "auto_renewal" boolean,
    "official_spend" boolean DEFAULT false NOT NULL,
    "lists_json" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "is_muted" boolean DEFAULT false NOT NULL
);

ALTER TABLE ONLY "public"."fans" FORCE ROW LEVEL SECURITY;


ALTER TABLE "public"."fans" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."model_assignments" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "model_id" "uuid" NOT NULL,
    "assigned_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE ONLY "public"."model_assignments" REPLICA IDENTITY FULL;

ALTER TABLE ONLY "public"."model_assignments" FORCE ROW LEVEL SECURITY;


ALTER TABLE "public"."model_assignments" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."model_transactions" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "of_transaction_id" "text" NOT NULL,
    "model_id" "uuid" NOT NULL,
    "of_fan_id" "text",
    "fan_username" "text" DEFAULT ''::"text" NOT NULL,
    "type" "text" NOT NULL,
    "gross_amount" numeric(12,2) DEFAULT 0 NOT NULL,
    "net_amount" numeric(12,2) DEFAULT 0 NOT NULL,
    "created_at" timestamp with time zone NOT NULL,
    CONSTRAINT "model_transactions_type_check" CHECK (("type" = ANY (ARRAY['sub'::"text", 'tip'::"text", 'post'::"text", 'message'::"text", 'referral'::"text", 'stream'::"text"])))
);

ALTER TABLE ONLY "public"."model_transactions" FORCE ROW LEVEL SECURITY;


ALTER TABLE "public"."model_transactions" OWNER TO "postgres";


CREATE OR REPLACE VIEW "public"."model_earnings" WITH ("security_invoker"='true') AS
 SELECT "id",
    "of_transaction_id",
    "model_id",
    "of_fan_id",
    "fan_username",
    "type",
    "gross_amount",
    "net_amount",
    "created_at"
   FROM "public"."model_transactions" "t"
  WHERE (("created_at" <> '1970-01-01 00:00:00+00'::timestamp with time zone) AND (("of_transaction_id" ~~ 'chart:%'::"text") OR (NOT (EXISTS ( SELECT 1
           FROM "public"."model_transactions" "c"
          WHERE (("c"."model_id" = "t"."model_id") AND ("c"."of_transaction_id" ~~ 'chart:%'::"text") AND ("c"."type" = "t"."type") AND ((("c"."created_at" AT TIME ZONE 'UTC'::"text"))::"date" = (("t"."created_at" AT TIME ZONE 'UTC'::"text"))::"date")))))));


ALTER VIEW "public"."model_earnings" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."models" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "name" "text" NOT NULL,
    "handle" "text" DEFAULT ''::"text" NOT NULL,
    "avatar_url" "text",
    "session_data" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "external_key" "text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "of_user_id" "text",
    "partition_id" "text" NOT NULL,
    "current_balance" numeric(12,2) DEFAULT 0 NOT NULL,
    "pending_balance" numeric(12,2) DEFAULT 0 NOT NULL,
    "last_synced_at" timestamp with time zone,
    "fans_count" integer
);

ALTER TABLE ONLY "public"."models" FORCE ROW LEVEL SECURITY;


ALTER TABLE "public"."models" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."notification_history" (
    "id" "text" NOT NULL,
    "model_id" "uuid" NOT NULL,
    "kind" "text" NOT NULL,
    "model_name" "text" DEFAULT ''::"text" NOT NULL,
    "model_username" "text" DEFAULT ''::"text" NOT NULL,
    "model_avatar" "text",
    "of_fan_id" "text" DEFAULT ''::"text" NOT NULL,
    "fan_name" "text" DEFAULT ''::"text" NOT NULL,
    "amount" numeric(12,2),
    "net_amount" numeric(12,2),
    "preview" "text" DEFAULT ''::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE ONLY "public"."notification_history" FORCE ROW LEVEL SECURITY;


ALTER TABLE "public"."notification_history" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."notified_events" (
    "model_id" "uuid" NOT NULL,
    "event_key" "text" NOT NULL,
    "notified_at" timestamp with time zone DEFAULT "now"() NOT NULL
);

ALTER TABLE ONLY "public"."notified_events" FORCE ROW LEVEL SECURITY;


ALTER TABLE "public"."notified_events" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."ppv_timeline" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "model_id" "uuid" NOT NULL,
    "of_fan_id" "text" NOT NULL,
    "of_message_id" "text" NOT NULL,
    "price" numeric(12,2) NOT NULL,
    "purchased" boolean DEFAULT false NOT NULL,
    "created_at" timestamp with time zone NOT NULL
);

ALTER TABLE ONLY "public"."ppv_timeline" FORCE ROW LEVEL SECURITY;


ALTER TABLE "public"."ppv_timeline" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."profiles" (
    "id" "uuid" NOT NULL,
    "username" "text" NOT NULL,
    "full_name" "text" DEFAULT ''::"text" NOT NULL,
    "role" "text" NOT NULL,
    "is_active" boolean DEFAULT true NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "profiles_role_check" CHECK (("role" = ANY (ARRAY['owner'::"text", 'admin'::"text", 'chatter'::"text", 'dropper'::"text"]))),
    CONSTRAINT "profiles_username_format" CHECK (("username" ~ '^[a-z0-9_]{3,32}$'::"text"))
);

ALTER TABLE ONLY "public"."profiles" FORCE ROW LEVEL SECURITY;


ALTER TABLE "public"."profiles" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."publications" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "model_id" "uuid" NOT NULL,
    "of_post_id" "text" NOT NULL,
    "created_at" timestamp with time zone NOT NULL,
    "author_user_id" "uuid"
);

ALTER TABLE ONLY "public"."publications" FORCE ROW LEVEL SECURITY;


ALTER TABLE "public"."publications" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."sales" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "model_id" "uuid" NOT NULL,
    "employee_id" "uuid",
    "fan_platform_id" "text" DEFAULT ''::"text" NOT NULL,
    "amount_gross" numeric(12,2) NOT NULL,
    "amount_net" numeric(12,2) NOT NULL,
    "category" "text" NOT NULL,
    "recorded_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "source_id" "text",
    CONSTRAINT "sales_amounts_check" CHECK ((("amount_gross" >= (0)::numeric) AND ("amount_net" >= (0)::numeric))),
    CONSTRAINT "sales_category_check" CHECK (("category" = ANY (ARRAY['subscription'::"text", 'post'::"text", 'message'::"text", 'tip'::"text", 'referral'::"text", 'stream'::"text", 'ppv'::"text"])))
);

ALTER TABLE ONLY "public"."sales" FORCE ROW LEVEL SECURITY;


ALTER TABLE "public"."sales" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."schedules" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "day_of_week" smallint NOT NULL,
    "start_time" time without time zone NOT NULL,
    "end_time" time without time zone NOT NULL,
    CONSTRAINT "schedules_day_check" CHECK ((("day_of_week" >= 0) AND ("day_of_week" <= 6))),
    CONSTRAINT "schedules_time_check" CHECK (("start_time" <> "end_time"))
);

ALTER TABLE ONLY "public"."schedules" FORCE ROW LEVEL SECURITY;


ALTER TABLE "public"."schedules" OWNER TO "postgres";


ALTER TABLE ONLY "public"."account_notify_state"
    ADD CONSTRAINT "account_notify_state_pkey" PRIMARY KEY ("model_id");



ALTER TABLE ONLY "public"."chat_tips"
    ADD CONSTRAINT "chat_tips_model_msg_unique" UNIQUE ("model_id", "of_message_id");



ALTER TABLE ONLY "public"."chat_tips"
    ADD CONSTRAINT "chat_tips_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."dismissed_dropper_shifts"
    ADD CONSTRAINT "dismissed_dropper_shifts_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."dismissed_dropper_shifts"
    ADD CONSTRAINT "dismissed_dropper_shifts_unique" UNIQUE ("dropper_user_id", "shift_key");



ALTER TABLE ONLY "public"."dropper_shift_reports"
    ADD CONSTRAINT "dropper_shift_reports_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."dropper_shift_reports"
    ADD CONSTRAINT "dropper_shift_reports_shift_model_unique" UNIQUE ("shift_id", "model_id");



ALTER TABLE ONLY "public"."fan_arrivals"
    ADD CONSTRAINT "fan_arrivals_model_fan_unique" UNIQUE ("model_id", "of_fan_id");



ALTER TABLE ONLY "public"."fan_arrivals"
    ADD CONSTRAINT "fan_arrivals_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."fan_notes"
    ADD CONSTRAINT "fan_notes_model_fan_unique" UNIQUE ("model_id", "fan_platform_id");



ALTER TABLE ONLY "public"."fan_notes"
    ADD CONSTRAINT "fan_notes_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."fans"
    ADD CONSTRAINT "fans_model_fan_unique" UNIQUE ("model_id", "of_fan_id");



ALTER TABLE ONLY "public"."fans"
    ADD CONSTRAINT "fans_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."model_assignments"
    ADD CONSTRAINT "model_assignments_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."model_assignments"
    ADD CONSTRAINT "model_assignments_user_model_unique" UNIQUE ("user_id", "model_id");



ALTER TABLE ONLY "public"."model_transactions"
    ADD CONSTRAINT "model_transactions_of_transaction_id_key" UNIQUE ("of_transaction_id");



ALTER TABLE ONLY "public"."model_transactions"
    ADD CONSTRAINT "model_transactions_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."models"
    ADD CONSTRAINT "models_external_key_unique" UNIQUE ("external_key");



ALTER TABLE ONLY "public"."models"
    ADD CONSTRAINT "models_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."notification_history"
    ADD CONSTRAINT "notification_history_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."notified_events"
    ADD CONSTRAINT "notified_events_pkey" PRIMARY KEY ("model_id", "event_key");



ALTER TABLE ONLY "public"."ppv_timeline"
    ADD CONSTRAINT "ppv_timeline_model_msg_unique" UNIQUE ("model_id", "of_message_id");



ALTER TABLE ONLY "public"."ppv_timeline"
    ADD CONSTRAINT "ppv_timeline_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."profiles"
    ADD CONSTRAINT "profiles_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."publications"
    ADD CONSTRAINT "publications_model_post_unique" UNIQUE ("model_id", "of_post_id");



ALTER TABLE ONLY "public"."publications"
    ADD CONSTRAINT "publications_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."sales"
    ADD CONSTRAINT "sales_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."sales"
    ADD CONSTRAINT "sales_source_id_unique" UNIQUE ("source_id");



ALTER TABLE ONLY "public"."schedules"
    ADD CONSTRAINT "schedules_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."schedules"
    ADD CONSTRAINT "schedules_user_day_start_unique" UNIQUE ("user_id", "day_of_week", "start_time");



ALTER TABLE ONLY "public"."shifts"
    ADD CONSTRAINT "shifts_pkey" PRIMARY KEY ("id");



CREATE INDEX "account_notify_state_unread_idx" ON "public"."account_notify_state" USING "btree" ("model_id") INCLUDE ("unread_count") WHERE ("unread_count" > 0);



CREATE INDEX "chat_tips_model_fan_idx" ON "public"."chat_tips" USING "btree" ("model_id", "of_fan_id", "created_at" DESC);



CREATE INDEX "dismissed_dropper_shifts_user_start_idx" ON "public"."dismissed_dropper_shifts" USING "btree" ("dropper_user_id", "window_start" DESC);



CREATE INDEX "dropper_shift_reports_start_idx" ON "public"."dropper_shift_reports" USING "btree" ("shift_start" DESC);



CREATE INDEX "dropper_shift_reports_user_start_idx" ON "public"."dropper_shift_reports" USING "btree" ("dropper_user_id", "shift_start" DESC);



CREATE INDEX "fan_arrivals_arrived_idx" ON "public"."fan_arrivals" USING "btree" ("arrived_at" DESC);



CREATE INDEX "fan_arrivals_model_arrived_idx" ON "public"."fan_arrivals" USING "btree" ("model_id", "arrived_at" DESC);



CREATE INDEX "fan_notes_updated_by_idx" ON "public"."fan_notes" USING "btree" ("updated_by");



CREATE INDEX "fans_model_id_idx" ON "public"."fans" USING "btree" ("model_id");



CREATE INDEX "fans_model_muted_idx" ON "public"."fans" USING "btree" ("model_id", "of_fan_id") WHERE ("is_muted" = true);



CREATE INDEX "model_assignments_assigned_by_idx" ON "public"."model_assignments" USING "btree" ("assigned_by");



CREATE INDEX "model_assignments_model_id_idx" ON "public"."model_assignments" USING "btree" ("model_id");



CREATE INDEX "model_transactions_chart_utc_day_idx" ON "public"."model_transactions" USING "btree" ("model_id", "type", ((("created_at" AT TIME ZONE 'UTC'::"text"))::"date")) WHERE ("of_transaction_id" ~~ 'chart:%'::"text");



CREATE INDEX "model_transactions_created_covering_idx" ON "public"."model_transactions" USING "btree" ("created_at" DESC) INCLUDE ("model_id", "type", "gross_amount", "net_amount", "of_transaction_id");



CREATE INDEX "model_transactions_model_created_idx" ON "public"."model_transactions" USING "btree" ("model_id", "created_at" DESC);



CREATE INDEX "model_transactions_model_type_created_idx" ON "public"."model_transactions" USING "btree" ("model_id", "type", "created_at" DESC);



CREATE INDEX "model_transactions_real_caracas_day_idx" ON "public"."model_transactions" USING "btree" ("model_id", "type", ((("created_at" AT TIME ZONE 'America/Caracas'::"text"))::"date")) WHERE ("of_transaction_id" !~~ 'chart:%'::"text");



CREATE INDEX "model_transactions_real_created_covering_idx" ON "public"."model_transactions" USING "btree" ("created_at" DESC) INCLUDE ("model_id", "type", "gross_amount", "net_amount", "of_fan_id") WHERE ("of_transaction_id" !~~ 'chart:%'::"text");



CREATE INDEX "models_name_handle_idx" ON "public"."models" USING "btree" ("name", "handle", "id");



CREATE UNIQUE INDEX "models_of_user_id_unique_idx" ON "public"."models" USING "btree" ("of_user_id") WHERE (("of_user_id" IS NOT NULL) AND ("of_user_id" <> ''::"text"));



CREATE UNIQUE INDEX "models_partition_id_unique_idx" ON "public"."models" USING "btree" ("partition_id");



CREATE INDEX "notification_history_created_idx" ON "public"."notification_history" USING "btree" ("created_at" DESC);



CREATE INDEX "notified_events_at_idx" ON "public"."notified_events" USING "btree" ("notified_at");



CREATE INDEX "ppv_timeline_model_fan_idx" ON "public"."ppv_timeline" USING "btree" ("model_id", "of_fan_id", "created_at" DESC);



CREATE INDEX "profiles_role_active_idx" ON "public"."profiles" USING "btree" ("role") WHERE "is_active";



CREATE UNIQUE INDEX "profiles_username_lower_idx" ON "public"."profiles" USING "btree" ("lower"("username"));



CREATE INDEX "publications_created_idx" ON "public"."publications" USING "btree" ("created_at" DESC);



CREATE INDEX "publications_model_created_idx" ON "public"."publications" USING "btree" ("model_id", "created_at" DESC);



CREATE INDEX "sales_employee_recorded_idx" ON "public"."sales" USING "btree" ("employee_id", "recorded_at" DESC);



CREATE INDEX "sales_fan_idx" ON "public"."sales" USING "btree" ("model_id", "fan_platform_id");



CREATE INDEX "sales_model_recorded_idx" ON "public"."sales" USING "btree" ("model_id", "recorded_at" DESC);



CREATE INDEX "sales_recorded_at_covering_idx" ON "public"."sales" USING "btree" ("recorded_at" DESC) INCLUDE ("employee_id", "model_id", "amount_gross", "amount_net");



CREATE INDEX "shifts_active_clock_in_idx" ON "public"."shifts" USING "btree" ("clock_in") WHERE ("status" = 'active'::"text");



CREATE UNIQUE INDEX "shifts_one_active_per_user_idx" ON "public"."shifts" USING "btree" ("user_id") WHERE ("status" = 'active'::"text");



CREATE INDEX "shifts_user_clock_in_idx" ON "public"."shifts" USING "btree" ("user_id", "clock_in" DESC);



CREATE OR REPLACE TRIGGER "profiles_guard_last_owner" BEFORE UPDATE ON "public"."profiles" FOR EACH ROW EXECUTE FUNCTION "private"."guard_last_owner"();



CREATE OR REPLACE TRIGGER "profiles_guard_last_owner_delete" BEFORE DELETE ON "public"."profiles" FOR EACH ROW EXECUTE FUNCTION "private"."guard_last_owner_delete"();



ALTER TABLE ONLY "public"."account_notify_state"
    ADD CONSTRAINT "account_notify_state_model_id_fkey" FOREIGN KEY ("model_id") REFERENCES "public"."models"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."chat_tips"
    ADD CONSTRAINT "chat_tips_model_id_fkey" FOREIGN KEY ("model_id") REFERENCES "public"."models"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."dismissed_dropper_shifts"
    ADD CONSTRAINT "dismissed_dropper_shifts_dropper_user_id_fkey" FOREIGN KEY ("dropper_user_id") REFERENCES "public"."profiles"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."dropper_shift_reports"
    ADD CONSTRAINT "dropper_shift_reports_dropper_user_id_fkey" FOREIGN KEY ("dropper_user_id") REFERENCES "public"."profiles"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."dropper_shift_reports"
    ADD CONSTRAINT "dropper_shift_reports_model_id_fkey" FOREIGN KEY ("model_id") REFERENCES "public"."models"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."dropper_shift_reports"
    ADD CONSTRAINT "dropper_shift_reports_shift_id_fkey" FOREIGN KEY ("shift_id") REFERENCES "public"."shifts"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."fan_arrivals"
    ADD CONSTRAINT "fan_arrivals_model_id_fkey" FOREIGN KEY ("model_id") REFERENCES "public"."models"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."fan_notes"
    ADD CONSTRAINT "fan_notes_model_id_fkey" FOREIGN KEY ("model_id") REFERENCES "public"."models"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."fan_notes"
    ADD CONSTRAINT "fan_notes_updated_by_fkey" FOREIGN KEY ("updated_by") REFERENCES "public"."profiles"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."fans"
    ADD CONSTRAINT "fans_model_id_fkey" FOREIGN KEY ("model_id") REFERENCES "public"."models"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."model_assignments"
    ADD CONSTRAINT "model_assignments_assigned_by_fkey" FOREIGN KEY ("assigned_by") REFERENCES "public"."profiles"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."model_assignments"
    ADD CONSTRAINT "model_assignments_model_id_fkey" FOREIGN KEY ("model_id") REFERENCES "public"."models"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."model_assignments"
    ADD CONSTRAINT "model_assignments_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."model_transactions"
    ADD CONSTRAINT "model_transactions_model_id_fkey" FOREIGN KEY ("model_id") REFERENCES "public"."models"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."notification_history"
    ADD CONSTRAINT "notification_history_model_id_fkey" FOREIGN KEY ("model_id") REFERENCES "public"."models"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."notified_events"
    ADD CONSTRAINT "notified_events_model_id_fkey" FOREIGN KEY ("model_id") REFERENCES "public"."models"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."ppv_timeline"
    ADD CONSTRAINT "ppv_timeline_model_id_fkey" FOREIGN KEY ("model_id") REFERENCES "public"."models"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."profiles"
    ADD CONSTRAINT "profiles_id_fkey" FOREIGN KEY ("id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."publications"
    ADD CONSTRAINT "publications_author_user_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "public"."profiles"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."publications"
    ADD CONSTRAINT "publications_model_id_fkey" FOREIGN KEY ("model_id") REFERENCES "public"."models"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."sales"
    ADD CONSTRAINT "sales_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "public"."profiles"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."sales"
    ADD CONSTRAINT "sales_model_id_fkey" FOREIGN KEY ("model_id") REFERENCES "public"."models"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."schedules"
    ADD CONSTRAINT "schedules_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."shifts"
    ADD CONSTRAINT "shifts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE CASCADE;



ALTER TABLE "public"."account_notify_state" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "account_notify_state_access" ON "public"."account_notify_state" TO "authenticated" USING ((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[]))))) WITH CHECK ((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[])))));



CREATE POLICY "assignments_delete_managers" ON "public"."model_assignments" FOR DELETE TO "authenticated" USING (( SELECT "private"."is_manager"() AS "is_manager"));



CREATE POLICY "assignments_select" ON "public"."model_assignments" FOR SELECT TO "authenticated" USING ((( SELECT "private"."is_manager"() AS "is_manager") OR ("user_id" = ( SELECT "auth"."uid"() AS "uid"))));



CREATE POLICY "assignments_update_managers" ON "public"."model_assignments" FOR UPDATE TO "authenticated" USING (( SELECT "private"."is_manager"() AS "is_manager")) WITH CHECK (( SELECT "private"."is_manager"() AS "is_manager"));



CREATE POLICY "assignments_write_managers" ON "public"."model_assignments" FOR INSERT TO "authenticated" WITH CHECK (( SELECT "private"."is_manager"() AS "is_manager"));



ALTER TABLE "public"."chat_tips" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "chat_tips_access" ON "public"."chat_tips" TO "authenticated" USING ((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[]))))) WITH CHECK ((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[])))));



ALTER TABLE "public"."dismissed_dropper_shifts" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "dismissed_dropper_shifts_owner_write" ON "public"."dismissed_dropper_shifts" TO "authenticated" USING (( SELECT "private"."is_owner"() AS "is_owner")) WITH CHECK (( SELECT "private"."is_owner"() AS "is_owner"));



CREATE POLICY "dismissed_dropper_shifts_select" ON "public"."dismissed_dropper_shifts" FOR SELECT TO "authenticated" USING ((( SELECT "private"."is_manager"() AS "is_manager") OR ("dropper_user_id" = ( SELECT "auth"."uid"() AS "uid"))));



ALTER TABLE "public"."dropper_shift_reports" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "dropper_shift_reports_delete_owner" ON "public"."dropper_shift_reports" FOR DELETE TO "authenticated" USING (( SELECT "private"."is_owner"() AS "is_owner"));



CREATE POLICY "dropper_shift_reports_insert" ON "public"."dropper_shift_reports" FOR INSERT TO "authenticated" WITH CHECK ((( SELECT "private"."is_manager"() AS "is_manager") OR (("dropper_user_id" = ( SELECT "auth"."uid"() AS "uid")) AND ( SELECT "private"."can_access_model"("dropper_shift_reports"."model_id") AS "can_access_model"))));



CREATE POLICY "dropper_shift_reports_select" ON "public"."dropper_shift_reports" FOR SELECT TO "authenticated" USING ((( SELECT "private"."is_manager"() AS "is_manager") OR ("dropper_user_id" = ( SELECT "auth"."uid"() AS "uid"))));



CREATE POLICY "dropper_shift_reports_update" ON "public"."dropper_shift_reports" FOR UPDATE TO "authenticated" USING ((( SELECT "private"."is_manager"() AS "is_manager") OR ("dropper_user_id" = ( SELECT "auth"."uid"() AS "uid")))) WITH CHECK ((( SELECT "private"."is_manager"() AS "is_manager") OR (("dropper_user_id" = ( SELECT "auth"."uid"() AS "uid")) AND ( SELECT "private"."can_access_model"("dropper_shift_reports"."model_id") AS "can_access_model"))));



ALTER TABLE "public"."fan_arrivals" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "fan_arrivals_access" ON "public"."fan_arrivals" TO "authenticated" USING ((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[]))))) WITH CHECK ((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[])))));



ALTER TABLE "public"."fan_notes" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "fan_notes_delete_managers" ON "public"."fan_notes" FOR DELETE TO "authenticated" USING (( SELECT "private"."is_manager"() AS "is_manager"));



CREATE POLICY "fan_notes_insert" ON "public"."fan_notes" FOR INSERT TO "authenticated" WITH CHECK (((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[])))) AND ("updated_by" = ( SELECT "auth"."uid"() AS "uid"))));



CREATE POLICY "fan_notes_select" ON "public"."fan_notes" FOR SELECT TO "authenticated" USING ((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[])))));



CREATE POLICY "fan_notes_update" ON "public"."fan_notes" FOR UPDATE TO "authenticated" USING ((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[]))))) WITH CHECK (((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[])))) AND ("updated_by" = ( SELECT "auth"."uid"() AS "uid"))));



ALTER TABLE "public"."fans" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "fans_access" ON "public"."fans" TO "authenticated" USING ((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[]))))) WITH CHECK ((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[])))));



ALTER TABLE "public"."model_assignments" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."model_transactions" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "model_transactions_access" ON "public"."model_transactions" TO "authenticated" USING ((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[]))))) WITH CHECK ((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[])))));



ALTER TABLE "public"."models" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "models_delete_managers" ON "public"."models" FOR DELETE TO "authenticated" USING (( SELECT "private"."is_manager"() AS "is_manager"));



CREATE POLICY "models_insert_managers" ON "public"."models" FOR INSERT TO "authenticated" WITH CHECK (( SELECT "private"."is_manager"() AS "is_manager"));



CREATE POLICY "models_select_assigned" ON "public"."models" FOR SELECT TO "authenticated" USING ((( SELECT "private"."is_manager"() AS "is_manager") OR ("id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[])))));



CREATE POLICY "models_update_accessible" ON "public"."models" FOR UPDATE TO "authenticated" USING ((( SELECT "private"."is_manager"() AS "is_manager") OR ("id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[]))))) WITH CHECK ((( SELECT "private"."is_manager"() AS "is_manager") OR ("id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[])))));



ALTER TABLE "public"."notification_history" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "notification_history_access" ON "public"."notification_history" TO "authenticated" USING ((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[]))))) WITH CHECK ((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[])))));



ALTER TABLE "public"."notified_events" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "notified_events_access" ON "public"."notified_events" TO "authenticated" USING ((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[]))))) WITH CHECK ((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[])))));



ALTER TABLE "public"."ppv_timeline" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "ppv_timeline_access" ON "public"."ppv_timeline" TO "authenticated" USING ((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[]))))) WITH CHECK ((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[])))));



ALTER TABLE "public"."profiles" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "profiles_delete_managers" ON "public"."profiles" FOR DELETE TO "authenticated" USING (( SELECT "private"."is_manager"() AS "is_manager"));



CREATE POLICY "profiles_insert_managers" ON "public"."profiles" FOR INSERT TO "authenticated" WITH CHECK (( SELECT "private"."is_manager"() AS "is_manager"));



CREATE POLICY "profiles_select_members" ON "public"."profiles" FOR SELECT TO "authenticated" USING (( SELECT "private"."is_active_member"() AS "is_active_member"));



CREATE POLICY "profiles_update_managers" ON "public"."profiles" FOR UPDATE TO "authenticated" USING (( SELECT "private"."is_manager"() AS "is_manager")) WITH CHECK (( SELECT "private"."is_manager"() AS "is_manager"));



ALTER TABLE "public"."publications" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "publications_access" ON "public"."publications" TO "authenticated" USING ((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[]))))) WITH CHECK ((( SELECT "private"."is_manager"() AS "is_manager") OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[])))));



ALTER TABLE "public"."sales" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "sales_select" ON "public"."sales" FOR SELECT TO "authenticated" USING ((( SELECT "private"."is_manager"() AS "is_manager") OR ("employee_id" = ( SELECT "auth"."uid"() AS "uid")) OR ("model_id" = ANY (COALESCE(( SELECT "private"."my_assigned_model_ids"() AS "my_assigned_model_ids"), '{}'::"uuid"[])))));



ALTER TABLE "public"."schedules" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "schedules_delete_managers" ON "public"."schedules" FOR DELETE TO "authenticated" USING (( SELECT "private"."is_manager"() AS "is_manager"));



CREATE POLICY "schedules_select" ON "public"."schedules" FOR SELECT TO "authenticated" USING ((( SELECT "private"."is_manager"() AS "is_manager") OR ("user_id" = ( SELECT "auth"."uid"() AS "uid"))));



CREATE POLICY "schedules_update_managers" ON "public"."schedules" FOR UPDATE TO "authenticated" USING (( SELECT "private"."is_manager"() AS "is_manager")) WITH CHECK (( SELECT "private"."is_manager"() AS "is_manager"));



CREATE POLICY "schedules_write_managers" ON "public"."schedules" FOR INSERT TO "authenticated" WITH CHECK (( SELECT "private"."is_manager"() AS "is_manager"));



ALTER TABLE "public"."shifts" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "shifts_clock_out_self" ON "public"."shifts" FOR UPDATE TO "authenticated" USING ((("user_id" = ( SELECT "auth"."uid"() AS "uid")) AND ("status" = 'active'::"text"))) WITH CHECK ((("user_id" = ( SELECT "auth"."uid"() AS "uid")) AND ("status" = 'completed'::"text") AND ("clock_out" IS NOT NULL)));



CREATE POLICY "shifts_delete_owner" ON "public"."shifts" FOR DELETE TO "authenticated" USING (( SELECT "private"."is_owner"() AS "is_owner"));



CREATE POLICY "shifts_insert_self" ON "public"."shifts" FOR INSERT TO "authenticated" WITH CHECK ((("user_id" = ( SELECT "auth"."uid"() AS "uid")) AND ("status" = 'active'::"text") AND ( SELECT "private"."is_active_member"() AS "is_active_member") AND (NOT ( SELECT "private"."has_active_shift"(( SELECT "auth"."uid"() AS "uid")) AS "has_active_shift"))));



CREATE POLICY "shifts_select_members" ON "public"."shifts" FOR SELECT TO "authenticated" USING (( SELECT "private"."is_active_member"() AS "is_active_member"));



GRANT USAGE ON SCHEMA "private" TO "authenticated";
GRANT USAGE ON SCHEMA "private" TO "service_role";



GRANT USAGE ON SCHEMA "public" TO "postgres";
GRANT USAGE ON SCHEMA "public" TO "anon";
GRANT USAGE ON SCHEMA "public" TO "authenticated";
GRANT USAGE ON SCHEMA "public" TO "service_role";



REVOKE ALL ON FUNCTION "private"."can_access_model"("target_model" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "private"."can_access_model"("target_model" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "private"."can_access_model"("target_model" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "private"."chatter_sale_allowed"("p_user" "uuid", "p_at" timestamp with time zone, "p_tz" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "private"."chatter_sale_allowed"("p_user" "uuid", "p_at" timestamp with time zone, "p_tz" "text") TO "authenticated";
GRANT ALL ON FUNCTION "private"."chatter_sale_allowed"("p_user" "uuid", "p_at" timestamp with time zone, "p_tz" "text") TO "service_role";



REVOKE ALL ON FUNCTION "private"."clock_in_schedule_window"("p_user" "uuid", "p_clock_in" timestamp with time zone, "p_tz" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "private"."clock_in_schedule_window"("p_user" "uuid", "p_clock_in" timestamp with time zone, "p_tz" "text") TO "authenticated";
GRANT ALL ON FUNCTION "private"."clock_in_schedule_window"("p_user" "uuid", "p_clock_in" timestamp with time zone, "p_tz" "text") TO "service_role";



REVOKE ALL ON FUNCTION "private"."event_in_chatter_shift"("p_user" "uuid", "p_at" timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION "private"."event_in_chatter_shift"("p_user" "uuid", "p_at" timestamp with time zone) TO "authenticated";
GRANT ALL ON FUNCTION "private"."event_in_chatter_shift"("p_user" "uuid", "p_at" timestamp with time zone) TO "service_role";



REVOKE ALL ON FUNCTION "private"."event_in_clock_shift"("p_user" "uuid", "p_at" timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION "private"."event_in_clock_shift"("p_user" "uuid", "p_at" timestamp with time zone) TO "authenticated";
GRANT ALL ON FUNCTION "private"."event_in_clock_shift"("p_user" "uuid", "p_at" timestamp with time zone) TO "service_role";



REVOKE ALL ON FUNCTION "private"."event_in_scheduled_slot"("p_user" "uuid", "p_at" timestamp with time zone, "p_tz" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "private"."event_in_scheduled_slot"("p_user" "uuid", "p_at" timestamp with time zone, "p_tz" "text") TO "authenticated";
GRANT ALL ON FUNCTION "private"."event_in_scheduled_slot"("p_user" "uuid", "p_at" timestamp with time zone, "p_tz" "text") TO "service_role";



REVOKE ALL ON FUNCTION "private"."guard_last_owner_delete"() FROM PUBLIC;



REVOKE ALL ON FUNCTION "private"."has_active_shift"("target_user" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "private"."has_active_shift"("target_user" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "private"."has_active_shift"("target_user" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "private"."is_active_member"() FROM PUBLIC;
GRANT ALL ON FUNCTION "private"."is_active_member"() TO "authenticated";
GRANT ALL ON FUNCTION "private"."is_active_member"() TO "service_role";



REVOKE ALL ON FUNCTION "private"."is_manager"() FROM PUBLIC;
GRANT ALL ON FUNCTION "private"."is_manager"() TO "authenticated";
GRANT ALL ON FUNCTION "private"."is_manager"() TO "service_role";



REVOKE ALL ON FUNCTION "private"."is_owner"() FROM PUBLIC;
GRANT ALL ON FUNCTION "private"."is_owner"() TO "authenticated";
GRANT ALL ON FUNCTION "private"."is_owner"() TO "service_role";



REVOKE ALL ON FUNCTION "private"."my_assigned_model_ids"() FROM PUBLIC;
GRANT ALL ON FUNCTION "private"."my_assigned_model_ids"() TO "authenticated";
GRANT ALL ON FUNCTION "private"."my_assigned_model_ids"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."adopt_model_partition"("p_placeholder_id" "uuid", "p_of_user_id" "text", "p_username" "text", "p_display_name" "text", "p_avatar_url" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."adopt_model_partition"("p_placeholder_id" "uuid", "p_of_user_id" "text", "p_username" "text", "p_display_name" "text", "p_avatar_url" "text") TO "authenticated";
GRANT ALL ON FUNCTION "public"."adopt_model_partition"("p_placeholder_id" "uuid", "p_of_user_id" "text", "p_username" "text", "p_display_name" "text", "p_avatar_url" "text") TO "service_role";



GRANT ALL ON TABLE "public"."shifts" TO "authenticated";
GRANT ALL ON TABLE "public"."shifts" TO "service_role";



REVOKE ALL ON FUNCTION "public"."clock_in"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."clock_in"() TO "authenticated";
GRANT ALL ON FUNCTION "public"."clock_in"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."clock_out"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."clock_out"() TO "authenticated";
GRANT ALL ON FUNCTION "public"."clock_out"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."creator_report_agg"("p_from" timestamp with time zone, "p_to" timestamp with time zone, "p_prev_from" timestamp with time zone, "p_prev_to" timestamp with time zone, "p_bucket" "text", "p_tz" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."creator_report_agg"("p_from" timestamp with time zone, "p_to" timestamp with time zone, "p_prev_from" timestamp with time zone, "p_prev_to" timestamp with time zone, "p_bucket" "text", "p_tz" "text") TO "authenticated";
GRANT ALL ON FUNCTION "public"."creator_report_agg"("p_from" timestamp with time zone, "p_to" timestamp with time zone, "p_prev_from" timestamp with time zone, "p_prev_to" timestamp with time zone, "p_bucket" "text", "p_tz" "text") TO "service_role";



REVOKE ALL ON FUNCTION "public"."delete_employee_account"("p_user_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."delete_employee_account"("p_user_id" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "public"."delete_employee_account"("p_user_id" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "public"."fan_spend_breakdown"("p_model_id" "uuid", "p_of_fan_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."fan_spend_breakdown"("p_model_id" "uuid", "p_of_fan_id" "text") TO "authenticated";
GRANT ALL ON FUNCTION "public"."fan_spend_breakdown"("p_model_id" "uuid", "p_of_fan_id" "text") TO "service_role";



REVOKE ALL ON FUNCTION "public"."get_model_session"("p_model_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."get_model_session"("p_model_id" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "public"."get_model_session"("p_model_id" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "public"."model_session"("p_model_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."model_session"("p_model_id" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "public"."model_session"("p_model_id" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "public"."owner_delete_shift"("p_shift_id" "text", "p_dropper_user_id" "uuid", "p_shift_start" timestamp with time zone, "p_shift_end" timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."owner_delete_shift"("p_shift_id" "text", "p_dropper_user_id" "uuid", "p_shift_start" timestamp with time zone, "p_shift_end" timestamp with time zone) TO "authenticated";
GRANT ALL ON FUNCTION "public"."owner_delete_shift"("p_shift_id" "text", "p_dropper_user_id" "uuid", "p_shift_start" timestamp with time zone, "p_shift_end" timestamp with time zone) TO "service_role";



REVOKE ALL ON FUNCTION "public"."record_fan_arrival"("p_model_id" "uuid", "p_of_fan_id" "text", "p_arrived_at" timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."record_fan_arrival"("p_model_id" "uuid", "p_of_fan_id" "text", "p_arrived_at" timestamp with time zone) TO "authenticated";
GRANT ALL ON FUNCTION "public"."record_fan_arrival"("p_model_id" "uuid", "p_of_fan_id" "text", "p_arrived_at" timestamp with time zone) TO "service_role";



REVOKE ALL ON FUNCTION "public"."record_fan_arrivals_batch"("p_model_id" "uuid", "p_items" "jsonb") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."record_fan_arrivals_batch"("p_model_id" "uuid", "p_items" "jsonb") TO "authenticated";
GRANT ALL ON FUNCTION "public"."record_fan_arrivals_batch"("p_model_id" "uuid", "p_items" "jsonb") TO "service_role";



REVOKE ALL ON FUNCTION "public"."record_publication"("p_model_id" "uuid", "p_of_post_id" "text", "p_created_at" timestamp with time zone, "p_author_user_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."record_publication"("p_model_id" "uuid", "p_of_post_id" "text", "p_created_at" timestamp with time zone, "p_author_user_id" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "public"."record_publication"("p_model_id" "uuid", "p_of_post_id" "text", "p_created_at" timestamp with time zone, "p_author_user_id" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "public"."record_publications_batch"("p_model_id" "uuid", "p_items" "jsonb", "p_author_user_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."record_publications_batch"("p_model_id" "uuid", "p_items" "jsonb", "p_author_user_id" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "public"."record_publications_batch"("p_model_id" "uuid", "p_items" "jsonb", "p_author_user_id" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "public"."record_sale"("p_external_key" "text", "p_fan_platform_id" "text", "p_amount_gross" numeric, "p_amount_net" numeric, "p_category" "text", "p_recorded_at" timestamp with time zone, "p_source_id" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."record_sale"("p_external_key" "text", "p_fan_platform_id" "text", "p_amount_gross" numeric, "p_amount_net" numeric, "p_category" "text", "p_recorded_at" timestamp with time zone, "p_source_id" "text") TO "authenticated";
GRANT ALL ON FUNCTION "public"."record_sale"("p_external_key" "text", "p_fan_platform_id" "text", "p_amount_gross" numeric, "p_amount_net" numeric, "p_category" "text", "p_recorded_at" timestamp with time zone, "p_source_id" "text") TO "service_role";



GRANT ALL ON FUNCTION "public"."record_sale"("p_external_key" "text", "p_fan_platform_id" "text", "p_amount_gross" numeric, "p_amount_net" numeric, "p_category" "text", "p_recorded_at" timestamp with time zone, "p_source_id" "text", "p_timezone" "text") TO "anon";
GRANT ALL ON FUNCTION "public"."record_sale"("p_external_key" "text", "p_fan_platform_id" "text", "p_amount_gross" numeric, "p_amount_net" numeric, "p_category" "text", "p_recorded_at" timestamp with time zone, "p_source_id" "text", "p_timezone" "text") TO "authenticated";
GRANT ALL ON FUNCTION "public"."record_sale"("p_external_key" "text", "p_fan_platform_id" "text", "p_amount_gross" numeric, "p_amount_net" numeric, "p_category" "text", "p_recorded_at" timestamp with time zone, "p_source_id" "text", "p_timezone" "text") TO "service_role";



REVOKE ALL ON FUNCTION "public"."refresh_fan_spend_peaks"("p_model_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."refresh_fan_spend_peaks"("p_model_id" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "public"."refresh_fan_spend_peaks"("p_model_id" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "public"."rls_auto_enable"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."rls_auto_enable"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."save_model_cookies"("p_model_id" "uuid", "p_cookies" "jsonb", "p_fingerprint" "text", "p_local_storage" "jsonb", "p_user_agent" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."save_model_cookies"("p_model_id" "uuid", "p_cookies" "jsonb", "p_fingerprint" "text", "p_local_storage" "jsonb", "p_user_agent" "text") TO "authenticated";
GRANT ALL ON FUNCTION "public"."save_model_cookies"("p_model_id" "uuid", "p_cookies" "jsonb", "p_fingerprint" "text", "p_local_storage" "jsonb", "p_user_agent" "text") TO "service_role";



REVOKE ALL ON FUNCTION "public"."set_employee_active"("p_user_id" "uuid", "p_is_active" boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."set_employee_active"("p_user_id" "uuid", "p_is_active" boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."set_employee_active"("p_user_id" "uuid", "p_is_active" boolean) TO "service_role";



REVOKE ALL ON FUNCTION "public"."set_fan_muted"("p_model_id" "uuid", "p_of_fan_id" "text", "p_muted" boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."set_fan_muted"("p_model_id" "uuid", "p_of_fan_id" "text", "p_muted" boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."set_fan_muted"("p_model_id" "uuid", "p_of_fan_id" "text", "p_muted" boolean) TO "service_role";



REVOKE ALL ON FUNCTION "public"."upsert_fans_batch"("p_model_id" "uuid", "p_items" "jsonb") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."upsert_fans_batch"("p_model_id" "uuid", "p_items" "jsonb") TO "authenticated";
GRANT ALL ON FUNCTION "public"."upsert_fans_batch"("p_model_id" "uuid", "p_items" "jsonb") TO "service_role";



GRANT ALL ON TABLE "public"."account_notify_state" TO "authenticated";
GRANT ALL ON TABLE "public"."account_notify_state" TO "service_role";



GRANT ALL ON TABLE "public"."chat_tips" TO "authenticated";
GRANT ALL ON TABLE "public"."chat_tips" TO "service_role";



GRANT ALL ON TABLE "public"."dismissed_dropper_shifts" TO "authenticated";
GRANT ALL ON TABLE "public"."dismissed_dropper_shifts" TO "service_role";



GRANT ALL ON TABLE "public"."dropper_shift_reports" TO "authenticated";
GRANT ALL ON TABLE "public"."dropper_shift_reports" TO "service_role";



GRANT ALL ON TABLE "public"."fan_arrivals" TO "authenticated";
GRANT ALL ON TABLE "public"."fan_arrivals" TO "service_role";



GRANT ALL ON TABLE "public"."fan_notes" TO "authenticated";
GRANT ALL ON TABLE "public"."fan_notes" TO "service_role";



GRANT ALL ON TABLE "public"."fans" TO "authenticated";
GRANT ALL ON TABLE "public"."fans" TO "service_role";



GRANT ALL ON TABLE "public"."model_assignments" TO "authenticated";
GRANT ALL ON TABLE "public"."model_assignments" TO "service_role";



GRANT ALL ON TABLE "public"."model_transactions" TO "authenticated";
GRANT ALL ON TABLE "public"."model_transactions" TO "service_role";



GRANT ALL ON TABLE "public"."model_earnings" TO "authenticated";
GRANT ALL ON TABLE "public"."model_earnings" TO "service_role";



GRANT ALL ON TABLE "public"."models" TO "authenticated";
GRANT ALL ON TABLE "public"."models" TO "service_role";



GRANT SELECT("id") ON TABLE "public"."models" TO "authenticated";



GRANT SELECT("name"),INSERT("name"),UPDATE("name") ON TABLE "public"."models" TO "authenticated";



GRANT SELECT("handle"),INSERT("handle"),UPDATE("handle") ON TABLE "public"."models" TO "authenticated";



GRANT SELECT("avatar_url"),INSERT("avatar_url"),UPDATE("avatar_url") ON TABLE "public"."models" TO "authenticated";



GRANT INSERT("session_data"),UPDATE("session_data") ON TABLE "public"."models" TO "authenticated";



GRANT SELECT("external_key"),INSERT("external_key"),UPDATE("external_key") ON TABLE "public"."models" TO "authenticated";



GRANT SELECT("created_at") ON TABLE "public"."models" TO "authenticated";



GRANT SELECT("of_user_id"),INSERT("of_user_id"),UPDATE("of_user_id") ON TABLE "public"."models" TO "authenticated";



GRANT SELECT("partition_id"),INSERT("partition_id"),UPDATE("partition_id") ON TABLE "public"."models" TO "authenticated";



GRANT SELECT("current_balance"),INSERT("current_balance"),UPDATE("current_balance") ON TABLE "public"."models" TO "authenticated";



GRANT SELECT("pending_balance"),INSERT("pending_balance"),UPDATE("pending_balance") ON TABLE "public"."models" TO "authenticated";



GRANT SELECT("last_synced_at"),INSERT("last_synced_at"),UPDATE("last_synced_at") ON TABLE "public"."models" TO "authenticated";



GRANT SELECT("fans_count"),INSERT("fans_count"),UPDATE("fans_count") ON TABLE "public"."models" TO "authenticated";



GRANT ALL ON TABLE "public"."notification_history" TO "authenticated";
GRANT ALL ON TABLE "public"."notification_history" TO "service_role";



GRANT ALL ON TABLE "public"."notified_events" TO "authenticated";
GRANT ALL ON TABLE "public"."notified_events" TO "service_role";



GRANT ALL ON TABLE "public"."ppv_timeline" TO "authenticated";
GRANT ALL ON TABLE "public"."ppv_timeline" TO "service_role";



GRANT ALL ON TABLE "public"."profiles" TO "authenticated";
GRANT ALL ON TABLE "public"."profiles" TO "service_role";



GRANT ALL ON TABLE "public"."publications" TO "authenticated";
GRANT ALL ON TABLE "public"."publications" TO "service_role";



GRANT ALL ON TABLE "public"."sales" TO "authenticated";
GRANT ALL ON TABLE "public"."sales" TO "service_role";



GRANT ALL ON TABLE "public"."schedules" TO "authenticated";
GRANT ALL ON TABLE "public"."schedules" TO "service_role";



ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "anon";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "authenticated";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "service_role";






ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "anon";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "authenticated";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "service_role";






ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "anon";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "authenticated";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "service_role";







