-- 1. Allow only the active owner to change an employee's password directly from Equipos y Roles.
create extension if not exists pgcrypto with schema extensions;

create or replace function public.owner_change_employee_password(
  p_user_id uuid,
  p_new_password text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_password text := btrim(coalesce(p_new_password, ''));
begin
  if not (select private.is_owner()) then
    raise exception 'Solo el owner puede cambiar contraseñas' using errcode = '42501';
  end if;
  if p_user_id is null then
    raise exception 'Falta el empleado' using errcode = '22023';
  end if;
  if length(v_password) < 6 then
    raise exception 'La contraseña debe tener al menos 6 caracteres' using errcode = '22023';
  end if;

  update auth.users
  set encrypted_password = extensions.crypt(v_password, extensions.gen_salt('bf', 10)),
      recovery_token = '',
      updated_at = now()
  where id = p_user_id;

  if not found then
    raise exception 'Empleado no encontrado' using errcode = 'P0002';
  end if;
end;
$$;

revoke all on function public.owner_change_employee_password(uuid, text) from public, anon;
grant execute on function public.owner_change_employee_password(uuid, text) to authenticated, service_role;

-- 2. Restrict permanent employee account deletion strictly to owner.
create or replace function public.delete_employee_account(
  p_user_id uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not (select private.is_owner()) then
    raise exception 'Solo el owner puede eliminar cuentas' using errcode = '42501';
  end if;
  if p_user_id is null then
    raise exception 'Falta el empleado' using errcode = '22023';
  end if;
  if p_user_id = (select auth.uid()) then
    raise exception 'No puedes eliminar tu propia cuenta activa' using errcode = '23514';
  end if;

  delete from public.profiles
  where id = p_user_id;

  delete from auth.users
  where id = p_user_id;
end;
$$;

revoke all on function public.delete_employee_account(uuid) from public, anon;
grant execute on function public.delete_employee_account(uuid) to authenticated, service_role;

-- 3. Ensure model_earnings view prefers real synced transactions over synthetic 'chart:%' rows.
create or replace view public.model_earnings
with (security_invoker = true)
as
select t.*
from public.model_transactions as t
where t.created_at <> '1970-01-01T00:00:00Z'::timestamptz
  and (
    t.of_transaction_id not like 'chart:%'
    or not exists (
      select 1
      from public.model_transactions as r
      where r.model_id = t.model_id
        and r.of_transaction_id not like 'chart:%'
        and (
          (
            r.type = t.type
            and (r.created_at at time zone 'America/Caracas')::date
              = (t.created_at at time zone 'America/Caracas')::date
          )
          or t.created_at >= r.created_at - interval '24 hours'
        )
    )
  );

-- 4. Remove false-positive fan_arrivals on Valentina recorded from renewals/subscribedOnData
--    during 2026-11-28 18:00–19:45 (America/Caracas) and refresh active dropper shift cache.
delete from public.fan_arrivals as fa
using public.models as m
where m.id = fa.model_id
  and (
    lower(coalesce(m.name, '')) like '%valentina%'
    or lower(coalesce(m.handle, '')) like '%valentina%'
  )
  and fa.arrived_at >= '2026-11-28 18:00:00-04'::timestamptz
  and fa.arrived_at < '2026-11-28 19:45:00-04'::timestamptz;

delete from public.dropper_shift_reports
where status = 'active';

