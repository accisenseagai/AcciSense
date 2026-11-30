-- The gateway PC's load, written by the camera gateway every 10 s: { at, cpu: {percent}, ram: {used_mb, total_mb}, gpu: {name, percent, used_mb, total_mb} }. Shown on the dashboard's System status panel.
alter table public.alert_settings add column if not exists stream_gateway_stats jsonb;
