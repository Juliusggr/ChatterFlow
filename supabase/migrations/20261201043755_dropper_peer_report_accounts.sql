create function private.dropper_report_accounts()
returns table (user_id uuid, model_id uuid, account_name text)
language sql stable security definer
set search_path = ''
as $$
  select assignment.user_id, assignment.model_id,
    coalesce(nullif(btrim(model.name), ''), nullif(btrim(model.handle), ''), 'Cuenta')
  from public.model_assignments assignment
  join public.profiles dropper on dropper.id = assignment.user_id
  join public.models model on model.id = assignment.model_id
  where dropper.role = 'dropper' and dropper.is_active
    and exists (
      select 1 from public.profiles viewer
      where viewer.id = (select auth.uid())
        and viewer.is_active
        and viewer.role in ('owner', 'admin', 'dropper')
    );
$$;

revoke all on function private.dropper_report_accounts() from public, anon;
grant execute on function private.dropper_report_accounts() to authenticated;

create function public.dropper_report_accounts()
returns table (user_id uuid, model_id uuid, account_name text)
language sql stable security invoker
set search_path = ''
as $$
  select * from private.dropper_report_accounts();
$$;

revoke all on function public.dropper_report_accounts() from public, anon;
grant execute on function public.dropper_report_accounts() to authenticated;
