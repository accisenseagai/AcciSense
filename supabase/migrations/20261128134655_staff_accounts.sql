-- Staff accounts: only active staff can read anything; what they can change depends on their role.
--   viewer   reads incidents, cameras, responders, runs, notes, settings
--   operator + calls and checks (through the alerts function) and edits responders
--   admin    + staff accounts (through the alerts function), alert settings and camera positions
create table public.staff (
  user_id uuid primary key references auth.users (id) on delete cascade,
  email text not null,
  full_name text not null,
  role text not null default 'viewer' check (role in ('viewer', 'operator', 'admin')),
  active boolean not null default true,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.staff enable row level security;

-- The caller's role, or null when they are not active staff. security definer so policies can read staff without recursion.
create or replace function public.staff_role() returns text
language sql stable security definer set search_path = '' as $$
  select s.role from public.staff s where s.user_id = auth.uid() and s.active;
$$;
create or replace function public.is_staff(min_role text default 'viewer') returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(array_position(array['viewer', 'operator', 'admin'], public.staff_role())
                  >= array_position(array['viewer', 'operator', 'admin'], min_role), false);
$$;
revoke all on function public.staff_role() from public, anon;
revoke all on function public.is_staff(text) from public, anon;
grant execute on function public.staff_role() to authenticated, service_role;
grant execute on function public.is_staff(text) to authenticated, service_role;

create policy "staff read" on public.staff for select to authenticated using (public.is_staff());
grant select on public.staff to authenticated;
grant all on public.staff to service_role;
-- staff rows are written only by the alerts function (service role): invite, role change, deactivate

-- ---- reads: active staff only, nothing for the public key ----
drop policy "dashboard read" on public.cameras;
drop policy "dashboard read" on public.incidents;
drop policy "dashboard read" on public.detection_runs;
drop policy "dashboard read" on public.detection_events;
drop policy "dashboard read" on public.responders;
drop policy "dashboard read" on public.responder_routes;
create policy "staff read" on public.cameras for select to authenticated using (public.is_staff());
create policy "staff read" on public.incidents for select to authenticated using (public.is_staff());
create policy "staff read" on public.detection_runs for select to authenticated using (public.is_staff());
create policy "staff read" on public.detection_events for select to authenticated using (public.is_staff());
create policy "staff read" on public.responders for select to authenticated using (public.is_staff());
create policy "staff read" on public.responder_routes for select to authenticated using (public.is_staff());
revoke select on public.cameras, public.incidents, public.detection_runs, public.detection_events,
                 public.responders, public.responder_routes from anon;
revoke execute on function public.nearest_responders(text, int) from anon;

drop policy "operators read" on public.alert_settings;
drop policy "operators edit" on public.alert_settings;
create policy "staff read" on public.alert_settings for select to authenticated using (public.is_staff());
create policy "admins edit" on public.alert_settings for update to authenticated using (public.is_staff('admin')) with check (public.is_staff('admin'));

drop policy "operators read" on public.notifications;
create policy "staff read" on public.notifications for select to authenticated using (public.is_staff());

-- ---- writes by role ----
drop policy "operators insert" on public.responders;
drop policy "operators edit" on public.responders;
drop policy "operators delete" on public.responders;
create policy "operators insert" on public.responders for insert to authenticated with check (public.is_staff('operator'));
create policy "operators edit" on public.responders for update to authenticated using (public.is_staff('operator')) with check (public.is_staff('operator'));
create policy "operators delete" on public.responders for delete to authenticated using (public.is_staff('operator'));

drop policy "operators edit cameras" on public.cameras;
create policy "admins edit cameras" on public.cameras for update to authenticated using (public.is_staff('admin')) with check (public.is_staff('admin'));

-- ---- snapshots and clips: private; staff get signed links, the alert SMS gets a week-long signed link ----
update storage.buckets set public = false where id in ('snapshots', 'clips');
create policy "staff read media" on storage.objects for select to authenticated
  using (bucket_id in ('snapshots', 'clips') and public.is_staff());
