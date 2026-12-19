-- Optimize get_dropper_activity_counts with materialized CTEs, precomputed schedule windows,
-- and tstzmultirange envelope filtering (~1,675ms -> <50ms over 24k+ publications).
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
  WITH tz AS MATERIALIZED (
    SELECT private.normalize_tz(p_tz) AS v_tz
  ),
  shifts_in AS MATERIALIZED (
    SELECT
      x.shift_id,
      x.dropper_user_id,
      x.model_id,
      x.start_ts,
      x.end_ts,
      x.slot_start_ts,
      x.slot_end_ts,
      x.fan_slot_start_ts,
      x.fan_slot_end_ts,
      least(x.start_ts - interval '60 seconds', coalesce(x.slot_start_ts, x.start_ts)) AS post_lo,
      greatest(x.end_ts, coalesce(x.slot_end_ts, x.end_ts)) + interval '60 seconds' AS post_hi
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
  post_ranges AS MATERIALIZED (
    SELECT coalesce(range_agg(tstzrange(post_lo, post_hi, '[]')), '{}'::tstzmultirange) AS mr
    FROM shifts_in
  ),
  assignments_in AS MATERIALIZED (
    SELECT DISTINCT x.user_id, x.model_id
    FROM jsonb_to_recordset(coalesce(p_assignments, '[]'::jsonb)) AS x(
      user_id uuid,
      model_id uuid
    )
    WHERE x.user_id IS NOT NULL AND x.model_id IS NOT NULL
  ),
  person_ranges AS MATERIALIZED (
    SELECT dropper_user_id, range_agg(tstzrange(start_ts - interval '60 seconds', end_ts + interval '60 seconds', '[]')) AS mr
    FROM shifts_in
    GROUP BY dropper_user_id
  ),
  model_actual_ranges AS MATERIALIZED (
    SELECT a.model_id, range_agg(tstzrange(s.start_ts - interval '60 seconds', s.end_ts + interval '60 seconds', '[]')) AS mr
    FROM assignments_in a
    JOIN shifts_in s ON s.dropper_user_id = a.user_id
    GROUP BY a.model_id
  ),
  assignment_counts AS MATERIALIZED (
    SELECT user_id, count(*) AS cnt, min(model_id::text)::uuid AS only_model_id
    FROM assignments_in
    GROUP BY user_id
  ),
  model_assigned_counts AS MATERIALIZED (
    SELECT model_id, count(*) AS cnt
    FROM assignments_in
    GROUP BY model_id
  ),
  sched_windows AS MATERIALIZED (
    SELECT DISTINCT
      sc.user_id,
      ((d.day_val::date) + sc.start_time) AT TIME ZONE tz.v_tz AS start_ts,
      ((d.day_val::date + CASE WHEN sc.end_time <= sc.start_time THEN 1 ELSE 0 END) + sc.end_time) AT TIME ZONE tz.v_tz AS end_ts
    FROM public.schedules sc
    CROSS JOIN tz
    JOIN (SELECT DISTINCT user_id FROM assignments_in) au ON au.user_id = sc.user_id
    JOIN (SELECT min(post_lo) AS min_ts, max(post_hi) AS max_ts FROM shifts_in) env ON env.min_ts IS NOT NULL
    CROSS JOIN LATERAL generate_series(
      (env.min_ts AT TIME ZONE tz.v_tz)::date - 1,
      (env.max_ts AT TIME ZONE tz.v_tz)::date + 1,
      interval '1 day'
    ) AS d(day_val)
    WHERE sc.start_time <> sc.end_time
      AND sc.day_of_week = ((extract(dow FROM d.day_val::date)::int + 6) % 7)
  ),
  sched_ranges AS MATERIALIZED (
    SELECT user_id, range_agg(tstzrange(start_ts, end_ts, '[)')) AS mr
    FROM sched_windows
    GROUP BY user_id
  ),
  model_sched_ranges AS MATERIALIZED (
    SELECT a.model_id, range_agg(tstzrange(sw.start_ts, sw.end_ts, '[)')) AS mr
    FROM assignments_in a
    JOIN sched_windows sw ON sw.user_id = a.user_id
    GROUP BY a.model_id
  ),
  raw_posts AS MATERIALIZED (
    SELECT p.model_id, p.author_user_id, p.created_at
    FROM public.publications p
    CROSS JOIN post_ranges pr
    WHERE p.created_at >= p_from
      AND p.created_at < p_to
      AND p.created_at <@ pr.mr
  ),
  post_authors AS (
    SELECT rp.model_id, rp.created_at, rp.author_user_id AS dropper_user_id
    FROM raw_posts rp
    WHERE rp.author_user_id IS NOT NULL
      AND rp.author_user_id = ANY(coalesce(p_people_ids, '{}'::uuid[]))
    UNION ALL
    SELECT rp.model_id, rp.created_at, a.user_id AS dropper_user_id
    FROM raw_posts rp
    JOIN assignments_in a ON a.model_id = rp.model_id
    LEFT JOIN model_assigned_counts mac ON mac.model_id = rp.model_id
    LEFT JOIN person_ranges pr ON pr.dropper_user_id = a.user_id
    LEFT JOIN model_actual_ranges mar ON mar.model_id = rp.model_id
    LEFT JOIN sched_ranges sr ON sr.user_id = a.user_id
    LEFT JOIN model_sched_ranges msr ON msr.model_id = rp.model_id
    WHERE (rp.author_user_id IS NULL OR NOT (rp.author_user_id = ANY(coalesce(p_people_ids, '{}'::uuid[]))))
      AND (
        coalesce(rp.created_at <@ pr.mr, false)
        OR (
          NOT coalesce(rp.created_at <@ mar.mr, false)
          AND coalesce(rp.created_at <@ sr.mr, false)
        )
        OR (
          coalesce(mac.cnt, 0) = 1
          AND NOT coalesce(rp.created_at <@ mar.mr, false)
          AND NOT coalesce(rp.created_at <@ msr.mr, false)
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
    LEFT JOIN assignments_in ai_exact ON ai_exact.user_id = pa.dropper_user_id AND ai_exact.model_id = pa.model_id
    LEFT JOIN LATERAL (
      SELECT s.shift_id, s.model_id
      FROM shifts_in s
      WHERE s.dropper_user_id = pa.dropper_user_id
        AND s.model_id = CASE
          WHEN ai_exact.model_id IS NOT NULL THEN pa.model_id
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
          WHEN ai_exact.model_id IS NOT NULL THEN pa.model_id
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
