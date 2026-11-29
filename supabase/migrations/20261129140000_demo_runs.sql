-- Settings > Hackathon: "Run the AI on a video". The dashboard uploads a clip and queues a run on a temporary DEMO-
-- camera; the laptop's camera gateway (demo_runner.py) claims it, runs the detector on the clip, uploads its alerts as
-- real incidents (so alerts fire, always in test mode for DEMO- cameras), then switches the camera off.
create table public.demo_runs (
  id uuid primary key default gen_random_uuid(),
  camera_id text not null references public.cameras(id),
  clip_url text not null,
  title text not null,
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed', 'cancelled')),
  message text,
  alerts int,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);
alter table public.demo_runs enable row level security;
create policy "staff read demo runs" on public.demo_runs for select to authenticated using (is_staff());
create policy "admins queue demo runs" on public.demo_runs for insert to authenticated with check (is_staff('admin') and status = 'queued');
create policy "admins cancel demo runs" on public.demo_runs for update to authenticated using (is_staff('admin')) with check (is_staff('admin') and status = 'cancelled');
grant select, insert, update on public.demo_runs to authenticated;
grant select, update on public.demo_runs to service_role;
