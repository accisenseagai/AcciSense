create table public.cameras (
  id text primary key,
  name text not null,
  location text,
  location_description text,
  status text not null default 'live' check (status in ('live', 'offline', 'maintenance')),
  x numeric, y numeric
);

create table public.incidents (
  id text primary key,
  date date, "time" text,
  severity text check (severity in ('High', 'Moderate', 'Low')),
  type text, description text,
  camera_id text references public.cameras (id),
  location text, location_description text, x numeric, y numeric,
  footage_ref text,
  dispatch_status text default 'Auto-relayed',
  responder_destination text default 'Nearest emergency responder',
  routing_mode text default 'AI-triggered automatic relay',
  confidence real, medical text, medical_why text, detector_severity text,
  impact real, vehicles int[], box int[], sound_db real, degraded boolean,
  source text, t_event real, reasons text[], kind text, vru boolean, evidence real,
  final_severity text, final_medical text, final_medical_why text, final_confidence real,
  visible_damage text, impact_level text, vehicles_involved int, debris boolean,
  created_at timestamptz not null default now(),
  unique (source, t_event)
);

create table public.detection_runs (
  id bigint generated always as identity primary key,
  source text, finished timestamp,
  frames int, video_seconds real, avg_vehicles_per_frame real, max_vehicles_per_frame int, frames_no_vehicle int,
  tracks_created int, relinks int, track_resets int,
  shake_frames int, low_light_frames int, low_visibility_frames int, scene_cuts int,
  touching_frames int, best_pair_score real,
  candidates int, verified int, rejected int, solo int, damage_model_hits int, alerts int,
  hints text[],
  unique (source, finished)
);

create table public.detection_events (
  id bigint generated always as identity primary key,
  source text, event text, t real, detail text,
  unique (source, event, t, detail)
);

alter table public.cameras enable row level security;
alter table public.incidents enable row level security;
alter table public.detection_runs enable row level security;
alter table public.detection_events enable row level security;
create policy "dashboard read" on public.cameras for select to anon, authenticated using (true);
create policy "dashboard read" on public.incidents for select to anon, authenticated using (true);
create policy "dashboard read" on public.detection_runs for select to anon, authenticated using (true);
create policy "dashboard read" on public.detection_events for select to anon, authenticated using (true);

insert into storage.buckets (id, name, public) values ('snapshots', 'snapshots', true) on conflict (id) do nothing;

insert into public.cameras (id, name, location, location_description, status, x, y) values
  ('CAM-001', 'Laurel Highway', 'Alangilan', 'Northern urban district along the Jose P. Laurel Highway', 'live', 37, 17),
  ('CAM-002', 'STAR Tollway gateway', 'Balagtas', 'Northern gateway area near the STAR Tollway exit and Grand Terminal', 'live', 68, 18),
  ('CAM-003', 'Diversion road', 'Bolbok', 'Western urban area near the diversion road and Bolbok Flyover', 'live', 22, 52),
  ('CAM-004', 'City center crossroads', 'Calicanto', 'Central-western commercial crossroads near the city center', 'live', 40, 45),
  ('CAM-005', 'Port access', 'Cuta', 'Southwestern coastal area adjacent to the Batangas International Port', 'live', 18, 82),
  ('CAM-006', 'Provincial Capitol area', 'Kumintang Ibaba', 'Central residential and institutional area near the Provincial Capitol', 'offline', 53, 58),
  ('CAM-007', 'Northern urban corridor', 'Kumintang Ilaya', 'Central-northern urban area bordering Alangilan and Kumintang Ibaba', 'live', 53, 32),
  ('CAM-008', 'Calumpang River area', 'Libjo', 'Eastern area situated across the Calumpang River', 'maintenance', 82, 51);
