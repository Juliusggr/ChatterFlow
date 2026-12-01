-- Peer rankings must not grant access to operational model listings.
drop policy if exists models_select_members on public.models;
