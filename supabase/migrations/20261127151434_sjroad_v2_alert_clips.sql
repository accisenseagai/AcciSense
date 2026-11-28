alter table public.incidents add column clip_ref text;
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('clips', 'clips', true, 52428800, array['video/mp4'])
on conflict (id) do nothing;
