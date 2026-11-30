-- Several camera gateways (Windows or Mac PCs running accisense-gateway) in parallel, each with its own cameras.
-- Every gateway registers itself here and checks in every 10 s. A camera's gateway_id names the gateway that pulls
-- its video, publishes it and runs the accident scanner on it; cameras with no gateway_id go to the primary gateway,
-- so a single-gateway setup works as before. The primary gateway also keeps writing alert_settings.stream_gateway_*.

create table if not exists public.gateways (
  id text primary key check (id ~ '^[a-z0-9][a-z0-9-]{2,62}$'),
  name text not null,                               -- the PC's name; admins can rename it
  platform text,                                    -- "windows" or "macos"
  url text check (url is null or url ~* '^https://[^\s/]+(/[^\s]*)?$'),   -- its public HTTPS address (Tailscale Funnel)
  is_primary boolean not null default false,
  seen_at timestamptz,
  stats jsonb,                                      -- CPU, RAM, GPU (see gateway/app/src/machine.rs)
  public_check jsonb,                               -- does url reach this gateway (see check_public)
  created_at timestamptz not null default now()
);
-- at most one primary: a second gateway's claim fails and it stays secondary
create unique index if not exists gateways_one_primary on public.gateways (is_primary) where is_primary;

alter table public.gateways enable row level security;
drop policy if exists "staff read gateways" on public.gateways;
create policy "staff read gateways" on public.gateways for select to authenticated using (public.is_staff());
drop policy if exists "admins edit gateways" on public.gateways;
create policy "admins edit gateways" on public.gateways for update to authenticated
  using (public.is_staff('admin')) with check (public.is_staff('admin'));
drop policy if exists "admins remove gateways" on public.gateways;
create policy "admins remove gateways" on public.gateways for delete to authenticated using (public.is_staff('admin'));
grant select, update (name, is_primary), delete on public.gateways to authenticated;

alter table public.cameras add column if not exists gateway_id text references public.gateways(id) on delete set null;

-- A camera source may also be a YouTube live stream (public cameras): the gateway resolves it with yt-dlp.
alter table public.camera_sources drop constraint if exists camera_sources_rtsp_url_check;
alter table public.camera_sources add constraint camera_sources_rtsp_url_check check (
  rtsp_url ~* '^rtsps?://[^\s]+$'
  or rtsp_url ~* '^https://(www\.|m\.)?(youtube\.com/(watch\?v=|live/|@)|youtu\.be/)[^\s]+$'
);

-- the gateways write their own rows with the service key
grant select, insert, update, delete on public.gateways to service_role;
