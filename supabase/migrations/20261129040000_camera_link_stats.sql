-- Camera link health written by the stream gateway (sjroad_v2/gateway) every pass:
-- {state, error, kbps, loss_pct, checked_at}. The dashboard combines it with its own ping for the signal bars.
alter table public.cameras add column if not exists link_stats jsonb;
