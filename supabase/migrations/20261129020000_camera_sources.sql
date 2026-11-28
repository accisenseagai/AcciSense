-- RTSP addresses for the stream gateway (sjroad_v2/gateway). They usually carry the camera's password, so only
-- admins can read or change them; viewers and operators never see them. The gateway script reads them with the
-- service key, tells MediaMTX to pull each camera, and writes back cameras.stream_url and cameras.status.

create table if not exists public.camera_sources (
  camera_id text primary key references public.cameras(id) on delete cascade,
  rtsp_url text not null check (rtsp_url ~* '^rtsps?://[^\s]+$'),
  rtsp_tcp boolean not null default true,          -- pull over TCP: works through NAT and lossy links
  updated_at timestamptz not null default now(),
  updated_by uuid default auth.uid()
);
alter table public.camera_sources enable row level security;
drop policy if exists "admins manage camera sources" on public.camera_sources;
create policy "admins manage camera sources" on public.camera_sources for all to authenticated
  using (public.is_staff('admin')) with check (public.is_staff('admin'));
grant select, insert, update, delete on public.camera_sources to authenticated;

-- The gateway's public HTTPS address (Tailscale Funnel or Cloudflare Tunnel) and its last check-in.
alter table public.alert_settings add column if not exists stream_gateway_url text;
alter table public.alert_settings drop constraint if exists alert_settings_stream_gateway_https;
alter table public.alert_settings add constraint alert_settings_stream_gateway_https
  check (stream_gateway_url is null or stream_gateway_url ~* '^https://[^\s/]+(/[^\s]*)?$');
alter table public.alert_settings add column if not exists stream_gateway_seen_at timestamptz;
