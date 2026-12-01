-- "People online" in the dashboard's top bar. Each open dashboard calls presence_ping() every 30 s; anyone seen in
-- the last 75 s counts as online. The table has no policies: it is only reached through these two functions,
-- which work for active staff only, so nobody can list who is online, only how many.

create table if not exists public.staff_presence (
  user_id uuid primary key references auth.users(id) on delete cascade,
  last_seen timestamptz not null default now()
);
alter table public.staff_presence enable row level security;
revoke all on public.staff_presence from anon, authenticated;

create or replace function public.presence_ping() returns integer
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or not public.is_staff() then return 0; end if;
  insert into public.staff_presence (user_id, last_seen) values (auth.uid(), now())
    on conflict (user_id) do update set last_seen = excluded.last_seen;
  delete from public.staff_presence where last_seen < now() - interval '1 day';   -- keeps the table small
  return (select count(*)::int from public.staff_presence where last_seen > now() - interval '75 seconds');
end $$;

-- signing out leaves at once instead of after 75 s
create or replace function public.presence_leave() returns void
language sql security definer set search_path = public as $$
  delete from public.staff_presence where user_id = auth.uid();
$$;

revoke execute on function public.presence_ping(), public.presence_leave() from public, anon;
grant execute on function public.presence_ping(), public.presence_leave() to authenticated;
