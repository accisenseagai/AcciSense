-- The stream gateway (sjroad_v2/gateway) reads RTSP addresses with the service key; it never writes them.
grant select on public.camera_sources to service_role;
