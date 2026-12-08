-- Dedup notifications per signed-in user.
-- A shared (model_id, event_key) primary key made every desktop insert the same row,
-- so concurrent chatters blocked on that lock and the loser never showed a toast.

alter table public.notified_events
  add column if not exists user_id uuid;

update public.notified_events
set user_id = '00000000-0000-0000-0000-000000000000'
where user_id is null;

alter table public.notified_events
  alter column user_id set not null;

alter table public.notified_events
  drop constraint if exists notified_events_pkey;

alter table public.notified_events
  add primary key (user_id, model_id, event_key);

create index if not exists notified_events_user_at_idx
  on public.notified_events (user_id, notified_at);

drop policy if exists notified_events_access on public.notified_events;
create policy notified_events_access on public.notified_events
  for all to authenticated
  using (
    user_id = (select auth.uid())
    and (
      (select private.is_manager())
      or model_id = any (coalesce((select private.my_assigned_model_ids()), '{}'::uuid[]))
    )
  )
  with check (
    user_id = (select auth.uid())
    and (
      (select private.is_manager())
      or model_id = any (coalesce((select private.my_assigned_model_ids()), '{}'::uuid[]))
    )
  );

create or replace function public.prune_my_notified_events(p_cutoff timestamptz)
returns void
language sql
security invoker
set search_path = ''
as $$
  delete from public.notified_events
  where ctid in (
    select ctid
    from public.notified_events
    where notified_at < p_cutoff
      and user_id = (select auth.uid())
    limit 500
  );
$$;

revoke all on function public.prune_my_notified_events(timestamptz) from public, anon;
grant execute on function public.prune_my_notified_events(timestamptz) to authenticated, service_role;
