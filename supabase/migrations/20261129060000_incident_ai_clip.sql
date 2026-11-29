-- The AI-vision clip (the detector's boxes and banner drawn on the video), next to the plain camera clip.
alter table public.incidents add column if not exists clip_ai_ref text;
comment on column public.incidents.clip_ai_ref is 'Path in the clips bucket of the AI-vision clip (boxes and banner drawn by the detector); clip_ref is the plain camera clip.';
