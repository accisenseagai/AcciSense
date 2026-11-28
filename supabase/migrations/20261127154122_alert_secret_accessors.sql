create or replace function public.alert_secrets_get()
returns table (twilio_auth_token text, trigger_secret text)
language sql stable security definer set search_path = '' as $$
  select s.twilio_auth_token, s.trigger_secret from private.alert_secrets s where s.id = 1;
$$;
create or replace function public.alert_secrets_set_token(p_token text)
returns void language sql security definer set search_path = '' as $$
  update private.alert_secrets set twilio_auth_token = nullif(p_token, '') where id = 1;
$$;
revoke all on function public.alert_secrets_get() from public, anon, authenticated;
revoke all on function public.alert_secrets_set_token(text) from public, anon, authenticated;
grant execute on function public.alert_secrets_get() to service_role;
grant execute on function public.alert_secrets_set_token(text) to service_role;
