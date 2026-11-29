-- Google Maps JavaScript API key for the dashboard's map (a browser key: every viewer's browser receives it, so it is
-- safe only when restricted to the dashboard's address in Google Cloud). Admins set it in Settings > Integrations.
alter table public.alert_settings add column if not exists google_maps_key text;
alter table public.alert_settings drop constraint if exists alert_settings_google_maps_key_format;
alter table public.alert_settings add constraint alert_settings_google_maps_key_format
  check (google_maps_key is null or google_maps_key ~ '^AIza[0-9A-Za-z_-]{35}$');
