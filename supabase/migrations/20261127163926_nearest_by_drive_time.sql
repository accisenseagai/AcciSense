-- Nearest = shortest DRIVE TIME where a route is known. Responders without a route yet get an estimate:
-- straight line x 1.4 (city road factor) at 30 km/h  ->  straight_km x 2.8 minutes.
create or replace function public.nearest_responders(p_camera_id text, p_limit int default 3)
returns table (id bigint, name text, type text, hotline text, sms_number text, lat double precision, lng double precision, address text,
               distance_km double precision, duration_min double precision, straight_km double precision, by_road boolean)
language sql stable security invoker set search_path = public as $$
  with cand as (
    select r.*, 6371 * 2 * asin(sqrt(power(sin(radians(r.lat - c.lat) / 2), 2)
                + cos(radians(c.lat)) * cos(radians(r.lat)) * power(sin(radians(r.lng - c.lng) / 2), 2))) as straight
    from public.responders r, public.cameras c
    where c.id = p_camera_id and c.lat is not null and r.active and (r.hotline is not null or r.sms_number is not null)
  )
  select cand.id, cand.name, cand.type, cand.hotline, cand.sms_number, cand.lat, cand.lng, cand.address,
         coalesce(rt.distance_km, cand.straight) as distance_km, rt.duration_min, cand.straight as straight_km, rt.distance_km is not null as by_road
  from cand left join public.responder_routes rt on rt.camera_id = p_camera_id and rt.responder_id = cand.id
  order by coalesce(rt.duration_min, cand.straight * 2.8)
  limit p_limit;
$$;
