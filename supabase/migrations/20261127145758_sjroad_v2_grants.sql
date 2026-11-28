grant usage on schema public to anon, authenticated, service_role;
grant select on public.cameras, public.incidents, public.detection_runs, public.detection_events to anon, authenticated;
grant select, insert, update, delete on public.cameras, public.incidents, public.detection_runs, public.detection_events to service_role;
grant usage, select on all sequences in schema public to service_role;
