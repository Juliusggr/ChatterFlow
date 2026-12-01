-- Peer visibility for Analytics: chatters and droppers can read each other's
-- aggregates (ranking + "Resumen por chatter/dropper"). Individual shift log
-- entries ("Registro de turnos") stay private in the report layer: only the
-- shift's own user or owners/admins see them. Write policies are untouched.
--
-- All new policies are permissive SELECT-only additions, OR'ed with the
-- existing manager/self policies.
--
-- models_select_members opens every model row to every active member. The
-- follow-up migration 20261130130000_models_session_column_lockdown keeps
-- models.session_data (OnlyFans cookies) out of direct PostgREST reads.

drop policy if exists sales_select_members on public.sales;
create policy sales_select_members on public.sales
  for select to authenticated
  using ((select private.is_active_member()));

drop policy if exists model_transactions_select_members on public.model_transactions;
create policy model_transactions_select_members on public.model_transactions
  for select to authenticated
  using ((select private.is_active_member()));

drop policy if exists publications_select_members on public.publications;
create policy publications_select_members on public.publications
  for select to authenticated
  using ((select private.is_active_member()));

drop policy if exists fan_arrivals_select_members on public.fan_arrivals;
create policy fan_arrivals_select_members on public.fan_arrivals
  for select to authenticated
  using ((select private.is_active_member()));

drop policy if exists dropper_shift_reports_select_members on public.dropper_shift_reports;
create policy dropper_shift_reports_select_members on public.dropper_shift_reports
  for select to authenticated
  using ((select private.is_active_member()));

drop policy if exists schedules_select_members on public.schedules;
create policy schedules_select_members on public.schedules
  for select to authenticated
  using ((select private.is_active_member()));

drop policy if exists assignments_select_members on public.model_assignments;
create policy assignments_select_members on public.model_assignments
  for select to authenticated
  using ((select private.is_active_member()));

drop policy if exists models_select_members on public.models;
create policy models_select_members on public.models
  for select to authenticated
  using ((select private.is_active_member()));