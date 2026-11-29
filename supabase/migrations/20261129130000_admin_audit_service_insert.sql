-- The alerts function (service key) records invites, role changes, key saves and test texts in admin_audit; it had no
-- INSERT grant, so those entries were silently dropped. Insert only: the log stays append-only.
grant insert on public.admin_audit to service_role;
grant usage, select on all sequences in schema public to service_role;
