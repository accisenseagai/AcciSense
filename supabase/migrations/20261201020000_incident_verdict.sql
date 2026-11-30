-- Was it a real accident? Operators answer on each incident; the gateway's training_sync.py collects the answered
-- incidents' clips every 10 minutes into the test sets (real -> crash set, false alarm -> no-accident set).
alter table public.incidents add column if not exists verdict text check (verdict in ('real', 'false_alarm'));
alter table public.incidents add column if not exists verdict_by uuid;
alter table public.incidents add column if not exists verdict_at timestamptz;

-- staff have no UPDATE on incidents: the answer goes through this function (operators and admins; null clears it)
create or replace function public.set_incident_verdict(p_id text, p_verdict text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_staff('operator') then
    raise exception 'only operators and admins can mark incidents' using errcode = '42501';
  end if;
  if p_verdict is not null and p_verdict not in ('real', 'false_alarm') then
    raise exception 'verdict must be real or false_alarm' using errcode = '22023';
  end if;
  update public.incidents
     set verdict = p_verdict,
         verdict_by = case when p_verdict is null then null else auth.uid() end,
         verdict_at = case when p_verdict is null then null else now() end
   where id = p_id;
  if not found then
    raise exception 'no incident %', p_id using errcode = 'P0002';
  end if;
end $$;
revoke all on function public.set_incident_verdict(text, text) from public, anon;
grant execute on function public.set_incident_verdict(text, text) to authenticated;
