-- Incident logs: close incidents with an outcome, and remove (archive) them in bulk, from the dashboard.
-- Staff have no UPDATE on incidents; these two functions are the only way in, each checks the caller's role and writes
-- what it did to admin_audit. Additive: no table, policy or existing function changes.

-- close_incidents: an operator closes one or more incidents with an outcome.
--   successful  -> dispatch_status 'Checked'
--   real        -> 'Checked' and verdict 'real'         (Verified; collected for training as a real accident)
--   false_alarm -> 'Checked' and verdict 'false_alarm'  (False Alerts; collected as a false alarm)
--   failed      -> 'Response failed' (the response could not be completed; verdict unchanged)
-- Returns how many incidents changed. Archived incidents are left alone.
create or replace function public.close_incidents(p_ids text[], p_outcome text) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  v_count integer;
  v_verdict text := case p_outcome when 'real' then 'real' when 'false_alarm' then 'false_alarm' end;
begin
  if not public.is_staff('operator') then
    raise exception 'only operators and admins can close incidents' using errcode = '42501';
  end if;
  if p_outcome is null or p_outcome not in ('successful', 'real', 'false_alarm', 'failed') then
    raise exception 'outcome must be successful, real, false_alarm or failed' using errcode = '22023';
  end if;
  if coalesce(array_length(p_ids, 1), 0) = 0 or array_length(p_ids, 1) > 500 then
    raise exception 'give 1 to 500 incident ids' using errcode = '22023';
  end if;
  update public.incidents
     set dispatch_status = case when p_outcome = 'failed' then 'Response failed' else 'Checked' end,
         reviewed_at = now(),
         reviewed_by = auth.uid(),
         verdict = coalesce(v_verdict, verdict),
         verdict_by = case when v_verdict is null then verdict_by else auth.uid() end,
         verdict_at = case when v_verdict is null then verdict_at else now() end
   where id = any(p_ids) and archived_at is null;
  get diagnostics v_count = row_count;
  insert into public.admin_audit (actor, actor_name, action, target, detail)
  values (auth.uid(), (select full_name from public.staff where user_id = auth.uid()), 'close incidents',
          array_to_string(p_ids[1:5], ', ') || case when array_length(p_ids, 1) > 5 then format(' and %s more', array_length(p_ids, 1) - 5) else '' end,
          jsonb_build_object('outcome', p_outcome, 'count', v_count, 'ids', to_jsonb(p_ids)));
  return v_count;
end $$;

-- archive_incidents: an admin removes incidents from the logs (archived_at), or restores them (p_restore).
-- Nothing is deleted: rows, clips, verdicts and messages stay, and training still uses their verdicts.
create or replace function public.archive_incidents(p_ids text[], p_restore boolean default false) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  v_count integer;
begin
  if not public.is_staff('admin') then
    raise exception 'only admins can remove incidents' using errcode = '42501';
  end if;
  if coalesce(array_length(p_ids, 1), 0) = 0 or array_length(p_ids, 1) > 500 then
    raise exception 'give 1 to 500 incident ids' using errcode = '22023';
  end if;
  update public.incidents
     set archived_at = case when p_restore then null else now() end
   where id = any(p_ids) and (archived_at is null) = not p_restore;
  get diagnostics v_count = row_count;
  insert into public.admin_audit (actor, actor_name, action, target, detail)
  values (auth.uid(), (select full_name from public.staff where user_id = auth.uid()),
          case when p_restore then 'restore incidents' else 'remove incidents' end,
          array_to_string(p_ids[1:5], ', ') || case when array_length(p_ids, 1) > 5 then format(' and %s more', array_length(p_ids, 1) - 5) else '' end,
          jsonb_build_object('count', v_count, 'ids', to_jsonb(p_ids)));
  return v_count;
end $$;

revoke all on function public.close_incidents(text[], text) from public, anon;
revoke all on function public.archive_incidents(text[], boolean) from public, anon;
grant execute on function public.close_incidents(text[], text) to authenticated;
grant execute on function public.archive_incidents(text[], boolean) to authenticated;
