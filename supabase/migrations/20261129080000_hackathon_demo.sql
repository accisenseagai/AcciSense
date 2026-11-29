-- Hackathon / demo support.
--
-- incidents.archived_at: hidden from the dashboard, kept in the table (nothing is deleted).
-- incidents.is_test: made by hand in Settings > Hackathon. Only admins create or delete them, and they never trigger
--   the automatic SMS / call.
-- storage bucket "demo": test clips uploaded from Settings > Hackathon. Public, so a camera can play one as its feed
--   (cameras.stream_url must be an https address); only admins upload, replace or remove files.

alter table public.incidents add column if not exists archived_at timestamptz;
alter table public.incidents add column if not exists is_test boolean not null default false;

drop policy if exists "admins add test incidents" on public.incidents;
create policy "admins add test incidents" on public.incidents for insert to authenticated
  with check (is_test and public.is_staff('admin'));
drop policy if exists "admins remove test incidents" on public.incidents;
create policy "admins remove test incidents" on public.incidents for delete to authenticated
  using (is_test and public.is_staff('admin'));
grant insert, delete on public.incidents to authenticated;

-- no automatic alert for a test incident
create or replace function private.notify_new_incident()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.is_test then return new; end if;
  perform net.http_post(
    url := 'https://ffaoqffqrydnyikjctph.supabase.co/functions/v1/alerts',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-alerts-secret', (select trigger_secret from private.alert_secrets where id = 1)),
    body := jsonb_build_object('action', 'auto', 'incident_id', new.id),
    timeout_milliseconds := 20000);
  return new;
end $$;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('demo', 'demo', true, 104857600, array['video/mp4', 'video/webm', 'image/jpeg'])
on conflict (id) do update set public = true, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "admins upload demo clips" on storage.objects;
create policy "admins upload demo clips" on storage.objects for insert to authenticated
  with check (bucket_id = 'demo' and public.is_staff('admin'));
drop policy if exists "admins replace demo clips" on storage.objects;
create policy "admins replace demo clips" on storage.objects for update to authenticated
  using (bucket_id = 'demo' and public.is_staff('admin')) with check (bucket_id = 'demo' and public.is_staff('admin'));
drop policy if exists "admins remove demo clips" on storage.objects;
create policy "admins remove demo clips" on storage.objects for delete to authenticated
  using (bucket_id = 'demo' and public.is_staff('admin'));
drop policy if exists "staff list demo clips" on storage.objects;
create policy "staff list demo clips" on storage.objects for select to authenticated
  using (bucket_id = 'demo' and public.is_staff());
