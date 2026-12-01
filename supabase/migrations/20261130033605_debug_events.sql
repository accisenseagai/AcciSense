-- Diagnostics from the gateway phone app and the Mac relay app (voice box, call audio, relay), so problems can be
-- read remotely. Apps insert with the public key; nobody but staff reads. No passwords, codes or full phone numbers.
create table if not exists public.debug_events (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  source text not null check (source in ('phone', 'mac')),
  device text not null default '' check (length(device) <= 120),
  kind text not null check (length(kind) between 1 and 60),
  detail jsonb not null default '{}'::jsonb check (pg_column_size(detail) <= 8000)
);
create index if not exists debug_events_at on public.debug_events (at desc);
alter table public.debug_events enable row level security;
create policy "apps add diagnostics" on public.debug_events for insert to anon, authenticated with check (true);
create policy "staff read diagnostics" on public.debug_events for select to authenticated using (public.is_staff());
grant insert (source, device, kind, detail) on public.debug_events to anon, authenticated;
grant select on public.debug_events to authenticated;
grant select, insert, delete on public.debug_events to service_role;
