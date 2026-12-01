create table if not exists public.script_folders (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) > 0),
  model_id uuid null references public.models(id) on delete cascade,
  position integer not null default 0,
  created_by uuid null references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists script_folders_model_pos_idx
  on public.script_folders (model_id, position, created_at);

create table if not exists public.scripts (
  id uuid primary key default gen_random_uuid(),
  folder_id uuid not null references public.script_folders(id) on delete cascade,
  title text not null check (char_length(btrim(title)) > 0),
  body text not null check (char_length(btrim(body)) > 0),
  position integer not null default 0,
  created_by uuid null references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists scripts_folder_pos_idx
  on public.scripts (folder_id, position, created_at);

create table if not exists public.script_sends (
  id uuid primary key default gen_random_uuid(),
  script_id uuid not null references public.scripts(id) on delete cascade,
  model_id uuid not null references public.models(id) on delete cascade,
  fan_platform_id text not null check (char_length(btrim(fan_platform_id)) > 0),
  sent_by uuid null references public.profiles(id) on delete set null,
  sent_at timestamptz not null default now()
);

create unique index if not exists script_sends_unique_idx
  on public.script_sends (script_id, model_id, fan_platform_id);

create index if not exists script_sends_model_fan_idx
  on public.script_sends (model_id, fan_platform_id);

alter table public.script_folders enable row level security;
alter table public.scripts enable row level security;
alter table public.script_sends enable row level security;

grant select, insert, update, delete on public.script_folders to authenticated;
grant select, insert, update, delete on public.scripts to authenticated;
grant select, insert, update, delete on public.script_sends to authenticated;

create policy "script_folders_select"
  on public.script_folders
  for select
  to authenticated
  using (
    (select private.is_manager())
    or (
      (select private.is_active_member())
      and (
        model_id is null
        or model_id = any (coalesce((select private.my_assigned_model_ids()), '{}'::uuid[]))
      )
    )
  );

create policy "script_folders_insert_managers"
  on public.script_folders
  for insert
  to authenticated
  with check ((select private.is_manager()));

create policy "script_folders_update_managers"
  on public.script_folders
  for update
  to authenticated
  using ((select private.is_manager()))
  with check ((select private.is_manager()));

create policy "script_folders_delete_managers"
  on public.script_folders
  for delete
  to authenticated
  using ((select private.is_manager()));

create policy "scripts_select"
  on public.scripts
  for select
  to authenticated
  using (
    (select private.is_manager())
    or (
      (select private.is_active_member())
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

create policy "scripts_insert_managers"
  on public.scripts
  for insert
  to authenticated
  with check ((select private.is_manager()));

create policy "scripts_update_managers"
  on public.scripts
  for update
  to authenticated
  using ((select private.is_manager()))
  with check ((select private.is_manager()));

create policy "scripts_delete_managers"
  on public.scripts
  for delete
  to authenticated
  using ((select private.is_manager()));

create policy "script_sends_access"
  on public.script_sends
  for all
  to authenticated
  using (
    (select private.is_manager())
    or (
      (select private.is_active_member())
      and model_id = any (coalesce((select private.my_assigned_model_ids()), '{}'::uuid[]))
    )
  )
  with check (
    (select private.is_manager())
    or (
      (select private.is_active_member())
      and model_id = any (coalesce((select private.my_assigned_model_ids()), '{}'::uuid[]))
    )
  );
