-- Prevent synthetic 'chart:%' rows from double-counting against real '/payouts/transactions'
-- across UTC vs America/Caracas day boundaries.
-- Once a model has real transactions, never mix in 'chart:%' rows on or after 24h before
-- its earliest real transaction.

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

-- Remove recent synthetic 'chart:%' rows that overlap with real synced transactions.
delete from public.model_transactions
where of_transaction_id like 'chart:%'
  and (created_at at time zone 'America/Caracas')::date >= date '2026-11-26';
