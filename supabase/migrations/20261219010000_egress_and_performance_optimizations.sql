-- Egress reduction, error fixes, RPC aggregations, RLS consolidation, and missing FK indexes.
-- 1. Replace slow pg_timezone_names scan (~113ms/call) with O(1) fast-path timezone validation.
-- 2. Reschedule pg_cron auto-checkout from every 1 min to every 5 min.
-- 3. Short-circuit unchanged writes in save_model_cookies and upsert_fans_batch.
-- 4. Add SECURITY INVOKER batch upsert RPCs (eliminating Rust GET pre-checks).
-- 5. Add SECURITY INVOKER aggregation RPCs for Dropper Reports, Creator Reports, and Dashboard.
-- 6. Consolidate 8 duplicate permissive SELECT RLS policies.
-- 7. Add 8 missing foreign key indexes (public + private.cf_activity).
-- 8. Trim high-churn tables from supabase_realtime publication.

-- 1. Fast timezone validator (zero pg_timezone_names disk scan).
CREATE OR REPLACE FUNCTION private.normalize_tz(p_tz text)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_trimmed text := btrim(coalesce(p_tz, ''));
BEGIN
  IF v_trimmed = '' THEN
    RETURN 'America/Caracas';
  END IF;

  CASE v_trimmed
    WHEN 'America/Caracas',
         'America/Bogota',
         'America/Lima',
         'America/Panama',
         'America/Mexico_City',
         'America/New_York',
         'America/Chicago',
         'America/Los_Angeles',
         'Europe/Madrid',
         'UTC' THEN
      RETURN v_trimmed;
    ELSE
      BEGIN
        PERFORM now() AT TIME ZONE v_trimmed;
        RETURN v_trimmed;
      EXCEPTION WHEN invalid_parameter_value THEN
        RETURN 'America/Caracas';
      END;
  END CASE;
END;
$$;

REVOKE ALL ON FUNCTION private.normalize_tz(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.normalize_tz(text) TO authenticated;

CREATE OR REPLACE FUNCTION private.shift_auto_end(
  p_user uuid,
  p_clock_in timestamp with time zone,
  p_tz text DEFAULT 'America/Caracas'::text
)
RETURNS timestamp with time zone
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_tz text;
  v_date date;
  v_end timestamptz;
BEGIN
  IF p_user IS NULL OR p_clock_in IS NULL THEN
    RETURN NULL;
  END IF;
  v_tz := private.normalize_tz(p_tz);
  v_date := (p_clock_in AT TIME ZONE v_tz)::date;

  WITH occ AS (
    SELECT ((v_date + d.n) + s.start_time) AT TIME ZONE v_tz AS start_ts,
           ((v_date + d.n + CASE WHEN s.end_time <= s.start_time THEN 1 ELSE 0 END) + s.end_time) AT TIME ZONE v_tz AS end_ts
    FROM public.schedules AS s
    CROSS JOIN generate_series(-1, 1) AS d(n)
    WHERE s.user_id = p_user
      AND s.start_time <> s.end_time
      AND s.day_of_week = ((extract(dow FROM (v_date + d.n))::int + 6) % 7)
  )
  SELECT occ.end_ts INTO v_end
  FROM occ
  WHERE p_clock_in >= occ.start_ts - interval '90 minutes'
    AND p_clock_in < occ.end_ts
  ORDER BY (p_clock_in < occ.start_ts), occ.start_ts
  LIMIT 1;

  IF v_end IS NULL THEN
    WITH occ AS (
      SELECT ((v_date + d.n) + s.start_time) AT TIME ZONE v_tz AS start_ts,
             ((v_date + d.n + CASE WHEN s.end_time <= s.start_time THEN 1 ELSE 0 END) + s.end_time) AT TIME ZONE v_tz AS end_ts
      FROM public.schedules AS s
      CROSS JOIN generate_series(-1, 1) AS d(n)
      WHERE s.user_id = p_user
        AND s.start_time <> s.end_time
        AND s.day_of_week = ((extract(dow FROM (v_date + d.n))::int + 6) % 7)
    )
    SELECT occ.end_ts INTO v_end
    FROM occ
    WHERE occ.start_ts > p_clock_in
      AND occ.start_ts <= p_clock_in + interval '12 hours'
    ORDER BY occ.start_ts
    LIMIT 1;
  END IF;

  v_end := coalesce(v_end, p_clock_in + interval '8 hours');
  v_end := least(v_end, p_clock_in + interval '14 hours');
  RETURN greatest(v_end, p_clock_in);
END;
$function$;

CREATE OR REPLACE FUNCTION public.auto_checkout_expired_shifts(
  p_tz text DEFAULT 'America/Caracas'::text
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_tz text;
  v_updated integer := 0;
BEGIN
  v_tz := private.normalize_tz(p_tz);

  WITH expired AS (
    SELECT s.id,
      greatest(
        s.clock_in,
        least(
          CASE
            WHEN s.scheduled_end IS NULL THEN private.shift_auto_end(s.user_id, s.clock_in, v_tz)
            ELSE s.scheduled_end
          END,
          s.clock_in + interval '14 hours'
        )
      ) AS effective_clock_out
    FROM public.shifts AS s
    JOIN public.profiles AS p ON p.id = s.user_id
    WHERE s.status = 'active'
      AND p.role IN ('chatter', 'dropper')
  )
  UPDATE public.shifts AS target
  SET clock_out = expired.effective_clock_out,
      status = 'completed',
      total_minutes = greatest(0, floor(extract(epoch FROM (expired.effective_clock_out - target.clock_in)) / 60)::integer)
  FROM expired
  WHERE target.id = expired.id
    AND target.status = 'active'
    AND now() >= expired.effective_clock_out;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated;
END;
$function$;

-- 2. Slow pg_cron auto-checkout from every 1 minute to every 5 minutes.
DO $$
DECLARE
  v_job_id bigint;
BEGIN
  SELECT jobid INTO v_job_id
  FROM cron.job
  WHERE jobname = 'auto-checkout-expired-shifts'
  LIMIT 1;
  IF v_job_id IS NOT NULL THEN
    PERFORM cron.alter_job(v_job_id, schedule := '*/5 * * * *');
  END IF;
END $$;

-- 3. Short-circuit unchanged writes in save_model_cookies and upsert_fans_batch.
CREATE OR REPLACE FUNCTION public.save_model_cookies(
  p_model_id uuid,
  p_cookies jsonb,
  p_fingerprint text,
  p_local_storage jsonb DEFAULT '{}'::jsonb,
  p_user_agent text DEFAULT ''::text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_has_auth_id boolean;
  v_has_sess boolean;
  v_existing_fp text;
  v_has_existing_cookies boolean;
BEGIN
  IF p_model_id IS NULL OR p_fingerprint IS NULL OR length(p_fingerprint) > 128 THEN
    RAISE EXCEPTION 'forbidden' USING errcode = '42501';
  END IF;
  IF p_cookies IS NULL OR jsonb_typeof(p_cookies) <> 'array' OR jsonb_array_length(p_cookies) > 80 THEN
    RAISE EXCEPTION 'forbidden' USING errcode = '42501';
  END IF;
  IF p_local_storage IS NOT NULL AND jsonb_typeof(p_local_storage) <> 'object' THEN
    RAISE EXCEPTION 'forbidden' USING errcode = '42501';
  END IF;
  IF p_user_agent IS NOT NULL AND length(p_user_agent) > 512 THEN
    RAISE EXCEPTION 'forbidden' USING errcode = '42501';
  END IF;
  IF NOT private.can_access_model(p_model_id) THEN
    RAISE EXCEPTION 'forbidden' USING errcode = '42501';
  END IF;

  SELECT
    session_data ->> 'cookies_fp',
    (jsonb_typeof(session_data -> 'cookies') = 'array' AND jsonb_array_length(session_data -> 'cookies') > 0)
  INTO v_existing_fp, v_has_existing_cookies
  FROM public.models
  WHERE id = p_model_id;

  IF v_existing_fp = p_fingerprint AND coalesce(v_has_existing_cookies, false) THEN
    RETURN;
  END IF;

  -- Never allow a logged-out guest session (which has `sess` but no `auth_id`) to overwrite a real session.
  SELECT
    EXISTS (
      SELECT 1
      FROM jsonb_array_elements(p_cookies) c
      WHERE c ->> 'name' = 'auth_id'
        AND coalesce(trim(c ->> 'value'), '') <> ''
        AND trim(c ->> 'value') <> '0'
    ),
    EXISTS (
      SELECT 1
      FROM jsonb_array_elements(p_cookies) c
      WHERE c ->> 'name' = 'sess'
        AND coalesce(trim(c ->> 'value'), '') <> ''
    )
  INTO v_has_auth_id, v_has_sess;

  IF NOT (v_has_auth_id AND v_has_sess) THEN
    RETURN;
  END IF;

  UPDATE public.models
     SET session_data = coalesce(session_data, '{}'::jsonb) || jsonb_build_object(
           'cookies', p_cookies,
           'cookies_fp', p_fingerprint,
           'local_storage', coalesce(p_local_storage, '{}'::jsonb),
           'user_agent', coalesce(p_user_agent, ''),
           'cookies_saved_at', to_jsonb(now())
         )
   WHERE id = p_model_id
     AND coalesce(session_data ->> 'cookies_fp', '') IS DISTINCT FROM p_fingerprint;
END;
$function$;

CREATE OR REPLACE FUNCTION public.upsert_fans_batch(p_model_id uuid, p_items jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_rows integer := 0;
BEGIN
  IF NOT (SELECT private.can_access_model(p_model_id)) THEN
    RAISE EXCEPTION 'not allowed' USING errcode = '42501';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RETURN 0;
  END IF;

  WITH parsed AS (
    SELECT DISTINCT ON (btrim(item ->> 'of_fan_id'))
      btrim(item ->> 'of_fan_id') AS of_fan_id,
      coalesce(btrim(item ->> 'username'), '') AS username,
      nullif(btrim(item ->> 'sub_status'), '') AS sub_status,
      (item ->> 'sub_cost')::numeric(12, 2) AS sub_cost,
      nullif(btrim(item ->> 'sub_duration'), '') AS sub_duration,
      (item ->> 'auto_renewal')::boolean AS auto_renewal,
      (item ->> 'total_spend')::numeric(12, 2) AS total_spend,
      (item ->> 'ppv_total')::numeric(12, 2) AS ppv_total,
      (item ->> 'tip_total')::numeric(12, 2) AS tip_total,
      coalesce((item ->> 'official_spend')::boolean, false) AS official_spend,
      nullif(btrim(item ->> 'last_spend_at'), '')::timestamptz AS last_spend_at,
      (item ->> 'highest_spend')::numeric(12, 2) AS highest_spend,
      item -> 'lists_json' AS lists_json
    FROM jsonb_array_elements(p_items) AS item
    WHERE coalesce(btrim(item ->> 'of_fan_id'), '') <> ''
  )
  INSERT INTO public.fans (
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
  SELECT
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
  FROM parsed
  ON CONFLICT (model_id, of_fan_id) DO UPDATE SET
    username = CASE WHEN excluded.username <> '' THEN excluded.username ELSE public.fans.username END,
    sub_status = coalesce(excluded.sub_status, public.fans.sub_status),
    sub_cost = coalesce(excluded.sub_cost, public.fans.sub_cost),
    sub_duration = coalesce(excluded.sub_duration, public.fans.sub_duration),
    auto_renewal = coalesce(excluded.auto_renewal, public.fans.auto_renewal),
    total_spend = CASE
      WHEN excluded.official_spend THEN greatest(excluded.total_spend, public.fans.total_spend)
      WHEN NOT public.fans.official_spend AND excluded.total_spend > 0 THEN excluded.total_spend
      ELSE public.fans.total_spend
    END,
    ppv_total = CASE WHEN excluded.ppv_total > 0 THEN excluded.ppv_total ELSE public.fans.ppv_total END,
    tip_total = CASE WHEN excluded.tip_total > 0 THEN excluded.tip_total ELSE public.fans.tip_total END,
    official_spend = public.fans.official_spend OR excluded.official_spend,
    last_spend_at = coalesce(excluded.last_spend_at, public.fans.last_spend_at),
    highest_spend = greatest(excluded.highest_spend, public.fans.highest_spend),
    lists_json = CASE
      WHEN excluded.lists_json IS NOT NULL AND excluded.lists_json <> '[]'::jsonb THEN excluded.lists_json
      ELSE public.fans.lists_json
    END,
    updated_at = now()
  WHERE (
    public.fans.username,
    public.fans.sub_status,
    public.fans.sub_cost,
    public.fans.sub_duration,
    public.fans.auto_renewal,
    public.fans.total_spend,
    public.fans.ppv_total,
    public.fans.tip_total,
    public.fans.official_spend,
    public.fans.last_spend_at,
    public.fans.highest_spend,
    public.fans.lists_json
  ) IS DISTINCT FROM (
    CASE WHEN excluded.username <> '' THEN excluded.username ELSE public.fans.username END,
    coalesce(excluded.sub_status, public.fans.sub_status),
    coalesce(excluded.sub_cost, public.fans.sub_cost),
    coalesce(excluded.sub_duration, public.fans.sub_duration),
    coalesce(excluded.auto_renewal, public.fans.auto_renewal),
    CASE
      WHEN excluded.official_spend THEN greatest(excluded.total_spend, public.fans.total_spend)
      WHEN NOT public.fans.official_spend AND excluded.total_spend > 0 THEN excluded.total_spend
      ELSE public.fans.total_spend
    END,
    CASE WHEN excluded.ppv_total > 0 THEN excluded.ppv_total ELSE public.fans.ppv_total END,
    CASE WHEN excluded.tip_total > 0 THEN excluded.tip_total ELSE public.fans.tip_total END,
    public.fans.official_spend OR excluded.official_spend,
    coalesce(excluded.last_spend_at, public.fans.last_spend_at),
    greatest(excluded.highest_spend, public.fans.highest_spend),
    CASE
      WHEN excluded.lists_json IS NOT NULL AND excluded.lists_json <> '[]'::jsonb THEN excluded.lists_json
      ELSE public.fans.lists_json
    END
  );

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END;
$function$;

-- 4. Atomic SECURITY INVOKER batch upsert RPCs (eliminate GET pre-checks in Rust).
CREATE OR REPLACE FUNCTION public.upsert_model_transactions_batch(
  p_model_id uuid,
  p_items jsonb
)
RETURNS TABLE(of_transaction_id text)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO ''
AS $$
BEGIN
  IF p_model_id IS NULL OR p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH parsed AS (
    SELECT DISTINCT ON (btrim(item ->> 'of_transaction_id'))
      btrim(item ->> 'of_transaction_id') AS tx_id,
      nullif(btrim(item ->> 'of_fan_id'), '') AS of_fan_id,
      coalesce(item ->> 'fan_username', '') AS fan_username,
      item ->> 'type' AS tx_type,
      coalesce((item ->> 'gross_amount')::numeric(12, 2), 0) AS gross_amount,
      coalesce((item ->> 'net_amount')::numeric(12, 2), 0) AS net_amount,
      coalesce(nullif(btrim(item ->> 'created_at'), '')::timestamptz, now()) AS created_at
    FROM jsonb_array_elements(p_items) AS item
    WHERE coalesce(btrim(item ->> 'of_transaction_id'), '') <> ''
  ),
  upserted AS (
    INSERT INTO public.model_transactions AS mt (
      of_transaction_id,
      model_id,
      of_fan_id,
      fan_username,
      type,
      gross_amount,
      net_amount,
      created_at
    )
    SELECT
      parsed.tx_id,
      p_model_id,
      parsed.of_fan_id,
      parsed.fan_username,
      parsed.tx_type,
      parsed.gross_amount,
      parsed.net_amount,
      parsed.created_at
    FROM parsed
    ON CONFLICT (of_transaction_id) DO UPDATE SET
      model_id = excluded.model_id,
      of_fan_id = excluded.of_fan_id,
      fan_username = excluded.fan_username,
      type = excluded.type,
      gross_amount = excluded.gross_amount,
      net_amount = excluded.net_amount,
      created_at = excluded.created_at
    WHERE (
      mt.model_id,
      mt.of_fan_id,
      mt.fan_username,
      mt.type,
      mt.gross_amount,
      mt.net_amount,
      mt.created_at
    ) IS DISTINCT FROM (
      excluded.model_id,
      excluded.of_fan_id,
      excluded.fan_username,
      excluded.type,
      excluded.gross_amount,
      excluded.net_amount,
      excluded.created_at
    )
    RETURNING mt.of_transaction_id, (xmax = 0) AS was_insert
  )
  SELECT u.of_transaction_id
  FROM upserted u
  WHERE u.was_insert
    AND u.of_transaction_id NOT LIKE 'chart:%';
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_model_transactions_batch(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_model_transactions_batch(uuid, jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.upsert_ppv_timeline_batch(
  p_model_id uuid,
  p_items jsonb
)
RETURNS TABLE(of_message_id text, existed boolean, prev_purchased boolean)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO ''
AS $$
BEGIN
  IF p_model_id IS NULL OR p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH parsed AS (
    SELECT DISTINCT ON (btrim(item ->> 'of_message_id'))
      btrim(item ->> 'of_fan_id') AS of_fan_id,
      btrim(item ->> 'of_message_id') AS msg_id,
      coalesce((item ->> 'price')::numeric(12, 2), 0) AS price,
      coalesce((item ->> 'purchased')::boolean, false) AS purchased,
      coalesce(nullif(btrim(item ->> 'created_at'), '')::timestamptz, now()) AS created_at
    FROM jsonb_array_elements(p_items) AS item
    WHERE coalesce(btrim(item ->> 'of_message_id'), '') <> ''
  ),
  existing AS (
    SELECT pt.of_message_id, pt.purchased
    FROM public.ppv_timeline pt
    WHERE pt.model_id = p_model_id
      AND pt.of_message_id IN (SELECT msg_id FROM parsed)
  ),
  do_upsert AS (
    INSERT INTO public.ppv_timeline AS pt (
      model_id,
      of_fan_id,
      of_message_id,
      price,
      purchased,
      created_at
    )
    SELECT
      p_model_id,
      p.of_fan_id,
      p.msg_id,
      p.price,
      coalesce(e.purchased, false) OR p.purchased,
      p.created_at
    FROM parsed p
    LEFT JOIN existing e ON e.of_message_id = p.msg_id
    ON CONFLICT (model_id, of_message_id) DO UPDATE SET
      of_fan_id = excluded.of_fan_id,
      price = excluded.price,
      purchased = pt.purchased OR excluded.purchased,
      created_at = excluded.created_at
    WHERE (
      pt.of_fan_id,
      pt.price,
      pt.purchased,
      pt.created_at
    ) IS DISTINCT FROM (
      excluded.of_fan_id,
      excluded.price,
      pt.purchased OR excluded.purchased,
      excluded.created_at
    )
    RETURNING pt.of_message_id
  )
  SELECT
    p.msg_id AS of_message_id,
    (e.of_message_id IS NOT NULL) AS existed,
    coalesce(e.purchased, false) AS prev_purchased
  FROM parsed p
  LEFT JOIN existing e ON e.of_message_id = p.msg_id;
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_ppv_timeline_batch(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_ppv_timeline_batch(uuid, jsonb) TO authenticated;

-- 5. Aggregation RPCs (all SECURITY INVOKER so RLS applies natively).

-- 5a. Creator Reports aggregates (current + previous KPIs, trend buckets, per-model totals).
CREATE OR REPLACE FUNCTION public.get_creator_report_aggregates(
  p_cur_from timestamptz,
  p_cur_to timestamptz,
  p_prev_from timestamptz,
  p_prev_to timestamptz,
  p_tz text,
  p_granularity text DEFAULT NULL,
  p_model_ids uuid[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO ''
AS $$
  WITH tz AS (
    SELECT private.normalize_tz(p_tz) AS v_tz
  ),
  bounds AS (
    SELECT
      tz.v_tz,
      CASE
        WHEN p_cur_from IS NULL OR p_prev_from IS NULL THEN p_cur_from
        ELSE LEAST(p_cur_from, p_prev_from)
      END AS min_from,
      GREATEST(p_cur_to, coalesce(p_prev_to, p_cur_to)) AS max_to,
      ((now() AT TIME ZONE tz.v_tz) - interval '5 hours')::date AS op_today
    FROM tz
  ),
  raw_tx AS (
    SELECT
      t.model_id,
      t.of_transaction_id,
      t.type,
      t.gross_amount,
      t.net_amount,
      t.created_at,
      ((t.created_at AT TIME ZONE b.v_tz) - interval '5 hours')::date AS op_day,
      (t.of_transaction_id LIKE 'chart:%') AS is_chart
    FROM public.model_transactions t
    CROSS JOIN bounds b
    WHERE t.created_at <> '1970-01-01T00:00:00Z'::timestamptz
      AND (b.min_from IS NULL OR t.created_at >= b.min_from)
      AND t.created_at < b.max_to
      AND (p_model_ids IS NULL OR t.model_id = ANY(p_model_ids))
  ),
  real_stats AS (
    SELECT
      model_id,
      min(created_at) AS earliest_real_at
    FROM raw_tx
    WHERE NOT is_chart
    GROUP BY model_id
  ),
  real_days AS (
    SELECT DISTINCT model_id, type, op_day
    FROM raw_tx
    WHERE NOT is_chart
  ),
  effective_tx AS (
    SELECT r.*
    FROM raw_tx r
    CROSS JOIN bounds b
    LEFT JOIN real_stats rs ON rs.model_id = r.model_id
    LEFT JOIN real_days rd
      ON rd.model_id = r.model_id
     AND rd.type = r.type
     AND rd.op_day = r.op_day
    WHERE NOT r.is_chart
       OR (
         r.op_day < b.op_today - 1
         AND rd.model_id IS NULL
         AND (rs.earliest_real_at IS NULL OR r.created_at < rs.earliest_real_at - interval '24 hours')
       )
  ),
  cur_tx AS (
    SELECT * FROM effective_tx
    WHERE (p_cur_from IS NULL OR created_at >= p_cur_from)
      AND created_at < p_cur_to
  ),
  prev_tx AS (
    SELECT * FROM effective_tx
    WHERE p_prev_from IS NOT NULL
      AND p_prev_to IS NOT NULL
      AND created_at >= p_prev_from
      AND created_at < p_prev_to
  ),
  gran AS (
    SELECT
      CASE
        WHEN p_granularity IN ('hour', 'day', 'month') THEN p_granularity
        WHEN count(*) = 0 THEN 'month'
        WHEN count(DISTINCT op_day) <= 1
          OR (extract(epoch FROM (max(created_at) - min(created_at))) / 3600.0) <= 36 THEN 'hour'
        WHEN (extract(epoch FROM (max(created_at) - min(created_at))) / 3600.0) <= (60 * 24) THEN 'day'
        ELSE 'month'
      END AS effective_granularity
    FROM cur_tx
  )
  SELECT jsonb_build_object(
    'granularity', (SELECT effective_granularity FROM gran),
    'current', (
      SELECT jsonb_build_object(
        'gross_total', coalesce(round(sum(gross_amount), 2), 0),
        'net_total', coalesce(round(sum(net_amount), 2), 0),
        'gross_sub', coalesce(round(sum(gross_amount) FILTER (WHERE type = 'sub'), 2), 0),
        'net_sub', coalesce(round(sum(net_amount) FILTER (WHERE type = 'sub'), 2), 0),
        'gross_msg', coalesce(round(sum(gross_amount) FILTER (WHERE type = 'message'), 2), 0),
        'net_msg', coalesce(round(sum(net_amount) FILTER (WHERE type = 'message'), 2), 0),
        'gross_tip', coalesce(round(sum(gross_amount) FILTER (WHERE type = 'tip'), 2), 0),
        'net_tip', coalesce(round(sum(net_amount) FILTER (WHERE type = 'tip'), 2), 0)
      ) FROM cur_tx
    ),
    'previous', CASE WHEN p_prev_from IS NULL OR p_prev_to IS NULL THEN NULL ELSE (
      SELECT jsonb_build_object(
        'gross_total', coalesce(round(sum(gross_amount), 2), 0),
        'net_total', coalesce(round(sum(net_amount), 2), 0),
        'gross_sub', coalesce(round(sum(gross_amount) FILTER (WHERE type = 'sub'), 2), 0),
        'net_sub', coalesce(round(sum(net_amount) FILTER (WHERE type = 'sub'), 2), 0),
        'gross_msg', coalesce(round(sum(gross_amount) FILTER (WHERE type = 'message'), 2), 0),
        'net_msg', coalesce(round(sum(net_amount) FILTER (WHERE type = 'message'), 2), 0),
        'gross_tip', coalesce(round(sum(gross_amount) FILTER (WHERE type = 'tip'), 2), 0),
        'net_tip', coalesce(round(sum(net_amount) FILTER (WHERE type = 'tip'), 2), 0)
      ) FROM prev_tx
    ) END,
    'trends', coalesce((
      SELECT jsonb_agg(row_to_json(tr) ORDER BY tr.bucket_key)
      FROM (
        SELECT
          CASE g.effective_granularity
            WHEN 'hour' THEN to_char(c.created_at AT TIME ZONE b.v_tz, 'YYYY-MM-DD"T"HH24')
            WHEN 'day' THEN to_char(c.op_day, 'YYYY-MM-DD')
            ELSE to_char(c.op_day, 'YYYY-MM')
          END AS bucket_key,
          coalesce(round(sum(c.gross_amount), 2), 0) AS gross,
          coalesce(round(sum(c.net_amount), 2), 0) AS net
        FROM cur_tx c
        CROSS JOIN bounds b
        CROSS JOIN gran g
        GROUP BY 1
      ) tr
    ), '[]'::jsonb),
    'by_model', coalesce((
      SELECT jsonb_agg(row_to_json(pm))
      FROM (
        SELECT
          model_id,
          coalesce(round(sum(gross_amount), 2), 0) AS gross_total,
          coalesce(round(sum(net_amount), 2), 0) AS net_total,
          coalesce(round(sum(gross_amount) FILTER (WHERE type = 'message'), 2), 0) AS gross_msg,
          coalesce(round(sum(net_amount) FILTER (WHERE type = 'message'), 2), 0) AS net_msg
        FROM cur_tx
        GROUP BY model_id
      ) pm
    ), '[]'::jsonb)
  );
$$;

REVOKE ALL ON FUNCTION public.get_creator_report_aggregates(timestamptz, timestamptz, timestamptz, timestamptz, text, text, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_creator_report_aggregates(timestamptz, timestamptz, timestamptz, timestamptz, text, text, uuid[]) TO authenticated;

-- 5b. Dashboard revenue + channel buckets (calendar days, merges real model_transactions + unmatched sales).
CREATE OR REPLACE FUNCTION public.get_dashboard_revenue_channels(
  p_from timestamptz,
  p_to timestamptz,
  p_tz text,
  p_hourly boolean DEFAULT false,
  p_model_ids uuid[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO ''
AS $$
  WITH bounds AS (
    SELECT
      private.normalize_tz(p_tz) AS v_tz,
      (now() AT TIME ZONE private.normalize_tz(p_tz))::date AS today_date,
      ((now() AT TIME ZONE private.normalize_tz(p_tz))::date - 1) AS yesterday_date,
      (timestamp '2026-11-27 00:00:00' AT TIME ZONE private.normalize_tz(p_tz)) AS chatter_min
  ),
  raw_tx AS (
    SELECT
      t.model_id,
      t.of_transaction_id,
      regexp_replace(btrim(coalesce(t.of_fan_id, '')), '^[uU]', '') AS fan_id,
      t.type,
      round(coalesce(t.gross_amount, 0), 2) AS gross_amount,
      round(coalesce(t.net_amount, 0), 2) AS net_amount,
      t.created_at,
      (t.created_at AT TIME ZONE b.v_tz)::date AS cal_day,
      to_char(t.created_at AT TIME ZONE b.v_tz, 'YYYY-MM-DD') AS day_key,
      to_char(t.created_at AT TIME ZONE b.v_tz, 'YYYY-MM-DD-HH24') AS hour_key,
      (t.of_transaction_id LIKE 'chart:%') AS is_chart
    FROM public.model_transactions t
    CROSS JOIN bounds b
    WHERE t.created_at >= p_from
      AND t.created_at < p_to
      AND (p_model_ids IS NULL OR t.model_id = ANY(p_model_ids))
  ),
  real_days AS (
    SELECT DISTINCT model_id, type, day_key
    FROM raw_tx
    WHERE NOT is_chart
  ),
  chart_tx AS (
    SELECT r.*
    FROM raw_tx r
    CROSS JOIN bounds b
    LEFT JOIN real_days rd
      ON rd.model_id = r.model_id
     AND rd.type = r.type
     AND rd.day_key = r.day_key
    WHERE r.is_chart
      AND NOT coalesce(p_hourly, false)
      AND r.cal_day <> b.today_date
      AND r.cal_day <> b.yesterday_date
      AND rd.model_id IS NULL
  ),
  chart_days AS (
    SELECT DISTINCT model_id, type, day_key
    FROM chart_tx
  ),
  real_tx AS (
    SELECT * FROM raw_tx WHERE NOT is_chart
  ),
  raw_sales AS (
    SELECT
      s.id,
      s.model_id,
      regexp_replace(btrim(coalesce(s.fan_platform_id, '')), '^[uU]', '') AS fan_id,
      CASE WHEN lower(s.category) = 'message' THEN 'ppv' ELSE lower(s.category) END AS category,
      CASE WHEN lower(s.category) = 'tip' THEN 'tip' ELSE 'message' END AS tx_type,
      nullif(btrim(coalesce(s.source_id, '')), '') AS source_id,
      round(coalesce(s.amount_gross, 0), 2) AS gross_amount,
      round(coalesce(s.amount_net, 0), 2) AS net_amount,
      s.recorded_at,
      to_char(s.recorded_at AT TIME ZONE b.v_tz, 'YYYY-MM-DD') AS day_key,
      to_char(s.recorded_at AT TIME ZONE b.v_tz, 'YYYY-MM-DD-HH24') AS hour_key
    FROM public.sales s
    CROSS JOIN bounds b
    WHERE s.category IN ('ppv', 'message', 'tip')
      AND s.amount_gross > 0
      AND s.recorded_at >= greatest(p_from, b.chatter_min)
      AND s.recorded_at < p_to
      AND (p_model_ids IS NULL OR s.model_id = ANY(p_model_ids))
  ),
  dedup_sales_by_source AS (
    SELECT rs.*
    FROM (
      SELECT s.*,
        row_number() OVER (
          PARTITION BY coalesce(s.source_id, s.id::text)
          ORDER BY s.recorded_at ASC, s.id ASC
        ) AS rn
      FROM raw_sales s
    ) rs
    WHERE rs.rn = 1
  ),
  dedup_sales AS (
    SELECT s.*
    FROM dedup_sales_by_source s
    WHERE NOT EXISTS (
      SELECT 1
      FROM dedup_sales_by_source p
      WHERE p.model_id = s.model_id
        AND p.category = s.category
        AND abs(p.gross_amount - s.gross_amount) <= 0.01
        AND (s.fan_id = '' OR p.fan_id = '' OR s.fan_id = p.fan_id)
        AND (p.recorded_at < s.recorded_at OR (p.recorded_at = s.recorded_at AND p.id < s.id))
        AND (s.recorded_at - p.recorded_at) < CASE WHEN s.category = 'ppv' THEN interval '5 minutes' ELSE interval '2 minutes' END
    )
  ),
  -- 1-to-1 greedy-equivalent match between sales and real_tx within 30 minutes.
  matched_sales AS (
    SELECT DISTINCT ON (s.id)
      s.id AS sale_id,
      r.of_transaction_id
    FROM dedup_sales s
    JOIN real_tx r
      ON r.type IN ('message', 'tip')
     AND r.model_id = s.model_id
     AND r.type = s.tx_type
     AND abs(r.gross_amount - s.gross_amount) < 0.02
     AND (s.fan_id = '' OR r.fan_id = '' OR s.fan_id = r.fan_id)
     AND abs(extract(epoch FROM (r.created_at - s.recorded_at))) <= 1800
    ORDER BY s.id, abs(extract(epoch FROM (r.created_at - s.recorded_at))) ASC, r.of_transaction_id ASC
  ),
  -- Keep only one sale matched to each real_tx so a second identical sale isn't dropped.
  consumed_sales AS (
    SELECT sale_id
    FROM (
      SELECT sale_id,
        row_number() OVER (PARTITION BY of_transaction_id ORDER BY sale_id) AS tx_rn
      FROM matched_sales
    ) x
    WHERE tx_rn = 1
  ),
  unmatched_sales AS (
    SELECT
      s.tx_type AS type,
      s.gross_amount,
      s.net_amount,
      s.day_key,
      CASE WHEN coalesce(p_hourly, false) THEN s.hour_key ELSE s.day_key END AS slot_key
    FROM dedup_sales s
    LEFT JOIN consumed_sales cs ON cs.sale_id = s.id
    LEFT JOIN chart_days cd
      ON cd.model_id = s.model_id
     AND cd.type = s.tx_type
     AND cd.day_key = s.day_key
    WHERE cs.sale_id IS NULL
      AND cd.model_id IS NULL
  ),
  combined AS (
    SELECT
      type,
      gross_amount,
      net_amount,
      day_key,
      CASE WHEN coalesce(p_hourly, false) THEN hour_key ELSE day_key END AS slot_key
    FROM real_tx
    WHERE gross_amount > 0 OR net_amount > 0
    UNION ALL
    SELECT
      type,
      gross_amount,
      net_amount,
      day_key,
      day_key AS slot_key
    FROM chart_tx
    WHERE gross_amount > 0 OR net_amount > 0
    UNION ALL
    SELECT
      type,
      gross_amount,
      net_amount,
      day_key,
      slot_key
    FROM unmatched_sales
    WHERE gross_amount > 0 OR net_amount > 0
  )
  SELECT jsonb_build_object(
    'daily', coalesce((
      SELECT jsonb_agg(row_to_json(d) ORDER BY d.day_key)
      FROM (
        SELECT
          day_key,
          coalesce(round(sum(gross_amount), 2), 0) AS gross,
          coalesce(round(sum(net_amount), 2), 0) AS net
        FROM combined
        GROUP BY day_key
      ) d
    ), '[]'::jsonb),
    'slots', coalesce((
      SELECT jsonb_agg(row_to_json(sl) ORDER BY sl.slot_key)
      FROM (
        SELECT
          slot_key,
          coalesce(round(sum(gross_amount) FILTER (WHERE type = 'sub'), 2), 0) AS subs_gross,
          coalesce(round(sum(net_amount) FILTER (WHERE type = 'sub'), 2), 0) AS subs_net,
          coalesce(round(sum(gross_amount) FILTER (WHERE type = 'tip'), 2), 0) AS tips_gross,
          coalesce(round(sum(net_amount) FILTER (WHERE type = 'tip'), 2), 0) AS tips_net,
          coalesce(round(sum(gross_amount) FILTER (WHERE type = 'post'), 2), 0) AS posts_gross,
          coalesce(round(sum(net_amount) FILTER (WHERE type = 'post'), 2), 0) AS posts_net,
          coalesce(round(sum(gross_amount) FILTER (WHERE type = 'message'), 2), 0) AS ppv_gross,
          coalesce(round(sum(net_amount) FILTER (WHERE type = 'message'), 2), 0) AS ppv_net
        FROM combined
        GROUP BY slot_key
      ) sl
    ), '[]'::jsonb)
  );
$$;

REVOKE ALL ON FUNCTION public.get_dashboard_revenue_channels(timestamptz, timestamptz, text, boolean, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_dashboard_revenue_channels(timestamptz, timestamptz, text, boolean, uuid[]) TO authenticated;

-- 5c. Dropper Reports exact shift counts + fan arrival chart buckets.
CREATE OR REPLACE FUNCTION public.get_dropper_activity_counts(
  p_from timestamptz,
  p_to timestamptz,
  p_tz text,
  p_granularity text,
  p_shifts jsonb,
  p_assignments jsonb,
  p_people_ids uuid[]
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO ''
AS $$
  WITH tz AS (
    SELECT private.normalize_tz(p_tz) AS v_tz
  ),
  shifts_in AS (
    SELECT
      x.shift_id,
      x.dropper_user_id,
      x.model_id,
      x.start_ts,
      x.end_ts,
      x.slot_start_ts,
      x.slot_end_ts,
      x.fan_slot_start_ts,
      x.fan_slot_end_ts
    FROM jsonb_to_recordset(coalesce(p_shifts, '[]'::jsonb)) AS x(
      shift_id uuid,
      dropper_user_id uuid,
      model_id uuid,
      start_ts timestamptz,
      end_ts timestamptz,
      slot_start_ts timestamptz,
      slot_end_ts timestamptz,
      fan_slot_start_ts timestamptz,
      fan_slot_end_ts timestamptz
    )
    WHERE x.shift_id IS NOT NULL
      AND x.dropper_user_id IS NOT NULL
      AND x.model_id IS NOT NULL
      AND x.start_ts IS NOT NULL
      AND x.end_ts IS NOT NULL
  ),
  assignments_in AS (
    SELECT DISTINCT x.user_id, x.model_id
    FROM jsonb_to_recordset(coalesce(p_assignments, '[]'::jsonb)) AS x(
      user_id uuid,
      model_id uuid
    )
    WHERE x.user_id IS NOT NULL AND x.model_id IS NOT NULL
  ),
  assignment_counts AS (
    SELECT user_id, count(*) AS cnt, min(model_id::text)::uuid AS only_model_id
    FROM assignments_in
    GROUP BY user_id
  ),
  model_assigned_counts AS (
    SELECT model_id, count(*) AS cnt
    FROM assignments_in
    GROUP BY model_id
  ),
  raw_posts AS (
    SELECT p.id, p.model_id, p.author_user_id, p.created_at
    FROM public.publications p
    WHERE p.created_at >= p_from
      AND p.created_at < p_to
  ),
  post_authors AS (
    -- Confirmed author present in p_people_ids.
    SELECT rp.id, rp.model_id, rp.created_at, rp.author_user_id AS dropper_user_id
    FROM raw_posts rp
    WHERE rp.author_user_id IS NOT NULL
      AND rp.author_user_id = ANY(coalesce(p_people_ids, '{}'::uuid[]))
    UNION ALL
    -- Fallback when author_user_id is null or not in p_people_ids: mirror droppersForPublication().
    SELECT rp.id, rp.model_id, rp.created_at, a.user_id AS dropper_user_id
    FROM raw_posts rp
    CROSS JOIN tz
    JOIN assignments_in a ON a.model_id = rp.model_id
    LEFT JOIN model_assigned_counts mac ON mac.model_id = rp.model_id
    WHERE (rp.author_user_id IS NULL OR NOT (rp.author_user_id = ANY(coalesce(p_people_ids, '{}'::uuid[]))))
      AND (
        -- 1. Actual shift active at publication time.
        EXISTS (
          SELECT 1 FROM shifts_in s
          WHERE s.dropper_user_id = a.user_id
            AND rp.created_at >= s.start_ts - interval '60 seconds'
            AND rp.created_at <= s.end_ts + interval '60 seconds'
        )
        -- 2. Or nobody in actual shift, and this dropper is on a scheduled slot.
        OR (
          NOT EXISTS (
            SELECT 1
            FROM assignments_in a2
            JOIN shifts_in s2 ON s2.dropper_user_id = a2.user_id
            WHERE a2.model_id = rp.model_id
              AND rp.created_at >= s2.start_ts - interval '60 seconds'
              AND rp.created_at <= s2.end_ts + interval '60 seconds'
          )
          AND EXISTS (
            SELECT 1
            FROM public.schedules sc
            CROSS JOIN generate_series(-1, 1) AS d(n)
            WHERE sc.user_id = a.user_id
              AND sc.start_time <> sc.end_time
              AND sc.day_of_week = ((extract(dow FROM ((rp.created_at AT TIME ZONE tz.v_tz)::date + d.n))::int + 6) % 7)
              AND rp.created_at >= ((((rp.created_at AT TIME ZONE tz.v_tz)::date + d.n) + sc.start_time) AT TIME ZONE tz.v_tz)
              AND rp.created_at < ((((rp.created_at AT TIME ZONE tz.v_tz)::date + d.n + CASE WHEN sc.end_time <= sc.start_time THEN 1 ELSE 0 END) + sc.end_time) AT TIME ZONE tz.v_tz)
          )
        )
        -- 3. Or nobody in actual shift or scheduled slot, and only 1 dropper is assigned to this model.
        OR (
          coalesce(mac.cnt, 0) = 1
          AND NOT EXISTS (
            SELECT 1
            FROM assignments_in a2
            JOIN shifts_in s2 ON s2.dropper_user_id = a2.user_id
            WHERE a2.model_id = rp.model_id
              AND rp.created_at >= s2.start_ts - interval '60 seconds'
              AND rp.created_at <= s2.end_ts + interval '60 seconds'
          )
          AND NOT EXISTS (
            SELECT 1
            FROM assignments_in a2
            JOIN public.schedules sc2 ON sc2.user_id = a2.user_id
            CROSS JOIN generate_series(-1, 1) AS d2(n)
            WHERE a2.model_id = rp.model_id
              AND sc2.start_time <> sc2.end_time
              AND sc2.day_of_week = ((extract(dow FROM ((rp.created_at AT TIME ZONE tz.v_tz)::date + d2.n))::int + 6) % 7)
              AND rp.created_at >= ((((rp.created_at AT TIME ZONE tz.v_tz)::date + d2.n) + sc2.start_time) AT TIME ZONE tz.v_tz)
              AND rp.created_at < ((((rp.created_at AT TIME ZONE tz.v_tz)::date + d2.n + CASE WHEN sc2.end_time <= sc2.start_time THEN 1 ELSE 0 END) + sc2.end_time) AT TIME ZONE tz.v_tz)
          )
        )
      )
  ),
  post_targets AS (
    SELECT
      pa.dropper_user_id,
      coalesce(direct_match.model_id, sched_match.model_id) AS model_id,
      coalesce(direct_match.shift_id, sched_match.shift_id) AS shift_id
    FROM post_authors pa
    LEFT JOIN assignment_counts ac ON ac.user_id = pa.dropper_user_id
    LEFT JOIN LATERAL (
      SELECT s.shift_id, s.model_id
      FROM shifts_in s
      WHERE s.dropper_user_id = pa.dropper_user_id
        AND s.model_id = CASE
          WHEN EXISTS (SELECT 1 FROM assignments_in ai WHERE ai.user_id = pa.dropper_user_id AND ai.model_id = pa.model_id) THEN pa.model_id
          WHEN ac.cnt = 1 THEN ac.only_model_id
          ELSE pa.model_id
        END
        AND pa.created_at >= s.start_ts - interval '60 seconds'
        AND pa.created_at <= s.end_ts + interval '60 seconds'
      ORDER BY s.start_ts DESC
      LIMIT 1
    ) direct_match ON true
    LEFT JOIN LATERAL (
      SELECT s.shift_id, s.model_id
      FROM shifts_in s
      WHERE direct_match.shift_id IS NULL
        AND s.dropper_user_id = pa.dropper_user_id
        AND s.model_id = CASE
          WHEN EXISTS (SELECT 1 FROM assignments_in ai WHERE ai.user_id = pa.dropper_user_id AND ai.model_id = pa.model_id) THEN pa.model_id
          WHEN ac.cnt = 1 THEN ac.only_model_id
          ELSE pa.model_id
        END
        AND s.slot_start_ts IS NOT NULL
        AND s.slot_end_ts IS NOT NULL
        AND pa.created_at >= s.slot_start_ts
        AND pa.created_at <= greatest(s.slot_end_ts, s.end_ts) + interval '60 seconds'
      ORDER BY s.start_ts ASC
      LIMIT 1
    ) sched_match ON true
    WHERE direct_match.shift_id IS NOT NULL OR sched_match.shift_id IS NOT NULL
  ),
  raw_fans AS (
    SELECT f.model_id, f.arrived_at
    FROM public.fan_arrivals f
    WHERE f.arrived_at >= p_from
      AND f.arrived_at < p_to
  ),
  fan_targets AS (
    SELECT
      a.user_id AS dropper_user_id,
      rf.model_id,
      rf.arrived_at,
      coalesce(direct_match.shift_id, grace_match.shift_id) AS shift_id
    FROM raw_fans rf
    JOIN assignments_in a ON a.model_id = rf.model_id
    LEFT JOIN LATERAL (
      SELECT s.shift_id
      FROM shifts_in s
      WHERE s.dropper_user_id = a.user_id
        AND s.model_id = rf.model_id
        AND rf.arrived_at >= s.start_ts - interval '60 seconds'
        AND rf.arrived_at <= s.end_ts + interval '60 seconds'
      ORDER BY s.start_ts DESC
      LIMIT 1
    ) direct_match ON true
    LEFT JOIN LATERAL (
      SELECT s.shift_id
      FROM shifts_in s
      WHERE direct_match.shift_id IS NULL
        AND s.dropper_user_id = a.user_id
        AND s.model_id = rf.model_id
        AND s.fan_slot_start_ts IS NOT NULL
        AND s.fan_slot_end_ts IS NOT NULL
        AND rf.arrived_at >= s.fan_slot_start_ts
        AND rf.arrived_at < s.fan_slot_end_ts
      ORDER BY s.start_ts ASC
      LIMIT 1
    ) grace_match ON true
    WHERE direct_match.shift_id IS NOT NULL OR grace_match.shift_id IS NOT NULL
  ),
  fan_gran AS (
    SELECT
      CASE
        WHEN p_granularity IN ('hour', 'day', 'month') THEN p_granularity
        WHEN count(*) = 0 THEN 'month'
        WHEN count(DISTINCT ((ft.arrived_at AT TIME ZONE tz.v_tz) - interval '5 hours')::date) <= 1
          OR (extract(epoch FROM (max(ft.arrived_at) - min(ft.arrived_at))) / 3600.0) <= 36 THEN 'hour'
        WHEN (extract(epoch FROM (max(ft.arrived_at) - min(ft.arrived_at))) / 3600.0) <= (60 * 24) THEN 'day'
        ELSE 'month'
      END AS effective_granularity
    FROM fan_targets ft
    CROSS JOIN tz
  )
  SELECT jsonb_build_object(
    'granularity', (SELECT effective_granularity FROM fan_gran),
    'post_counts', coalesce((
      SELECT jsonb_agg(row_to_json(pc))
      FROM (
        SELECT shift_id, model_id, dropper_user_id, count(*)::integer AS cnt
        FROM post_targets
        GROUP BY shift_id, model_id, dropper_user_id
      ) pc
    ), '[]'::jsonb),
    'fan_counts', coalesce((
      SELECT jsonb_agg(row_to_json(fc))
      FROM (
        SELECT shift_id, model_id, dropper_user_id, count(*)::integer AS cnt
        FROM fan_targets
        GROUP BY shift_id, model_id, dropper_user_id
      ) fc
    ), '[]'::jsonb),
    'fan_buckets', coalesce((
      SELECT jsonb_agg(row_to_json(fb))
      FROM (
        SELECT
          ft.dropper_user_id,
          CASE fg.effective_granularity
            WHEN 'hour' THEN to_char(ft.arrived_at AT TIME ZONE tz.v_tz, 'YYYY-MM-DD"T"HH24')
            WHEN 'day' THEN to_char(((ft.arrived_at AT TIME ZONE tz.v_tz) - interval '5 hours')::date, 'YYYY-MM-DD')
            ELSE to_char(((ft.arrived_at AT TIME ZONE tz.v_tz) - interval '5 hours')::date, 'YYYY-MM')
          END AS bucket_key,
          count(*)::integer AS cnt
        FROM fan_targets ft
        CROSS JOIN tz
        CROSS JOIN fan_gran fg
        GROUP BY 1, 2
      ) fb
    ), '[]'::jsonb)
  );
$$;

REVOKE ALL ON FUNCTION public.get_dropper_activity_counts(timestamptz, timestamptz, text, text, jsonb, jsonb, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_dropper_activity_counts(timestamptz, timestamptz, text, text, jsonb, jsonb, uuid[]) TO authenticated;

-- 6. Consolidate 8 duplicate permissive SELECT RLS policies (exact same effective permissions).

-- 6a. Redundant SELECT policies covered by *_select_members (is_active_member() is strict superset).
DROP POLICY IF EXISTS dropper_shift_reports_select ON public.dropper_shift_reports;
DROP POLICY IF EXISTS assignments_select ON public.model_assignments;
DROP POLICY IF EXISTS sales_select ON public.sales;
DROP POLICY IF EXISTS schedules_select ON public.schedules;

-- 6b. Split cmd=ALL policies into INSERT/UPDATE/DELETE so SELECT is evaluated once.
DROP POLICY IF EXISTS dismissed_dropper_shifts_owner_write ON public.dismissed_dropper_shifts;
CREATE POLICY dismissed_dropper_shifts_owner_insert ON public.dismissed_dropper_shifts
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT private.is_owner()));
CREATE POLICY dismissed_dropper_shifts_owner_update ON public.dismissed_dropper_shifts
  FOR UPDATE TO authenticated
  USING ((SELECT private.is_owner()))
  WITH CHECK ((SELECT private.is_owner()));
CREATE POLICY dismissed_dropper_shifts_owner_delete ON public.dismissed_dropper_shifts
  FOR DELETE TO authenticated
  USING ((SELECT private.is_owner()));

DROP POLICY IF EXISTS fan_arrivals_access ON public.fan_arrivals;
CREATE POLICY fan_arrivals_insert ON public.fan_arrivals
  FOR INSERT TO authenticated
  WITH CHECK (((SELECT private.is_manager()) OR (model_id = ANY (coalesce((SELECT private.my_assigned_model_ids()), '{}'::uuid[])))));
CREATE POLICY fan_arrivals_update ON public.fan_arrivals
  FOR UPDATE TO authenticated
  USING (((SELECT private.is_manager()) OR (model_id = ANY (coalesce((SELECT private.my_assigned_model_ids()), '{}'::uuid[])))))
  WITH CHECK (((SELECT private.is_manager()) OR (model_id = ANY (coalesce((SELECT private.my_assigned_model_ids()), '{}'::uuid[])))));
CREATE POLICY fan_arrivals_delete ON public.fan_arrivals
  FOR DELETE TO authenticated
  USING (((SELECT private.is_manager()) OR (model_id = ANY (coalesce((SELECT private.my_assigned_model_ids()), '{}'::uuid[])))));

DROP POLICY IF EXISTS model_transactions_access ON public.model_transactions;
CREATE POLICY model_transactions_insert ON public.model_transactions
  FOR INSERT TO authenticated
  WITH CHECK (((SELECT private.is_manager()) OR (model_id = ANY (coalesce((SELECT private.my_assigned_model_ids()), '{}'::uuid[])))));
CREATE POLICY model_transactions_update ON public.model_transactions
  FOR UPDATE TO authenticated
  USING (((SELECT private.is_manager()) OR (model_id = ANY (coalesce((SELECT private.my_assigned_model_ids()), '{}'::uuid[])))))
  WITH CHECK (((SELECT private.is_manager()) OR (model_id = ANY (coalesce((SELECT private.my_assigned_model_ids()), '{}'::uuid[])))));
CREATE POLICY model_transactions_delete ON public.model_transactions
  FOR DELETE TO authenticated
  USING (((SELECT private.is_manager()) OR (model_id = ANY (coalesce((SELECT private.my_assigned_model_ids()), '{}'::uuid[])))));

DROP POLICY IF EXISTS publications_access ON public.publications;
CREATE POLICY publications_insert ON public.publications
  FOR INSERT TO authenticated
  WITH CHECK (((SELECT private.is_manager()) OR (model_id = ANY (coalesce((SELECT private.my_assigned_model_ids()), '{}'::uuid[])))));
CREATE POLICY publications_update ON public.publications
  FOR UPDATE TO authenticated
  USING (((SELECT private.is_manager()) OR (model_id = ANY (coalesce((SELECT private.my_assigned_model_ids()), '{}'::uuid[])))))
  WITH CHECK (((SELECT private.is_manager()) OR (model_id = ANY (coalesce((SELECT private.my_assigned_model_ids()), '{}'::uuid[])))));
CREATE POLICY publications_delete ON public.publications
  FOR DELETE TO authenticated
  USING (((SELECT private.is_manager()) OR (model_id = ANY (coalesce((SELECT private.my_assigned_model_ids()), '{}'::uuid[])))));

-- 7. Add 8 missing foreign key indexes.
CREATE INDEX IF NOT EXISTS dropper_shift_reports_model_id_idx ON public.dropper_shift_reports (model_id);
CREATE INDEX IF NOT EXISTS publications_author_user_id_idx ON public.publications (author_user_id);
CREATE INDEX IF NOT EXISTS script_folders_created_by_idx ON public.script_folders (created_by);
CREATE INDEX IF NOT EXISTS script_sends_sent_by_idx ON public.script_sends (sent_by);
CREATE INDEX IF NOT EXISTS scripts_created_by_idx ON public.scripts (created_by);
CREATE INDEX IF NOT EXISTS cf_activity_author_id_idx ON private.cf_activity (author_id);
CREATE INDEX IF NOT EXISTS cf_activity_responsible_id_idx ON private.cf_activity (responsible_id);
CREATE INDEX IF NOT EXISTS cf_activity_shift_id_idx ON private.cf_activity (shift_id);

-- 8. Remove high-churn / unused tables from supabase_realtime publication.
DO $$
DECLARE
  v_table text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'models',
    'model_transactions',
    'publications',
    'fan_arrivals',
    'dropper_shift_reports'
  ] LOOP
    IF EXISTS (
      SELECT 1
      FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = v_table
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime DROP TABLE public.%I', v_table);
    END IF;
  END LOOP;
END $$;
