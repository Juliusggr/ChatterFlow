-- Internal team chat optimized for Supabase Free plan.
-- Text and emojis only (blocks data:image/ payloads), 15-day history retention
-- enforced by both RLS and hourly pg_cron purge, free DMs between all active roles,
-- single #general channel, and 1-row-per-conversation read pointers.
-- Already applied on production project rbkjrektvaifegxusrwt as version 20261229035959.

CREATE TABLE IF NOT EXISTS public.team_messages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  channel text NOT NULL CHECK (channel = ANY (ARRAY['general'::text, 'dm'::text])),
  sender_id uuid NOT NULL REFERENCES public.profiles (id) ON DELETE CASCADE,
  recipient_id uuid REFERENCES public.profiles (id) ON DELETE CASCADE,
  body text NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT team_messages_body_chk CHECK (
    char_length(btrim(body)) >= 1
    AND char_length(body) <= 1000
    AND POSITION(('data:image/'::text) IN (lower(body))) = 0
  ),
  CONSTRAINT team_messages_routing_chk CHECK (
    (channel = 'general'::text AND recipient_id IS NULL)
    OR (channel = 'dm'::text AND recipient_id IS NOT NULL AND recipient_id <> sender_id)
  )
);

CREATE INDEX IF NOT EXISTS team_messages_general_id_idx
  ON public.team_messages USING btree (id DESC)
  WHERE (channel = 'general'::text);
CREATE INDEX IF NOT EXISTS team_messages_sender_recipient_id_idx
  ON public.team_messages USING btree (sender_id, recipient_id, id DESC);
CREATE INDEX IF NOT EXISTS team_messages_recipient_sender_id_idx
  ON public.team_messages USING btree (recipient_id, sender_id, id DESC);
CREATE INDEX IF NOT EXISTS team_messages_created_at_idx
  ON public.team_messages USING btree (created_at);

CREATE TABLE IF NOT EXISTS public.team_chat_reads (
  user_id uuid NOT NULL REFERENCES public.profiles (id) ON DELETE CASCADE,
  peer_key text NOT NULL,
  last_read_id bigint NOT NULL DEFAULT 0,
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT team_chat_reads_pkey PRIMARY KEY (user_id, peer_key),
  CONSTRAINT team_chat_reads_last_read_id_check CHECK (last_read_id >= 0),
  CONSTRAINT team_chat_reads_peer_key_chk CHECK (
    peer_key = 'general'::text
    OR peer_key ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text
  )
);

ALTER TABLE public.team_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_chat_reads ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.team_messages FROM PUBLIC, anon;
REVOKE ALL ON TABLE public.team_chat_reads FROM PUBLIC, anon;
GRANT SELECT, INSERT ON TABLE public.team_messages TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.team_chat_reads TO authenticated;

DROP POLICY IF EXISTS team_messages_select ON public.team_messages;
CREATE POLICY team_messages_select ON public.team_messages
  FOR SELECT TO authenticated
  USING (
    (SELECT private.is_active_member() AS is_active_member)
    AND created_at >= (now() - interval '15 days')
    AND (
      channel = 'general'::text
      OR sender_id = (SELECT auth.uid() AS uid)
      OR recipient_id = (SELECT auth.uid() AS uid)
    )
  );

DROP POLICY IF EXISTS team_messages_insert ON public.team_messages;
CREATE POLICY team_messages_insert ON public.team_messages
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT private.is_active_member() AS is_active_member)
    AND sender_id = (SELECT auth.uid() AS uid)
    AND (
      (channel = 'general'::text AND recipient_id IS NULL)
      OR (
        channel = 'dm'::text
        AND recipient_id IS NOT NULL
        AND recipient_id <> (SELECT auth.uid() AS uid)
        AND EXISTS (
          SELECT 1
          FROM public.profiles p
          WHERE p.id = team_messages.recipient_id
            AND p.is_active
        )
      )
    )
  );

DROP POLICY IF EXISTS team_chat_reads_select ON public.team_chat_reads;
CREATE POLICY team_chat_reads_select ON public.team_chat_reads
  FOR SELECT TO authenticated
  USING (
    (SELECT private.is_active_member() AS is_active_member)
    AND user_id = (SELECT auth.uid() AS uid)
  );

DROP POLICY IF EXISTS team_chat_reads_insert ON public.team_chat_reads;
CREATE POLICY team_chat_reads_insert ON public.team_chat_reads
  FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT private.is_active_member() AS is_active_member)
    AND user_id = (SELECT auth.uid() AS uid)
  );

DROP POLICY IF EXISTS team_chat_reads_update ON public.team_chat_reads;
CREATE POLICY team_chat_reads_update ON public.team_chat_reads
  FOR UPDATE TO authenticated
  USING (
    (SELECT private.is_active_member() AS is_active_member)
    AND user_id = (SELECT auth.uid() AS uid)
  )
  WITH CHECK (
    (SELECT private.is_active_member() AS is_active_member)
    AND user_id = (SELECT auth.uid() AS uid)
  );

DROP POLICY IF EXISTS team_chat_reads_delete ON public.team_chat_reads;
CREATE POLICY team_chat_reads_delete ON public.team_chat_reads
  FOR DELETE TO authenticated
  USING (
    (SELECT private.is_active_member() AS is_active_member)
    AND user_id = (SELECT auth.uid() AS uid)
  );

CREATE OR REPLACE FUNCTION public.get_team_chat_overview()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO ''
AS $function$
  WITH me AS (
    SELECT (SELECT auth.uid()) AS uid, (now() - interval '15 days') AS cutoff
  ),
  reads AS (
    SELECT r.peer_key, r.last_read_id
    FROM public.team_chat_reads r
    CROSS JOIN me
    WHERE r.user_id = me.uid
  ),
  general_read AS (
    SELECT coalesce((SELECT last_read_id FROM reads WHERE peer_key = 'general'), 0) AS last_read_id
  ),
  general_last AS (
    SELECT m.id, m.sender_id, left(m.body, 90) AS preview, m.created_at
    FROM public.team_messages m
    CROSS JOIN me
    WHERE m.channel = 'general'
      AND m.created_at >= me.cutoff
    ORDER BY m.id DESC
    LIMIT 1
  ),
  general_unread AS (
    SELECT count(*)::integer AS cnt
    FROM (
      SELECT 1
      FROM public.team_messages m
      CROSS JOIN me
      CROSS JOIN general_read gr
      WHERE m.channel = 'general'
        AND m.created_at >= me.cutoff
        AND m.id > gr.last_read_id
        AND m.sender_id <> me.uid
      ORDER BY m.id DESC
      LIMIT 100
    ) u
  ),
  my_dms AS (
    SELECT
      CASE WHEN m.sender_id = me.uid THEN m.recipient_id ELSE m.sender_id END AS peer_id,
      m.id,
      m.sender_id,
      m.body,
      m.created_at
    FROM public.team_messages m
    CROSS JOIN me
    WHERE m.channel = 'dm'
      AND m.created_at >= me.cutoff
      AND (m.sender_id = me.uid OR m.recipient_id = me.uid)
  ),
  dm_latest AS (
    SELECT DISTINCT ON (d.peer_id)
      d.peer_id,
      d.id AS last_id,
      d.sender_id AS last_sender_id,
      left(d.body, 90) AS last_preview,
      d.created_at AS last_at
    FROM my_dms d
    WHERE d.peer_id IS NOT NULL
    ORDER BY d.peer_id, d.id DESC
  ),
  dm_unreads AS (
    SELECT
      d.peer_id,
      least(count(*), 100)::integer AS unread_count
    FROM my_dms d
    CROSS JOIN me
    LEFT JOIN reads r ON r.peer_key = d.peer_id::text
    WHERE d.sender_id <> me.uid
      AND d.id > coalesce(r.last_read_id, 0)
    GROUP BY d.peer_id
  ),
  members AS (
    SELECT
      p.id,
      p.username,
      p.full_name,
      p.role,
      EXISTS (
        SELECT 1
        FROM public.shifts s
        WHERE s.user_id = p.id
          AND s.status = 'active'
      ) AS is_clocked_in
    FROM public.profiles p
    WHERE p.is_active
  )
  SELECT jsonb_build_object(
    'members', coalesce((
      SELECT jsonb_agg(
        row_to_json(mb)
        ORDER BY mb.is_clocked_in DESC, lower(coalesce(nullif(mb.full_name, ''), mb.username)) ASC
      )
      FROM members mb
    ), '[]'::jsonb),
    'general', jsonb_build_object(
      'last_id', (SELECT id FROM general_last),
      'last_sender_id', (SELECT sender_id FROM general_last),
      'last_preview', (SELECT preview FROM general_last),
      'last_at', (SELECT created_at FROM general_last),
      'last_read_id', (SELECT last_read_id FROM general_read),
      'unread_count', coalesce((SELECT cnt FROM general_unread), 0)
    ),
    'dms', coalesce((
      SELECT jsonb_agg(
        jsonb_build_object(
          'peer_id', dl.peer_id,
          'last_id', dl.last_id,
          'last_sender_id', dl.last_sender_id,
          'last_preview', dl.last_preview,
          'last_at', dl.last_at,
          'last_read_id', coalesce(rd.last_read_id, 0),
          'unread_count', coalesce(du.unread_count, 0)
        )
        ORDER BY dl.last_id DESC
      )
      FROM dm_latest dl
      LEFT JOIN dm_unreads du ON du.peer_id = dl.peer_id
      LEFT JOIN reads rd ON rd.peer_key = dl.peer_id::text
    ), '[]'::jsonb)
  );
$function$;

REVOKE ALL ON FUNCTION public.get_team_chat_overview() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_team_chat_overview() TO authenticated;

CREATE OR REPLACE FUNCTION public.mark_team_chat_read(p_peer_key text, p_last_read_id bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_key text := lower(btrim(coalesce(p_peer_key, '')));
BEGIN
  IF v_uid IS NULL OR p_last_read_id IS NULL OR p_last_read_id <= 0 THEN
    RETURN;
  END IF;
  IF v_key <> 'general' AND v_key !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'invalid peer_key' USING errcode = '22023';
  END IF;

  INSERT INTO public.team_chat_reads AS r (user_id, peer_key, last_read_id, updated_at)
  VALUES (v_uid, v_key, p_last_read_id, now())
  ON CONFLICT (user_id, peer_key) DO UPDATE
    SET last_read_id = greatest(r.last_read_id, excluded.last_read_id),
        updated_at = now()
  WHERE excluded.last_read_id > r.last_read_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.mark_team_chat_read(text, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_team_chat_read(text, bigint) TO authenticated;

CREATE OR REPLACE FUNCTION private.purge_expired_team_messages()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_deleted integer := 0;
BEGIN
  DELETE FROM public.team_messages
  WHERE created_at < (now() - interval '15 days');
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  DELETE FROM public.team_chat_reads r
  WHERE r.peer_key <> 'general'
    AND r.updated_at < (now() - interval '30 days')
    AND NOT EXISTS (
      SELECT 1
      FROM public.team_messages m
      WHERE m.channel = 'dm'
        AND (
          (m.sender_id = r.user_id AND m.recipient_id::text = r.peer_key)
          OR (m.recipient_id = r.user_id AND m.sender_id::text = r.peer_key)
        )
    );

  RETURN v_deleted;
END;
$function$;

REVOKE ALL ON FUNCTION private.purge_expired_team_messages() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
     AND NOT EXISTS (
       SELECT 1
       FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime'
         AND schemaname = 'public'
         AND tablename = 'team_messages'
     ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.team_messages;
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron')
     AND NOT EXISTS (
       SELECT 1
       FROM cron.job
       WHERE jobname = 'purge-expired-team-messages'
     ) THEN
    PERFORM cron.schedule(
      'purge-expired-team-messages',
      '17 * * * *',
      'select private.purge_expired_team_messages();'
    );
  END IF;
END $$;
