-- The gateway's own check of its public address: { url, ok, error, checked_at }. Written by sjroad_v2/gateway/stream_gateway.py.
alter table public.alert_settings add column if not exists stream_gateway_check jsonb;
