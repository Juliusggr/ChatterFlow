alter policy "script_folders_insert_managers"
  on public.script_folders
  with check (
    (select private.is_manager())
    or (
      (select private.is_active_member())
      and exists (
        select 1 from public.profiles p
        where p.id = (select auth.uid())
          and p.role in ('owner', 'admin', 'chatter')
          and p.is_active
      )
      and (
        model_id is null
        or model_id = any (coalesce((select private.my_assigned_model_ids()), '{}'::uuid[]))
      )
    )
  );

alter policy "script_folders_update_managers"
  on public.script_folders
  using (
    (select private.is_manager())
    or (
      (select private.is_active_member())
      and exists (
        select 1 from public.profiles p
        where p.id = (select auth.uid())
          and p.role in ('owner', 'admin', 'chatter')
          and p.is_active
      )
      and (
        model_id is null
        or model_id = any (coalesce((select private.my_assigned_model_ids()), '{}'::uuid[]))
      )
    )
  )
  with check (
    (select private.is_manager())
    or (
      (select private.is_active_member())
      and exists (
        select 1 from public.profiles p
        where p.id = (select auth.uid())
          and p.role in ('owner', 'admin', 'chatter')
          and p.is_active
      )
      and (
        model_id is null
        or model_id = any (coalesce((select private.my_assigned_model_ids()), '{}'::uuid[]))
      )
    )
  );

alter policy "script_folders_delete_managers"
  on public.script_folders
  using (
    (select private.is_manager())
    or (
      (select private.is_active_member())
      and exists (
        select 1 from public.profiles p
        where p.id = (select auth.uid())
          and p.role in ('owner', 'admin', 'chatter')
          and p.is_active
      )
      and (
        model_id is null
        or model_id = any (coalesce((select private.my_assigned_model_ids()), '{}'::uuid[]))
      )
    )
  );

alter policy "scripts_insert_managers"
  on public.scripts
  with check (
    (select private.is_manager())
    or (
      (select private.is_active_member())
      and exists (
        select 1 from public.profiles p
        where p.id = (select auth.uid())
          and p.role in ('owner', 'admin', 'chatter')
          and p.is_active
      )
      and exists (
        select 1
        from public.script_folders f
        where f.id = folder_id
          and (
            f.model_id is null
            or f.model_id = any (coalesce((select private.my_assigned_model_ids()), '{}'::uuid[]))
          )
      )
    )
  );

alter policy "scripts_update_managers"
  on public.scripts
  using (
    (select private.is_manager())
    or (
      (select private.is_active_member())
      and exists (
        select 1 from public.profiles p
        where p.id = (select auth.uid())
          and p.role in ('owner', 'admin', 'chatter')
          and p.is_active
      )
      and exists (
        select 1
        from public.script_folders f
        where f.id = folder_id
          and (
            f.model_id is null
            or f.model_id = any (coalesce((select private.my_assigned_model_ids()), '{}'::uuid[]))
          )
      )
    )
  )
  with check (
    (select private.is_manager())
    or (
      (select private.is_active_member())
      and exists (
        select 1 from public.profiles p
        where p.id = (select auth.uid())
          and p.role in ('owner', 'admin', 'chatter')
          and p.is_active
      )
      and exists (
        select 1
        from public.script_folders f
        where f.id = folder_id
          and (
            f.model_id is null
            or f.model_id = any (coalesce((select private.my_assigned_model_ids()), '{}'::uuid[]))
          )
      )
    )
  );

alter policy "scripts_delete_managers"
  on public.scripts
  using (
    (select private.is_manager())
    or (
      (select private.is_active_member())
      and exists (
        select 1 from public.profiles p
        where p.id = (select auth.uid())
          and p.role in ('owner', 'admin', 'chatter')
          and p.is_active
      )
      and exists (
        select 1
        from public.script_folders f
        where f.id = folder_id
          and (
            f.model_id is null
            or f.model_id = any (coalesce((select private.my_assigned_model_ids()), '{}'::uuid[]))
          )
      )
    )
  );
