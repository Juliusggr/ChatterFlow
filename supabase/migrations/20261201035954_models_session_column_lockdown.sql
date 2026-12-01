-- Locks models.session_data (OnlyFans cookies / localStorage / fingerprint) out
-- of direct PostgREST reads.
--
-- peer_report_visibility opened every models row to every active member so
-- Analytics can name peer accounts. The table-level SELECT grant that
-- authenticated already held (arwdDxtm) covered all columns, so the per-column
-- revoke in that migration was a no-op: any chatter or dropper could read the
-- session payload of accounts they are not assigned to.
--
-- Dropping only the table-level SELECT bit and re-granting it per column keeps
-- every other privilege (insert/update/delete/references) exactly as before.
-- Session payloads stay reachable through the SECURITY DEFINER RPCs
-- get_model_session / model_session, which enforce can_access_model / is_manager.
-- No client selects session_data: the Tauri and web clients list explicit
-- columns, and the Rust insert path only writes it.

revoke select on public.models from authenticated;

grant select (
  id,
  of_user_id,
  handle,
  name,
  avatar_url,
  external_key,
  current_balance,
  pending_balance,
  fans_count,
  partition_id,
  last_synced_at,
  created_at
) on public.models to authenticated;
