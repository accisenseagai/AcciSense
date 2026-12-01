-- Tests for public.claim_dispatch (migration 20261201110000_dispatch_hardening.sql).
--
-- Run against a LOCAL database that has every migration applied, never the live project:
--   psql "$LOCAL_DB_URL" -v ON_ERROR_STOP=1 -f supabase/tests/dispatch_hardening.test.sql
-- Everything runs in one transaction that is rolled back, and the new-incident alert trigger is switched off
-- inside it, so no fixture reaches the alerts function. A failed check stops the run with "assert failed: ...".

begin;

do $$ begin
  if exists (select 1 from pg_trigger where tgname = 'incidents_alert' and tgrelid = 'public.incidents'::regclass) then
    execute 'alter table public.incidents disable trigger incidents_alert';
  end if;
end $$;

-- ---- fixtures ----
update public.alert_settings set test_mode = false, responder_radius_km = 15 where id = 1;
insert into public.cameras (id, name, lat, lng) values
  ('T-CAM', 'test camera', 13.7565, 121.0583),
  ('DEMO-T-CAM', 'demo camera', 13.7565, 121.0583);
-- distances from T-CAM: near1 ~1 km, near2 ~2 km, near3 ~3 km, mid ~10 km, far ~40 km
insert into public.responders (name, type, hotline, sms_number, lat, lng, active) values
  ('T near1', 'hospital', '+639000000001', null, 13.7655, 121.0583, true),
  ('T near2', 'police',   '+639000000002', null, 13.7745, 121.0583, true),
  ('T near3', 'fire',     '+639000000003', null, 13.7835, 121.0583, true),
  ('T mid',   'rescue',   '+639000000004', null, 13.8465, 121.0583, true),
  ('T far',   'hospital', '+639000000005', null, 14.1165, 121.0583, true),
  ('T off',   'hospital', '+639000000006', null, 13.7600, 121.0583, false),
  ('T sms',   'clinic',   null, '+639000000007',  13.7610, 121.0583, true);
insert into public.incidents (id, camera_id, is_test) values
  ('T-1', 'T-CAM', false), ('T-2', 'T-CAM', false), ('T-3', 'T-CAM', false), ('T-4', 'T-CAM', false),
  ('T-5', 'T-CAM', false), ('T-6', 'T-CAM', false), ('T-TEST', 'T-CAM', true), ('T-DEMO', 'DEMO-T-CAM', false);

create function pg_temp.rid(p_name text) returns bigint language sql as $$ select id from public.responders where name = p_name $$;
create function pg_temp.claim(p_incident text, p_action text, p_source text, p_user uuid default null, p_key text default null, p_responder bigint default null)
returns jsonb language sql as $$ select public.claim_dispatch(p_incident, p_action, p_source, p_user, p_key, p_responder) $$;

do $$
declare
  op constant uuid := '00000000-0000-0000-0000-00000000000a';
  op2 constant uuid := '00000000-0000-0000-0000-00000000000b';
  r jsonb;
  n int;
begin
  -- 1. automatic alert: once per incident
  r := pg_temp.claim('T-1', 'auto', 'trigger');
  assert (r->>'ok')::boolean and r->>'status' = 'claimed' and not (r->>'test_mode')::boolean, 'first auto is claimed for real: ' || r::text;
  r := pg_temp.claim('T-1', 'auto', 'trigger');
  assert r->>'status' = 'duplicate' and (r->>'http')::int = 409, 'second trigger auto is a duplicate: ' || r::text;
  r := pg_temp.claim('T-1', 'auto', 'operator', op, 'key-auto-0001');
  assert r->>'status' = 'duplicate', 'operator auto after the trigger is a duplicate: ' || r::text;
  -- once it failed, a retry is allowed
  update public.dispatch_requests set status = 'failed', finished_at = now() where incident_id = 'T-1' and status = 'claimed';
  r := pg_temp.claim('T-1', 'auto', 'operator', op, 'key-auto-0002');
  assert (r->>'ok')::boolean, 'auto retry after a failure is claimed: ' || r::text;

  -- 2. the same click twice is processed once, and the replay records nothing
  select count(*) into n from public.dispatch_requests;
  r := pg_temp.claim('T-1', 'auto', 'operator', op, 'key-auto-0002');
  assert r->>'status' = 'duplicate' and (r->>'http')::int = 409, 'replayed request_key is a duplicate: ' || r::text;
  assert (select count(*) from public.dispatch_requests) = n, 'a replayed request_key adds no row';

  -- 3. responder validation for voice / bridge
  r := pg_temp.claim('T-2', 'voice', 'operator', op, 'key-voice-001', null);
  assert r->>'status' = 'rejected' and (r->>'http')::int = 400, 'voice without a responder is rejected: ' || r::text;
  r := pg_temp.claim('T-2', 'voice', 'operator', op, 'key-voice-002', pg_temp.rid('T off'));
  assert r->>'status' = 'rejected', 'inactive responder is rejected: ' || r::text;
  r := pg_temp.claim('T-2', 'voice', 'operator', op, 'key-voice-003', pg_temp.rid('T sms'));
  assert r->>'status' = 'rejected', 'responder without a hotline is rejected: ' || r::text;
  r := pg_temp.claim('T-2', 'voice', 'operator', op, 'key-voice-004', pg_temp.rid('T far'));
  assert r->>'status' = 'rejected' and r->>'reason' like '%not near%', 'far responder (not top 3, outside radius) is rejected: ' || r::text;
  r := pg_temp.claim('T-2', 'voice', 'operator', op, 'key-voice-005', pg_temp.rid('T mid'));
  assert (r->>'ok')::boolean, 'responder within the radius is accepted: ' || r::text;
  r := pg_temp.claim('T-2', 'bridge', 'operator', op, 'key-voice-006', pg_temp.rid('T near1'));
  assert (r->>'ok')::boolean, 'nearest responder is accepted for a bridge: ' || r::text;
  -- the 3 nearest are accepted even beyond the radius (the dashboard offers them). Ranked with the sms-only
  -- responder, as the dashboard ranks them: T sms, T near1, T near2 | T near3 is 4th.
  update public.alert_settings set responder_radius_km = 0.5 where id = 1;
  r := pg_temp.claim('T-2', 'voice', 'operator', op, 'key-voice-007', pg_temp.rid('T near2'));
  assert (r->>'ok')::boolean, 'third nearest is accepted outside the radius: ' || r::text;
  r := pg_temp.claim('T-2', 'voice', 'operator', op, 'key-voice-008', pg_temp.rid('T near3'));
  assert r->>'status' = 'rejected', 'fourth nearest outside the radius is rejected: ' || r::text;
  update public.alert_settings set responder_radius_km = 15 where id = 1;

  -- 4. one call per responder per incident every 2 minutes
  r := pg_temp.claim('T-2', 'voice', 'operator', op2, 'key-gap-0001', pg_temp.rid('T near1'));
  assert r->>'status' = 'rate_limited' and (r->>'http')::int = 429, 'second call to the same responder within 2 min is limited: ' || r::text;
  update public.dispatch_requests set created_at = now() - interval '3 minutes' where incident_id = 'T-2' and responder_id = pg_temp.rid('T near1');
  r := pg_temp.claim('T-2', 'voice', 'operator', op2, 'key-gap-0002', pg_temp.rid('T near1'));
  assert (r->>'ok')::boolean, 'after 2 minutes the responder can be called again: ' || r::text;

  -- 5. at most 5 operator sends per incident (T-2 now has 4 accepted operator sends)
  r := pg_temp.claim('T-2', 'voice', 'operator', op2, 'key-cap-0001', pg_temp.rid('T near3'));
  assert (r->>'ok')::boolean, 'fifth operator send is accepted: ' || r::text;
  r := pg_temp.claim('T-2', 'auto', 'operator', op2, 'key-cap-0002');
  assert r->>'status' = 'rate_limited' and r->>'reason' like '%per incident%', 'sixth operator send on one incident is limited: ' || r::text;

  -- 6. at most 10 sends per operator in 10 minutes (op has 4 accepted so far; refused ones do not count)
  select count(*) into n from public.dispatch_requests where requested_by = op and status in ('claimed', 'sent', 'failed');
  assert n = 4, 'op has 4 accepted sends, got ' || n;
  for i in 1..6 loop
    r := pg_temp.claim(case when i <= 3 then 'T-3' else 'T-4' end, 'voice', 'operator', op, 'key-op-000' || i,
                       pg_temp.rid(case i % 3 when 0 then 'T near1' when 1 then 'T near2' else 'T near3' end));
    assert (r->>'ok')::boolean, 'operator send ' || i || ' accepted: ' || r::text;
  end loop;
  r := pg_temp.claim('T-5', 'auto', 'operator', op, 'key-op-0011');
  assert r->>'status' = 'rate_limited' and r->>'reason' like '%per operator%', 'eleventh send by one operator is limited: ' || r::text;

  -- 7. test incidents and DEMO- cameras are always test mode, and never count as real
  r := pg_temp.claim('T-TEST', 'auto', 'operator', op2, 'key-test-001');
  assert (r->>'ok')::boolean and (r->>'force_test')::boolean and (r->>'test_mode')::boolean, 'is_test incident is forced to test mode: ' || r::text;
  r := pg_temp.claim('T-DEMO', 'auto', 'trigger');
  assert (r->>'force_test')::boolean, 'DEMO- camera is forced to test mode: ' || r::text;
  r := pg_temp.claim('T-6', 'auto', 'trigger');
  assert not (r->>'force_test')::boolean, 'a real incident is not forced to test mode: ' || r::text;
  delete from public.dispatch_requests where incident_id = 'T-6';

  -- 8. global cap on real sends: 30 per 10 minutes, also for the trigger; test mode is not capped
  insert into public.dispatch_requests (incident_id, action, source, status, test_mode)
    select 'T-5', 'voice', 'trigger', 'sent', false from generate_series(1, 30 - (
      select count(*) from public.dispatch_requests where not test_mode and status in ('claimed', 'sent', 'failed') and created_at > now() - interval '10 minutes')::int);
  r := pg_temp.claim('T-6', 'auto', 'trigger');
  assert r->>'status' = 'rate_limited' and r->>'reason' like '%real alerts%', 'real send over the global cap is limited: ' || r::text;
  update public.alert_settings set test_mode = true where id = 1;
  r := pg_temp.claim('T-6', 'auto', 'trigger');
  assert (r->>'ok')::boolean and (r->>'test_mode')::boolean, 'in test mode the global cap does not apply: ' || r::text;
  update public.alert_settings set test_mode = false where id = 1;

  -- 9. a claim never finished stops blocking after 5 minutes
  update public.dispatch_requests set created_at = now() - interval '6 minutes' where incident_id = 'T-6' and status = 'claimed';
  delete from public.dispatch_requests where source = 'trigger' and incident_id = 'T-5';   -- lift the global cap
  r := pg_temp.claim('T-6', 'auto', 'trigger');
  assert (r->>'ok')::boolean, 'a stale claim no longer blocks: ' || r::text;
  assert exists (select 1 from public.dispatch_requests where incident_id = 'T-6' and status = 'failed' and reason = 'never finished'), 'the stale claim is marked failed';

  -- 10. every refusal is recorded
  assert (select count(*) from public.dispatch_requests where status in ('duplicate', 'rejected', 'rate_limited')) >= 9, 'refusals are recorded';

  -- 11. unknown incident, bad input
  r := pg_temp.claim('T-NOPE', 'auto', 'trigger');
  assert r->>'status' = 'rejected' and (r->>'http')::int = 404, 'unknown incident: ' || r::text;
  begin
    perform pg_temp.claim('T-1', 'sms', 'trigger');
    assert false, 'an invalid action raises';
  exception when raise_exception then null;
  end;
  begin
    perform pg_temp.claim('T-1', 'auto', 'operator', null, 'key-anon-0001');
    assert false, 'an operator request without requested_by raises';
  exception when raise_exception then null;
  end;

  -- 12. only the service role can claim, and only staff can read the log
  assert not has_function_privilege('anon', 'public.claim_dispatch(text, text, text, uuid, text, bigint)', 'execute'), 'anon cannot claim';
  assert not has_function_privilege('authenticated', 'public.claim_dispatch(text, text, text, uuid, text, bigint)', 'execute'), 'authenticated cannot claim';
  assert has_function_privilege('service_role', 'public.claim_dispatch(text, text, text, uuid, text, bigint)', 'execute'), 'service_role can claim';
  assert not has_table_privilege('anon', 'public.dispatch_requests', 'select'), 'anon cannot read dispatch_requests';
  assert not has_table_privilege('authenticated', 'public.dispatch_requests', 'insert,update,delete,truncate'), 'authenticated cannot write dispatch_requests';
  assert has_table_privilege('authenticated', 'public.dispatch_requests', 'select'), 'authenticated can read (RLS: staff only)';

  raise notice 'dispatch_hardening: all checks passed';
end $$;

rollback;
