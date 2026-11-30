-- The dashboard's Training page: short A-or-B questions that teach the system. training_sync.py (primary gateway, every
-- 10 minutes) makes them from the 15 s camera samples and collects the answers into its training sets.
--   kind 'vehicle_check': a box the vehicle detector was unsure about (night, far away, glare): "Is this a vehicle?"
--     answer 'yes' / 'no'; with 'yes' the operator may correct the type (car, motorcycle, bus, truck)
-- Incidents ("Was this a real accident?") keep using incidents.verdict.
create table if not exists public.training_items (
  id text primary key,                           -- <sample file stem>_<n>
  kind text not null default 'vehicle_check' check (kind in ('vehicle_check')),
  camera_id text,
  image_ref text not null,                       -- training/<id>.jpg: the spot, cropped with some context, box drawn
  frame_ref text,                                -- training/<sample>.jpg: the whole frame
  box jsonb,                                     -- [x1, y1, x2, y2] in the frame's pixels
  guess text,                                    -- what the detector called it (car, motorcycle, bus, truck)
  confidence real,
  note text,                                     -- why it was asked (e.g. "night, far away")
  answer text check (answer in ('yes', 'no', 'skip')),
  answer_class text check (answer_class in ('car', 'motorcycle', 'bus', 'truck')),
  answered_by uuid,
  answered_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists training_items_open on public.training_items (created_at) where answer is null;
alter table public.training_items enable row level security;
drop policy if exists "staff read training" on public.training_items;
create policy "staff read training" on public.training_items for select to authenticated using (public.is_staff());
grant select on public.training_items to authenticated;
grant select, insert, update, delete on public.training_items to service_role;

-- answers go through this function (operators and admins); null clears the answer
create or replace function public.answer_training_item(p_id text, p_answer text, p_class text default null) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_staff('operator') then
    raise exception 'only operators and admins can answer' using errcode = '42501';
  end if;
  update public.training_items
     set answer = p_answer,
         answer_class = case when p_answer = 'yes' then p_class end,
         answered_by = case when p_answer is null then null else auth.uid() end,
         answered_at = case when p_answer is null then null else now() end
   where id = p_id;
  if not found then
    raise exception 'no training item %', p_id using errcode = 'P0002';
  end if;
end $$;
revoke all on function public.answer_training_item(text, text, text) from public, anon;
grant execute on function public.answer_training_item(text, text, text) to authenticated;

-- the pictures: private, staff read them through signed links (like the clips)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('training', 'training', false, 2097152, array['image/jpeg']) on conflict (id) do nothing;
drop policy if exists "staff read training pictures" on storage.objects;
create policy "staff read training pictures" on storage.objects for select to authenticated
  using (bucket_id = 'training' and public.is_staff());
