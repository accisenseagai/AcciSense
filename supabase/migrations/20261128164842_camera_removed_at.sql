-- "Delete camera" in the dashboard hides the camera (admins only, through the existing update policy).
-- Incidents keep pointing at it: incidents.camera_id has no cascade, and the history must stay.
alter table public.cameras add column if not exists removed_at timestamptz;
