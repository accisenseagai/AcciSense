-- Email and SMS credentials an admin saves from the dashboard (Settings > Integrations > Messaging keys). Like the
-- Twilio token: write-only from the dashboard (through the alerts function), readable only by service-role functions.
-- The function prefers these over its own Supabase secrets of the same purpose.
alter table private.alert_secrets add column if not exists brevo_api_key text;
alter table private.alert_secrets add column if not exists gmail_app_password text;
alter table private.alert_secrets add column if not exists smsgate_user text;
alter table private.alert_secrets add column if not exists smsgate_password text;

-- not secret, shown in the dashboard; *_set say whether a key is saved without revealing it
alter table public.alert_settings add column if not exists mail_from text;
alter table public.alert_settings add column if not exists gmail_user text;
alter table public.alert_settings add column if not exists brevo_key_set boolean not null default false;
alter table public.alert_settings add column if not exists gmail_password_set boolean not null default false;
alter table public.alert_settings add column if not exists smsgate_set boolean not null default false;

drop function if exists public.alert_secrets_get();
create function public.alert_secrets_get()
returns table(twilio_auth_token text, trigger_secret text, brevo_api_key text, gmail_app_password text, smsgate_user text, smsgate_password text)
language sql stable security definer set search_path = '' as $$
  select s.twilio_auth_token, s.trigger_secret, s.brevo_api_key, s.gmail_app_password, s.smsgate_user, s.smsgate_password
  from private.alert_secrets s where s.id = 1;
$$;
revoke all on function public.alert_secrets_get() from public, anon, authenticated;
grant execute on function public.alert_secrets_get() to service_role;

-- sets only the keys present in p_values; an empty string clears one
create or replace function public.alert_secrets_set_messaging(p_values jsonb)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update private.alert_secrets set
    brevo_api_key      = case when p_values ? 'brevo_api_key'      then nullif(p_values->>'brevo_api_key', '')      else brevo_api_key end,
    gmail_app_password = case when p_values ? 'gmail_app_password' then nullif(p_values->>'gmail_app_password', '') else gmail_app_password end,
    smsgate_user       = case when p_values ? 'smsgate_user'       then nullif(p_values->>'smsgate_user', '')       else smsgate_user end,
    smsgate_password   = case when p_values ? 'smsgate_password'   then nullif(p_values->>'smsgate_password', '')   else smsgate_password end
  where id = 1;
end $$;
revoke all on function public.alert_secrets_set_messaging(jsonb) from public, anon, authenticated;
grant execute on function public.alert_secrets_set_messaging(jsonb) to service_role;
