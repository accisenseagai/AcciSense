-- Admin activity log and staff sign-in overview for Settings > Users.
--
-- admin_audit: append-only. Rows come from triggers (settings, cameras, camera addresses, responders: changed by a
-- signed-in user, so auth.uid() names them) and from the alerts Edge Function (staff invites, role and access
-- changes, password links: it passes the admin who asked). Admins can read it; nobody can edit or delete it
-- through the API.

create table if not exists public.admin_audit (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor uuid,
  actor_name text,
  action text not null,
  target text,
  detail jsonb not null default '{}'::jsonb
);
create index if not exists admin_audit_at on public.admin_audit (at desc);

alter table public.admin_audit enable row level security;
create policy "admins read audit" on public.admin_audit for select to authenticated using (public.is_staff('admin'));
revoke insert, update, delete, truncate on public.admin_audit from anon, authenticated;

create or replace function public.audit_change() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  who uuid := auth.uid();
  name text;
  changed jsonb := '{}'::jsonb;
  k text;
  old_row jsonb := case when tg_op = 'INSERT' then '{}'::jsonb else to_jsonb(old) end;
  new_row jsonb := case when tg_op = 'DELETE' then '{}'::jsonb else to_jsonb(new) end;
begin
  if who is null then return null; end if;             -- service jobs (gateway, detector) are not admin actions
  select s.full_name into name from public.staff s where s.user_id = who;
  for k in select jsonb_object_keys(old_row || new_row) loop
    continue when k in ('updated_at', 'link_stats');
    if (old_row -> k) is distinct from (new_row -> k) then
      -- secrets and RTSP addresses (they can hold camera passwords) are logged as changed, never with their value
      changed := changed || jsonb_build_object(k, case when k in ('rtsp_url', 'twilio_auth_token') then '"(changed)"'::jsonb
                                                       else jsonb_build_object('from', old_row -> k, 'to', new_row -> k) end);
    end if;
  end loop;
  if changed = '{}'::jsonb then return null; end if;
  insert into public.admin_audit (actor, actor_name, action, target, detail)
  values (who, name, lower(tg_op) || ' ' || tg_table_name,
          coalesce(new_row ->> 'name', old_row ->> 'name', new_row ->> 'id', old_row ->> 'id', new_row ->> 'camera_id', old_row ->> 'camera_id'),
          changed);
  return null;
end $$;
revoke execute on function public.audit_change() from public, anon, authenticated;

create trigger audit_alert_settings after update on public.alert_settings for each row execute function public.audit_change();
create trigger audit_cameras after insert or update or delete on public.cameras for each row execute function public.audit_change();
create trigger audit_camera_sources after insert or update or delete on public.camera_sources for each row execute function public.audit_change();
create trigger audit_responders after update or delete on public.responders for each row execute function public.audit_change();

-- Last sign-in and whether the invite was ever used, for admins only (auth.users is not on the API).
create or replace function public.staff_overview()
returns table (user_id uuid, last_sign_in_at timestamptz, invited_at timestamptz, confirmed boolean, banned boolean)
language sql stable security definer set search_path = '' as $$
  select u.id, u.last_sign_in_at, u.invited_at, u.email_confirmed_at is not null, coalesce(u.banned_until > now(), false)
  from auth.users u join public.staff s on s.user_id = u.id
  where public.is_staff('admin');
$$;
revoke execute on function public.staff_overview() from public, anon;
grant execute on function public.staff_overview() to authenticated;

grant select on public.admin_audit to authenticated;   -- rows still limited to admins by the policy above
