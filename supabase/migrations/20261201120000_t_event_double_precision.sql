-- incidents.t_event and detection_events.t: real (float4) -> double precision.
--
-- A live camera's t_event is Unix time (~1.8e9 s). A real keeps 24 bits of it: every value was rounded to a multiple
-- of 128 s. That broke two things:
--   - upload_supabase.py never recognised the alerts it had uploaded (it compares exact values), so every run took
--     every alert in the folder for new and uploaded its files again: new alerts reached the dashboard 30-50 min late.
--   - unique (source, t_event) compared rounded values: a second alert from one scanner run within the same 128 s was
--     dropped as a duplicate.
-- Existing rows get their exact value back from the snapshot name the detector gave them (<...>_<t_event>s.jpg).
-- detection_events.t has no such name; its rows keep the rounded value.

alter table public.incidents alter column t_event type double precision;
alter table public.detection_events alter column t type double precision;

update public.incidents
   set t_event = substring(footage_ref from '_([0-9]+(?:\.[0-9]+)?)s\.jpg$')::double precision
 where footage_ref ~ '_[0-9]+(\.[0-9]+)?s\.jpg$'
   and t_event is distinct from substring(footage_ref from '_([0-9]+(?:\.[0-9]+)?)s\.jpg$')::double precision;
