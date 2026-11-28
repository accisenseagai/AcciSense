-- Live camera video for the dashboard's Footage page, and admin camera setup.
-- Browsers cannot play RTSP, so a camera's stream_url is what a browser can open: an HLS playlist (.m3u8),
-- an MP4/WebM file, or an MJPEG/still-image URL. RTSP cameras go through a gateway such as MediaMTX or go2rtc,
-- which republishes them as HLS. The dashboard is served over HTTPS, so stream URLs must be HTTPS too.

alter table public.cameras add column if not exists stream_url text;
alter table public.cameras drop constraint if exists cameras_stream_url_https;
alter table public.cameras add constraint cameras_stream_url_https
  check (stream_url is null or stream_url ~* '^https://[^\s]+$');

-- The "admins edit cameras" policy existed, but signed-in users had no UPDATE grant, so saving camera
-- positions from Settings failed with "permission denied". RLS still limits both to admins.
grant insert, update on public.cameras to authenticated;

drop policy if exists "admins add cameras" on public.cameras;
create policy "admins add cameras" on public.cameras for insert to authenticated
  with check (public.is_staff('admin'));
