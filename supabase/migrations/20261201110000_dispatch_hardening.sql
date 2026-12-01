-- Dispatch hardening (Phase 1): every automatic alert, automated voice call and bridge call is claimed here first.
--
-- public.dispatch_requests   one row per attempt, accepted or not: who asked, for what, and why it was refused.
-- public.claim_dispatch()     called by the alerts Edge Function (service role only) before anything is sent:
--   - one automatic alert per incident (trigger or "Send automatic alert now"); a failed one may be retried
--   - an operator click is processed once (request_key), even if the browser sends it twice
--   - rate limits (operator requests; the global cap on real sends also covers the trigger)
--   - voice / bridge only to an active responder with a hotline, near this incident's camera
--   - test incidents (is_test) and DEMO- cameras always run in test mode
-- Claims are serialized by one transaction-scoped advisory lock, so two requests cannot both pass a check.
-- Additive only: existing tables, policies and the new-incident trigger are unchanged.

create table public.dispatch_requests (
  id bigint generated always as identity primary key,
  incident_id text not null references public.incidents (id) on delete cascade,
  action text not null check (action in ('auto', 'voice', 'bridge')),
  source text not null check (source in ('trigger', 'operator')),
  requested_by uuid,                     -- the operator (null for the trigger)
  request_key text check (char_length(request_key) between 8 and 100),
  responder_id bigint references public.responders (id) on delete set null,
  status text not null check (status in ('claimed', 'sent', 'failed', 'duplicate', 'rejected', 'rate_limited')),
  reason text,                           -- why it was refused, or what went wrong
  test_mode boolean not null default false,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index dispatch_requests_incident on public.dispatch_requests (incident_id, created_at desc);
create index dispatch_requests_recent on public.dispatch_requests (created_at desc);
create index dispatch_requests_responder on public.dispatch_requests (responder_id);
-- one automatic alert per incident while it is in flight or went out (a failed one can be retried)
create unique index dispatch_requests_one_auto on public.dispatch_requests (incident_id)
  where action = 'auto' and status in ('claimed', 'sent');
-- an operator's click is processed once
create unique index dispatch_requests_request_key on public.dispatch_requests (requested_by, request_key)
  where request_key is not null;

alter table public.notifications add column dispatch_id bigint references public.dispatch_requests (id) on delete set null;
create index notifications_dispatch on public.notifications (dispatch_id);

alter table public.dispatch_requests enable row level security;
create policy "staff read" on public.dispatch_requests for select to authenticated using (public.is_staff());
revoke all on public.dispatch_requests from public, anon, authenticated;
grant select on public.dispatch_requests to authenticated;
grant all on public.dispatch_requests to service_role;
grant usage, select on sequence public.dispatch_requests_id_seq to service_role;

-- Automatic alerts sent before this migration count as sent (or failed, when the call failed),
-- so an old incident is not alerted a second time.
insert into public.dispatch_requests (incident_id, action, source, status, reason, test_mode, created_at, finished_at)
select n.incident_id, 'auto', 'trigger',
       case when i.dispatch_status = 'Call failed' then 'failed' else 'sent' end,
       'recorded from notifications when dispatch_requests was added',
       bool_and(n.test_mode), min(n.created_at), max(n.created_at)
from public.notifications n join public.incidents i on i.id = n.incident_id
where n.purpose = 'auto' and n.status <> 'skipped'
group by n.incident_id, i.dispatch_status;

-- ---- the claim ----
-- Returns jsonb: { ok, status, reason, http, dispatch_id, force_test, test_mode }.
-- http is what the Edge Function answers when ok is false: 409 duplicate, 429 rate limited, 400 rejected, 404 no incident.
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
           with ordinality as near(id, name, type, hotline, sms_number, lat, lng, address, distance_km, duration_min, straight_km, by_road, rank)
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
