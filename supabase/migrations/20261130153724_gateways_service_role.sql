-- Applied separately from multi_gateway_youtube: the gateways write their own rows with the service key.
grant select, insert, update, delete on public.gateways to service_role;
