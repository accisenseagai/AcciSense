-- Optional AI-vision feed per camera: the same picture with the detector's boxes drawn on it.
alter table public.cameras add column if not exists stream_ai_url text;
alter table public.cameras drop constraint if exists cameras_stream_ai_url_https;
alter table public.cameras add constraint cameras_stream_ai_url_https check (stream_ai_url is null or stream_ai_url ~* '^https://[^\s]+$');
comment on column public.cameras.stream_ai_url is 'Optional: the same feed with the detector''s boxes drawn on it (AI vision). Shown by the Camera / AI vision switch in Footage.';
