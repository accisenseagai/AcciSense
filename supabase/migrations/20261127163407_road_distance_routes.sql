-- road distance / drive time from each camera to its candidate responders (OSRM table service, computed by the alerts Edge Function)
create table public.responder_routes (
  camera_id text not null references public.cameras (id) on delete cascade,
  responder_id bigint not null references public.responders (id) on delete cascade,
  distance_km double precision not null,
  duration_min double precision not null,
  computed_at timestamptz not null default now(),
  primary key (camera_id, responder_id)
);
alter table public.responder_routes enable row level security;
create policy "dashboard read" on public.responder_routes for select to anon, authenticated using (true);
grant select on public.responder_routes to anon, authenticated;
grant all on public.responder_routes to service_role;

alter table public.alert_settings add column routing_url text not null default 'https://router.project-osrm.org';
grant update (routing_url) on public.alert_settings to authenticated;

drop function public.nearest_responders(text, int);
-- Nearest by ROAD distance where a route is known; responders without one yet are ranked by straight-line distance x 1.4
-- (a typical city road factor) so a half-computed list still sorts sensibly. by_road tells which is which.
create function public.nearest_responders(p_camera_id text, p_limit int default 3)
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
  order by coalesce(rt.distance_km, cand.straight * 1.4)
  limit p_limit;
$$;
grant execute on function public.nearest_responders(text, int) to anon, authenticated, service_role;
