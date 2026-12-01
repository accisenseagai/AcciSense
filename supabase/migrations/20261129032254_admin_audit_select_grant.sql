-- Applied separately from admin_audit: staff may select admin_audit; rows are still limited to admins by its RLS policy.
grant select on public.admin_audit to authenticated;
