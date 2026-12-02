-- Hackathon demo phones (docs/superpowers/specs/2026-12-02-hackathon-demo-phones-design.md).
-- Three team phones are stored as responders with source = 'demo'. The nearest-responder checker keeps the two
-- worlds apart: a DEMO- camera (Settings > Hackathon AI run) only ever sees demo responders, and every other camera
-- never sees them, so a real crash can never reach a demo phone and a demo run can never reach a real responder.

alter table public.responders drop constraint responders_source_check;
alter table public.responders add constraint responders_source_check check (source in ('osm', 'manual', 'demo'));

drop function public.nearest_responders(text, int);
create function public.nearest_responders(p_camera_id text, p_limit int default 3)
returns table (id bigint, name text, type text, hotline text, sms_number text, lat double precision, lng double precision,
               address text, distance_km double precision, duration_min double precision, straight_km double precision,
               by_road boolean, source text)
language sql stable set search_path = public as $$
  with cand as (
    select r.*, 6371 * 2 * asin(sqrt(power(sin(radians(r.lat - c.lat) / 2), 2)
                + cos(radians(c.lat)) * cos(radians(r.lat)) * power(sin(radians(r.lng - c.lng) / 2), 2))) as straight
    from public.responders r, public.cameras c
    where c.id = p_camera_id and c.lat is not null and r.active and (r.hotline is not null or r.sms_number is not null)
      and (r.source = 'demo') = (p_camera_id like 'DEMO-%')
  )
  select cand.id, cand.name, cand.type, cand.hotline, cand.sms_number, cand.lat, cand.lng, cand.address,
         coalesce(rt.distance_km, cand.straight) as distance_km, rt.duration_min, cand.straight as straight_km,
         rt.distance_km is not null as by_road, cand.source
  from cand left join public.responder_routes rt on rt.camera_id = p_camera_id and rt.responder_id = cand.id
  order by coalesce(rt.duration_min, cand.straight * 2.8)
  limit p_limit;
$$;
revoke execute on function public.nearest_responders(text, int) from public, anon;
grant execute on function public.nearest_responders(text, int) to authenticated, service_role;
