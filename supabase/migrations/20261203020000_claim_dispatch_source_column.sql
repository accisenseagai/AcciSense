-- nearest_responders gained a 13th column (source, 20261202120000_demo_responders), so claim_dispatch's
-- alias list named that text column "rank" and "near.rank <= 3" raised text <= integer: every operator
-- voice / bridge call failed. Same function, alias list with source added.

create or replace function public.claim_dispatch(
  p_incident_id text,
  p_action text,
  p_source text,
  p_requested_by uuid default null,
  p_request_key text default null,
  p_responder_id bigint default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  -- limits: change here, then redeploy this function
  c_call_gap constant interval := interval '2 minutes';      -- voice / bridge to one responder for one incident
  c_manual_per_incident constant int := 5;                    -- operator sends per incident
  c_per_operator constant int := 10;                          -- operator sends per 10 minutes
  c_real_global constant int := 30;                           -- real (not test) sends per 10 minutes, everyone
  c_window constant interval := interval '10 minutes';
  c_stale constant interval := interval '5 minutes';          -- a claim never finished (function crashed)
  v_incident record;
  v_settings record;
  v_force_test boolean;
  v_test boolean;
  v_existing record;
  v_status text;
  v_reason text;
  v_http int;
  v_id bigint;
begin
  if p_action not in ('auto', 'voice', 'bridge') or p_source not in ('trigger', 'operator') then
    raise exception 'claim_dispatch: invalid action % or source %', p_action, p_source;
  end if;
  if p_source = 'operator' and p_requested_by is null then
    raise exception 'claim_dispatch: an operator request needs requested_by';
  end if;

  perform pg_advisory_xact_lock(hashtext('accisense.claim_dispatch'));

  select id, camera_id, is_test into v_incident from public.incidents where id = p_incident_id;
  if not found then
    return jsonb_build_object('ok', false, 'status', 'rejected', 'reason', 'no such incident', 'http', 404);
  end if;
  select test_mode, responder_radius_km into v_settings from public.alert_settings where id = 1;
  v_force_test := coalesce(v_incident.is_test, false) or coalesce(v_incident.camera_id, '') like 'DEMO-%';
  v_test := v_force_test or coalesce(v_settings.test_mode, true);

  -- the same click again (a retried request): answer with what happened the first time, record nothing new
  if p_request_key is not null then
    select id, status, reason into v_existing from public.dispatch_requests
      where requested_by = p_requested_by and request_key = p_request_key;
    if found then
      return jsonb_build_object('ok', false, 'status', 'duplicate', 'http', 409, 'dispatch_id', v_existing.id,
        'reason', format('this request was already received (%s)', v_existing.status));
    end if;
  end if;

  -- a claim left unfinished for minutes no longer blocks a retry
  update public.dispatch_requests set status = 'failed', reason = 'never finished', finished_at = now()
    where incident_id = p_incident_id and status = 'claimed' and created_at < now() - c_stale;

  if p_action = 'auto' then
    if exists (select 1 from public.dispatch_requests where incident_id = p_incident_id and action = 'auto' and status in ('claimed', 'sent')) then
      v_status := 'duplicate'; v_http := 409; v_reason := 'the automatic alert for this incident already went out';
    end if;
  else
    if p_responder_id is null then
      v_status := 'rejected'; v_http := 400; v_reason := 'no responder with a hotline found near this camera';
    elsif not exists (
      select 1 from public.responders r where r.id = p_responder_id and r.active and r.hotline is not null
    ) then
      v_status := 'rejected'; v_http := 400; v_reason := 'this responder is switched off or has no hotline';
    elsif not exists (
      -- what the dashboard offers (the 3 nearest), or anyone within the alert radius
      select 1
      from public.nearest_responders(v_incident.camera_id, 50)
           with ordinality as near(id, name, type, hotline, sms_number, lat, lng, address, distance_km, duration_min, straight_km, by_road, source, rank)
      where near.id = p_responder_id and (near.rank <= 3 or near.distance_km <= coalesce(v_settings.responder_radius_km, 15))
    ) then
      v_status := 'rejected'; v_http := 400; v_reason := 'this responder is not near this incident''s camera';
    elsif exists (
      select 1 from public.dispatch_requests
      where incident_id = p_incident_id and action in ('voice', 'bridge') and responder_id = p_responder_id
        and status in ('claimed', 'sent') and created_at > now() - c_call_gap
    ) then
      v_status := 'rate_limited'; v_http := 429; v_reason := 'this responder was called about this incident less than 2 minutes ago';
    end if;
  end if;

  if v_status is null and p_source = 'operator' then
    if (select count(*) from public.dispatch_requests
        where incident_id = p_incident_id and source = 'operator' and status in ('claimed', 'sent', 'failed')) >= c_manual_per_incident then
      v_status := 'rate_limited'; v_http := 429; v_reason := format('at most %s calls or alerts per incident from the dashboard', c_manual_per_incident);
    elsif (select count(*) from public.dispatch_requests
           where requested_by = p_requested_by and status in ('claimed', 'sent', 'failed') and created_at > now() - c_window) >= c_per_operator then
      v_status := 'rate_limited'; v_http := 429; v_reason := format('at most %s calls or alerts per operator in 10 minutes', c_per_operator);
    end if;
  end if;

  if v_status is null and not v_test then
    if (select count(*) from public.dispatch_requests
        where not test_mode and status in ('claimed', 'sent', 'failed') and created_at > now() - c_window) >= c_real_global then
      v_status := 'rate_limited'; v_http := 429; v_reason := format('more than %s real alerts in 10 minutes: paused, check the detector', c_real_global);
    end if;
  end if;

  insert into public.dispatch_requests (incident_id, action, source, requested_by, request_key, responder_id, status, reason, test_mode, finished_at)
  values (p_incident_id, p_action, p_source, p_requested_by, p_request_key, p_responder_id,
          coalesce(v_status, 'claimed'), v_reason, v_test, case when v_status is null then null else now() end)
  returning id into v_id;

  return jsonb_build_object('ok', v_status is null, 'status', coalesce(v_status, 'claimed'), 'reason', v_reason,
    'http', coalesce(v_http, 200), 'dispatch_id', v_id, 'force_test', v_force_test, 'test_mode', v_test);
end;
$$;
revoke all on function public.claim_dispatch(text, text, text, uuid, text, bigint) from public, anon, authenticated;
grant execute on function public.claim_dispatch(text, text, text, uuid, text, bigint) to service_role;
