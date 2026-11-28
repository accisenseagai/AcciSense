create extension if not exists pg_net with schema extensions;

-- ---- secrets: never exposed through the API (private schema, no grants) ----
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
create table private.alert_secrets (
  id int primary key default 1 check (id = 1),
  twilio_auth_token text,
  trigger_secret text not null default encode(extensions.gen_random_bytes(32), 'hex')
);
insert into private.alert_secrets (id) values (1);

-- ---- non-secret alert settings: operators (signed in) read and edit ----
create table public.alert_settings (
  id int primary key default 1 check (id = 1),
  enabled boolean not null default false,
  test_mode boolean not null default true,          -- every SMS/call goes to test_numbers instead of real recipients
  test_numbers text[] not null default '{}',
  team_sms_numbers text[] not null default '{}',     -- operators who get every alert SMS
  operator_phone text,                               -- rung first for "Call hotline (connect me)"
  twilio_account_sid text,
  twilio_from_number text,
  twilio_token_set boolean not null default false,  -- the token itself is in private.alert_secrets
  responder_radius_km numeric not null default 15,
  updated_at timestamptz not null default now()
);
insert into public.alert_settings (id) values (1);

-- ---- emergency responders (OpenStreetMap import + manual edits) ----
create table public.responders (
  id bigint generated always as identity primary key,
  name text not null,
  type text not null default 'hospital' check (type in ('hospital', 'clinic', 'police', 'fire', 'rescue', 'other')),
  hotline text,               -- E.164, called by voice / bridge
  sms_number text,            -- E.164 mobile, gets the alert SMS (landlines cannot)
  lat double precision not null,
  lng double precision not null,
  address text,
  source text not null default 'manual' check (source in ('osm', 'manual')),
  osm_id text unique,
  active boolean not null default true,
  updated_at timestamptz not null default now()
);

-- real camera positions for the nearest-responder search
alter table public.cameras add column lat double precision, add column lng double precision;

-- ---- every SMS / call attempt ----
create table public.notifications (
  id bigint generated always as identity primary key,
  incident_id text references public.incidents (id) on delete cascade,
  channel text not null check (channel in ('sms', 'voice', 'bridge')),
  purpose text not null,                 -- auto | manual
  to_number text,                        -- number actually dialled (a test number in test mode)
  intended_to text,                      -- the real recipient
  recipient_name text,
  responder_id bigint references public.responders (id) on delete set null,
  status text not null,                  -- queued | sent | failed | skipped
  twilio_sid text,
  error text,
  test_mode boolean not null default false,
  created_by uuid,
  created_at timestamptz not null default now()
);
create index on public.notifications (incident_id);

alter table public.incidents add column reviewed_at timestamptz, add column reviewed_by uuid, add column responder_id bigint references public.responders (id) on delete set null;

-- ---- nearest responders to a camera (great-circle distance) ----
create or replace function public.nearest_responders(p_camera_id text, p_limit int default 3)
returns table (id bigint, name text, type text, hotline text, sms_number text, lat double precision, lng double precision, address text, distance_km double precision)
language sql stable security invoker set search_path = public as $$
  select r.id, r.name, r.type, r.hotline, r.sms_number, r.lat, r.lng, r.address,
         6371 * 2 * asin(sqrt(power(sin(radians(r.lat - c.lat) / 2), 2)
                         + cos(radians(c.lat)) * cos(radians(r.lat)) * power(sin(radians(r.lng - c.lng) / 2), 2))) as distance_km
  from public.responders r, public.cameras c
  where c.id = p_camera_id and c.lat is not null and r.active and (r.hotline is not null or r.sms_number is not null)
  order by distance_km
  limit p_limit;
$$;

-- ---- RLS + grants ----
alter table public.alert_settings enable row level security;
alter table public.responders enable row level security;
alter table public.notifications enable row level security;
create policy "operators read" on public.alert_settings for select to authenticated using (true);
create policy "operators edit" on public.alert_settings for update to authenticated using (true) with check (true);
create policy "dashboard read" on public.responders for select to anon, authenticated using (true);
create policy "operators insert" on public.responders for insert to authenticated with check (true);
create policy "operators edit" on public.responders for update to authenticated using (true) with check (true);
create policy "operators delete" on public.responders for delete to authenticated using (true);
create policy "operators read" on public.notifications for select to authenticated using (true);
create policy "operators edit cameras" on public.cameras for update to authenticated using (true) with check (true);

grant select on public.responders to anon;
grant select, insert, update, delete on public.responders to authenticated;
grant select, update (enabled, test_mode, test_numbers, team_sms_numbers, operator_phone, twilio_account_sid, twilio_from_number, responder_radius_km, updated_at) on public.alert_settings to authenticated;
grant select on public.alert_settings to authenticated;
grant select on public.notifications to authenticated;
grant update (lat, lng) on public.cameras to authenticated;
grant select on public.cameras, public.incidents, public.detection_runs, public.detection_events to authenticated;
grant all on public.alert_settings, public.responders, public.notifications to service_role;
grant usage, select on all sequences in schema public to service_role, authenticated;
grant execute on function public.nearest_responders(text, int) to anon, authenticated, service_role;

-- ---- new incident -> alerts Edge Function ----
-- The URL names this project: change ffaoqffqrydnyikjctph when deploying to another Supabase project.
create or replace function private.notify_new_incident() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform net.http_post(
    url := 'https://ffaoqffqrydnyikjctph.supabase.co/functions/v1/alerts',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-alerts-secret', (select trigger_secret from private.alert_secrets where id = 1)),
    body := jsonb_build_object('action', 'auto', 'incident_id', new.id),
    timeout_milliseconds := 20000);
  return new;
end $$;
create trigger incidents_alert after insert on public.incidents for each row execute function private.notify_new_incident();

-- incidents already uploaded: waiting for an operator
update public.incidents set dispatch_status = 'Awaiting review';

-- approximate camera positions (barangay centres, Batangas City): edit in the dashboard
update public.cameras c set lat = v.lat, lng = v.lng from (values
  ('CAM-001', 13.7830, 121.0730), ('CAM-002', 13.7865, 121.0820), ('CAM-003', 13.7690, 121.0420), ('CAM-004', 13.7575, 121.0555),
  ('CAM-005', 13.7520, 121.0440), ('CAM-006', 13.7640, 121.0610), ('CAM-007', 13.7740, 121.0650), ('CAM-008', 13.7600, 121.0750)
) as v(id, lat, lng) where c.id = v.id;
