-- Per-camera switch: the camera's accident scanner also watches for vehicles hitting people on foot.
-- Off by default; the gateway passes --pedestrians to the camera's detector and restarts it when this changes.
alter table public.cameras
  add column if not exists detect_pedestrians boolean not null default false;

comment on column public.cameras.detect_pedestrians is
  'Accident scanner also watches for vehicles hitting pedestrians (set in camera settings; read by the camera gateway).';
