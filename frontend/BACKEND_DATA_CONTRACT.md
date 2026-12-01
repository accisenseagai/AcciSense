# Backend data contract: sjroad_v2 → Supabase → frontend

What goes into Supabase for each accident sjroad_v2 detects, and how each field reaches the dashboard.

## Flow

1. `sjroad_v2/detect_accidents.py` runs on a video or camera stream.
2. It writes these to `sjroad_v2/incidents/` (all JSON Lines, appended, one record per line):

   | File | When | One line per | Goes to table |
   |---|---|---|---|
   | `<YYYYMMDD_HHMMSS>_<video>_<t>s.jpg` | at the alert | alert (snapshot, crash boxed in red) | Storage bucket `snapshots` |
   | `<same name>.mp4` | 15 s after the crash (or at the end of the run) | alert: 10 s before to 15 s after the crash, H.264, max 1280 px wide, no sound | Storage bucket `clips` |
   | `incidents.jsonl` | at the alert | alert | `incidents` (sections A + B) |
   | `incidents_final.jsonl` | 10 s after the alert, at the next alert, or at the end of the run | alert | `incidents` (section C), joined on `snapshot` |
   | `events.jsonl` | as they happen | engine note (rejected, merged, verified, ...) | `detection_events` |
   | `runs.jsonl` | at the end of a run | video or stream | `detection_runs` |

3. A human runs `python upload_supabase.py` in `sjroad_v2/` (setup below). For each new alert it shows the type, severity, reasons and snapshot name, and asks which camera recorded it. Location, description and map position then come from that camera row. It uploads:
   - the snapshot to Supabase Storage (bucket suggestion: `snapshots`)
   - one row to the `incidents` table: the `incidents.jsonl` line merged with the `incidents_final.jsonl` line that has the same `snapshot`
   - the `events.jsonl` and `runs.jsonl` lines, if the team wants those tables
4. The frontend reads `incidents` (and `cameras`) and converts each row to the shape in `src/data/mock-data.js`.

## Table `incidents`

### A. Fields the frontend shows (required)

These names and values must match `src/data/mock-data.js` exactly. Otherwise filters and maps break.

| Column | Type | Example | Where it comes from |
|---|---|---|---|
| `id` | text, primary key | `INC-20261127-001` | Generated: `INC-` + date + 3-digit sequence for that day |
| `date` | date (`YYYY-MM-DD`) | `2026-11-27` | First 8 digits of the snapshot filename |
| `time` | text (`hh:mm AM/PM`) | `10:51 AM` | Digits 10-13 of the snapshot filename (`105108` → `10:51 AM`) |
| `severity` | text: `High` / `Moderate` / `Low` | `Moderate` | `final_severity` from `incidents_final.jsonl` (alert-time `severity` if missing), mapped as shown in the severity table below |
| `type` | text | `crash scene` | Detector `type` |
| `description` | text | `crash scene recognised (6 of 9 looks by the trained model); now at rest` | Detector `reasons` joined with `"; "` |
| `cameraId` | text, references `cameras.id` | `CAM-001` | **Human.** Which camera or video `source` this was |
| `location` | text (barangay name) | `Alangilan` | **Human.** Must be a name from the `locations` list in `mock-data.js` |
| `locationDescription` | text | `Northern urban district along the Jose P. Laurel Highway` | From the chosen location's `description` |
| `x`, `y` | number, 0-100 | `37`, `17` | Map position. Use the chosen location's `x` / `y` |
| `footageRef` | text | `snapshots/20261127_105108_test_video_8_3.2s.jpg` | Storage path of the uploaded snapshot (detector `snapshot`) |
| `clip_ref` | text | `clips/20261127_105108_test_video_8_3.2s.mp4` | Storage path of the 25 s clip (detector `clip`). The incident drawer plays it |
| `clip_ai_ref` | text | `clips/20261127_105108_test_video_8_3.2s_ai.mp4` | The same clip with the detector's boxes and banner drawn on it (detector `clip_ai`). The "AI vision" switch plays it; empty for alerts recorded before it existed |
| `dispatchStatus` | text | `Auto-relayed` | Constant. The only value the UI filter knows |
| `responderDestination` | text | `Nearest emergency responder` | Constant for now |
| `routingMode` | text | `AI-triggered automatic relay` | Constant for now |

### B. Detector fields to keep (not shown yet, useful later)

Copy these straight from the `incidents.jsonl` line.

| Column | Type | Example | Meaning |
|---|---|---|---|
| `confidence` | float 0-1 | `0.628` | How sure the detector is |
| `medical` | text: `IMMEDIATE` / `URGENT` / `CHECK` | `URGENT` | Medical priority |
| `medical_why` | text | `moderate impact or damage, injuries likely` | Reason for the medical priority |
| `detector_severity` | text: `MINOR` / `MODERATE` / `SEVERE` / `CRITICAL` | `MODERATE` | Raw detector severity before mapping |
| `impact` | float | `1.77` | Speed before the crash, in vehicle-lengths per second |
| `vehicles` | int[] | `{4}` | Tracker IDs of the vehicles involved |
| `box` | int[4] | `{144,304,427,497}` | Crash box in the frame, as x1, y1, x2, y2 in pixels |
| `sound_db` | float, nullable | `0.9` | Loudness spike at the crash. `null` if there is no audio |
| `degraded` | boolean | `false` | `true` if night or blur made the detector use stricter thresholds |
| `source` | text | `test_videos/test_video_8.mp4` | Video file or stream the alert came from |
| `t_event` | float, seconds | `3.17` | When the crash happens in the video |

### Severity mapping

| Detector `severity` | Frontend `severity` |
|---|---|
| `NONE` | do not upload |
| `MINOR` | `Low` |
| `MODERATE` | `Moderate` |
| `SEVERE` | `High` |
| `CRITICAL` | `High` |

### C. Values that are only final after the alert

`incidents.jsonl` is written at the moment of the alert. The detector keeps watching the crash for 10 s (`INCIDENT_WATCH_S`), and severity, medical priority and confidence can rise in that time. `kind`, `vru` and `evidence` are in `incidents.jsonl`. The rest are in `incidents_final.jsonl`. **Use the `final_*` values in the frontend's `severity`**, not the alert-time `severity`.

**Per incident** (`incidents_final.jsonl` unless noted)

| Column | Type | Example | Where it lives in sjroad_v2 |
|---|---|---|---|
| `final_severity` | text: `MINOR`..`CRITICAL` | `SEVERE` | `incident["shown"]`. Console line `[SEVERITY] SEVERE (...)`. Can rise after the alert, so the JSONL value can be stale |
| `visible_damage` | text: `NONE`..`CRITICAL` | `MODERATE` | `dmg` from `engine.severity()`. Damage the damage model sees in the crash box |
| `impact_level` | text: `MINOR`..`CRITICAL` | `MODERATE` | `imp` from `engine.severity()`. Impact speed in bands: < 1.5 / 2.5 / 4.0 vehicle-lengths/s |
| `vehicles_involved` | int | `2` | `n_veh` from `engine.severity()`. Vehicles in or overlapping the crash box. 3 or more adds +1 severity |
| `final_medical` | text: `IMMEDIATE` / `URGENT` / `CHECK` | `IMMEDIATE` | `incident["med"]`. Console line `[MEDICAL] ...`. Can change after the alert like severity |
| `final_medical_why` | text | `high-speed impact or heavy damage` | Second value from `triage()`, printed with `[MEDICAL]` |
| `final_confidence` | float 0-1 | `0.728` | `incident["conf"]`. Rises by 0.10 if debris is found later (console `[DEBRIS] ... confidence now 0.73`) |
| `debris` | boolean | `true` | `incident["debris"]`. Debris on the road around the crash, checked at the alert and for 3 s after |
| `vru` | boolean | `true` | In `incidents.jsonl`. `info["vru"]`: a motorcycle or bicycle is involved |
| `kind` | text: `collision` / `crash scene` / `single-vehicle crash` / `rollover or wreck` | `collision` | In `incidents.jsonl`. `info["kind"]`. `type` is this plus " with a motorcycle or bicycle" when `vru` is true |
| `evidence` | float | `1.0` | In `incidents.jsonl`. `info["evidence"]`: extra signals backing the alert; feeds the confidence factor |

**Per run: one row per video/stream processed** (`runs.jsonl`, suggested table `detection_runs`; the same numbers `print_summary()` prints as `[summary]`)

| Column | Type | Where it lives in sjroad_v2 |
|---|---|---|
| `source` | text | `args.source` |
| `finished` | timestamp (`YYYY-MM-DDTHH:MM:SS`, local time) | when the run ended |
| `frames` | int | `st["frames"]` |
| `video_seconds` | float | `st["frames"] / fps` |
| `avg_vehicles_per_frame`, `max_vehicles_per_frame` | float, int | `st["veh_sum"] / frames`, `st["veh_max"]` |
| `frames_no_vehicle` | int | `st["no_veh"]` |
| `tracks_created`, `relinks`, `track_resets` | int | `stats["ids"] + stats["relinks"]`, `stats["relinks"]`, `st["resets"]` |
| `shake_frames`, `low_light_frames`, `low_visibility_frames`, `scene_cuts` | int | `st["shake"]`, `st["dark"]`, `st["blur"]`, `st["cuts"]` |
| `touching_frames`, `best_pair_score` | int, float | `st["touching"]`, `st["best"]` |
| `candidates`, `verified`, `rejected`, `solo`, `damage_model_hits` | int | `engine.stats[...]` |
| `alerts` | int | `st["alerts"]` |
| `hints` | text[] | The `hint:` lines `print_summary()` prints |

**Per event: the detector's reasoning notes** (`events.jsonl`, suggested table `detection_events`, from `engine.events`). Filter `event` to `rejected` / `merged` to see candidates that did NOT become alerts.

| Column | Type | Example |
|---|---|---|
| `source` | text | `test_videos/test_video_14.mp4` |
| `event` | text: `rejected` / `merged` / `verified` / `solo` / `stranded` / `damage` / `relink` | `rejected` |
| `t` | float, seconds | `184.20` |
| `detail` | text | `vehicles (3, 7): confidence 0.41 below ...` |

**Live camera state: per frame, NOT saved** (too much data per frame; only the per-run counts go to `runs.jsonl`) (use for a camera health/status field instead)

| Field | Where it lives |
|---|---|
| `shake` | `SceneMonitor.update()` → `cond["shake"]`. Crash scoring is paused while true |
| `low_light` | `cond["low_light"]`. Mean brightness below 45. Stricter thresholds |
| `blurry` | `cond["blurry"]`. Fog, rain or blur. Stricter thresholds |
| `cut` | `cond["cut"]`. Scene cut or camera switch. The tracker resets |
| `verifying` | `engine.pending` not empty. Shown on screen as "verifying possible collision..." |

## Table `cameras`

Every `incidents.cameraId` must point to a row here.

| Column | Type | Example |
|---|---|---|
| `id` | text, primary key | `CAM-001` |
| `name` | text | `Laurel Highway` |
| `location` | text (barangay name) | `Alangilan` |
| `locationDescription` | text | `Northern urban district along the Jose P. Laurel Highway` |
| `status` | text: `live` / `offline` / `maintenance` | `live` |
| `x`, `y` | number, 0-100 | `37`, `17` |

## Worked example

Detector output, from a real run on `test_video_8.mp4`. `incidents.jsonl` line:

```json
{"source": "test_videos/test_video_8.mp4", "t_event": 3.17, "confidence": 0.628, "vehicles": [4], "impact": 1.77, "box": [144, 304, 427, 497], "reasons": ["crash scene recognised (6 of 9 looks by the trained model)", "it was driving at 1.8 vehicle-lengths/s just before", "now at rest"], "degraded": false, "snapshot": "20261127_105108_test_video_8_3.2s.jpg", "kind": "crash scene", "vru": false, "evidence": 1.0, "type": "crash scene", "severity": "MODERATE", "medical": "URGENT", "medical_why": "moderate impact or damage, injuries likely", "sound_db": 0.9}
```

Matching `incidents_final.jsonl` line. Debris was found after the alert, so confidence rose from 0.628 to 0.728:

```json
{"snapshot": "20261127_105108_test_video_8_3.2s.jpg", "final_severity": "MODERATE", "visible_damage": "NONE", "impact_level": "MODERATE", "vehicles_involved": 1, "final_medical": "URGENT", "final_medical_why": "moderate impact or damage, injuries likely", "final_confidence": 0.728, "debris": true}
```

Row to insert (the human chose `CAM-001` / Alangilan):

```json
{
  "id": "INC-20261127-001",
  "date": "2026-11-27",
  "time": "10:51 AM",
  "severity": "Moderate",
  "type": "crash scene",
  "description": "crash scene recognised (6 of 9 looks by the trained model); it was driving at 1.8 vehicle-lengths/s just before; now at rest",
  "cameraId": "CAM-001",
  "location": "Alangilan",
  "locationDescription": "Northern urban district along the Jose P. Laurel Highway",
  "x": 37,
  "y": 17,
  "footageRef": "snapshots/20261127_105108_test_video_8_3.2s.jpg",
  "dispatchStatus": "Auto-relayed",
  "responderDestination": "Nearest emergency responder",
  "routingMode": "AI-triggered automatic relay",
  "confidence": 0.628,
  "final_confidence": 0.728,
  "final_severity": "MODERATE",
  "final_medical": "URGENT",
  "final_medical_why": "moderate impact or damage, injuries likely",
  "visible_damage": "NONE",
  "impact_level": "MODERATE",
  "vehicles_involved": 1,
  "debris": true,
  "kind": "crash scene",
  "vru": false,
  "evidence": 1.0,
  "medical": "URGENT",
  "medical_why": "moderate impact or damage, injuries likely",
  "detector_severity": "MODERATE",
  "impact": 1.77,
  "vehicles": [4],
  "box": [144, 304, 427, 497],
  "sound_db": 0.9,
  "degraded": false,
  "source": "test_videos/test_video_8.mp4",
  "t_event": 3.17
}
```

## Rules for the person uploading

- **Use the final severity.** Take `final_severity` / `final_medical` / `final_confidence` from `incidents_final.jsonl` (same `snapshot`). If a run was killed before the line was written, fall back to the alert-time values.
- **Dedupe.** Running the same clip twice writes two lines that differ only in `snapshot`. Skip a line if a row with the same `source` + `t_event` already exists.
- **Column name case.** The frontend accepts camelCase, Postgres-lowercased (`cameraid`) and snake_case (`camera_id`) column names, so any of them works.

## Uploading from sjroad_v2

Project: `accisenseagai's Project` (`https://ffaoqffqrydnyikjctph.supabase.co`). The tables, read policies, `snapshots` bucket and the 8 cameras below are already created there.

1. Copy `sjroad_v2/supabase.env.example` to `sjroad_v2/supabase.env`.
2. Paste the secret key into `SUPABASE_SERVICE_KEY`. It is in Supabase → Project Settings → API Keys, as `service_role` or a secret key (`sb_secret_...`). It can write everything: keep it on the uploading PC only. `.gitignore` already excludes `supabase.env`.
3. After a detector run:

   ```
   python upload_supabase.py                    # asks the camera for each new alert
   python upload_supabase.py --camera CAM-003   # all new alerts are from CAM-003
   python upload_supabase.py --dry-run          # preview, sends nothing
   ```

Clips: the uploader sends the `.mp4` the detector saved. When there is none (runs with `--no-clips`, or older runs) and the source video file is on the uploading PC, it cuts the 25 s from that video with ffmpeg. `python upload_supabase.py --backfill-clips` does the same for incidents already in Supabase without a clip.

Re-running is safe: alerts already uploaded (same `source` + `t_event`) are skipped, and duplicate runs and notes are ignored by the database. New cameras go in the `cameras` table (Supabase Table Editor) before alerts can be linked to them. The dashboard picks up new rows at its refresh interval, using the publishable key, which can only read.

## Supabase setup (SQL)

Run this in the Supabase SQL editor. Column names are snake_case; the frontend (`src/data/data-adapter.js`) reads them as-is.

```sql
create table cameras (
  id text primary key,
  name text not null,
  location text,
  location_description text,
  status text not null default 'live' check (status in ('live', 'offline', 'maintenance')),
  x numeric, y numeric
);

create table incidents (
  id text primary key,                         -- INC-YYYYMMDD-NNN
  date date, "time" text,
  severity text check (severity in ('High', 'Moderate', 'Low')),
  type text, description text,
  camera_id text references cameras (id),
  location text, location_description text, x numeric, y numeric,
  footage_ref text,                            -- path in the snapshots bucket
  clip_ref text,                               -- path in the clips bucket
  clip_ai_ref text,                            -- path in the clips bucket: the AI-vision clip
  dispatch_status text default 'Auto-relayed',
  responder_destination text default 'Nearest emergency responder',
  routing_mode text default 'AI-triggered automatic relay',
  -- detector, at the alert (incidents.jsonl)
  confidence real, medical text, medical_why text, detector_severity text,
  impact real, vehicles int[], box int[], sound_db real, degraded boolean,
  source text, t_event real, reasons text[], kind text, vru boolean, evidence real,
  -- detector, final (incidents_final.jsonl)
  final_severity text, final_medical text, final_medical_why text, final_confidence real,
  visible_damage text, impact_level text, vehicles_involved int, debris boolean,
  created_at timestamptz not null default now(),
  unique (source, t_event)                     -- the dedupe rule above
);

create table detection_runs (
  id bigint generated always as identity primary key,
  source text, finished timestamp,
  frames int, video_seconds real, avg_vehicles_per_frame real, max_vehicles_per_frame int, frames_no_vehicle int,
  tracks_created int, relinks int, track_resets int,
  shake_frames int, low_light_frames int, low_visibility_frames int, scene_cuts int,
  touching_frames int, best_pair_score real,
  candidates int, verified int, rejected int, solo int, damage_model_hits int, alerts int,
  hints text[],
  unique (source, finished)
);

create table detection_events (
  id bigint generated always as identity primary key,
  source text, event text, t real, detail text,
  unique (source, event, t, detail)
);

-- Grants: new tables in this project get none by default.
grant select on cameras, incidents, detection_runs, detection_events to anon, authenticated;
grant select, insert, update, delete on cameras, incidents, detection_runs, detection_events to service_role;
grant usage, select on all sequences in schema public to service_role;

-- The dashboard reads with the publishable/anon key: SELECT only. upload_supabase.py writes with the service_role key.
alter table cameras enable row level security;
alter table incidents enable row level security;
alter table detection_runs enable row level security;
alter table detection_events enable row level security;
create policy "dashboard read" on cameras for select to anon using (true);
create policy "dashboard read" on incidents for select to anon using (true);
create policy "dashboard read" on detection_runs for select to anon using (true);
create policy "dashboard read" on detection_events for select to anon using (true);
```

Clips: a **public** bucket named `clips` (50 MB file limit, `video/mp4` only). A clip is ~1–3 MB, so the free plan's 1 GB holds a few hundred.

Snapshots: create a **public** Storage bucket named `snapshots` and upload each `.jpg` there. Put its path (e.g. `snapshots/20261127_105108_test_video_8_3.2s.jpg`) in `footage_ref`. A full `https://` URL also works.

`using (true)` lets anyone with the dashboard URL read every incident. Fine for the hackathon demo; add Supabase Auth and a stricter policy before real use.

> **Out of date.** The SQL above is the first version. Since `20261128134655_staff_accounts.sql`, reads need a signed-in, active staff account (`public.is_staff()`), and the `snapshots` and `clips` buckets are private: the dashboard and alert SMS use signed links. `supabase/migrations/` is the source of truth until this section is rewritten.

## Emergency alerts (Twilio)

When `upload_supabase.py` inserts an incident, a database trigger calls the Supabase Edge Function `alerts` (source: `supabase/functions/alerts/index.ts`).

| Severity (final detector severity) | What happens automatically | Dashboard |
|---|---|---|
| Minor, Moderate | SMS with the 25 s clip link and a map link to the team numbers and to the nearest responder's mobile. Status `Awaiting review` | Operator chooses: **Call hotline (connect me)** (Twilio rings the operator phone, then connects it to the responder's hotline), **Send automated voice call** (Twilio reads the incident to the responder), or **Mark checked** (also **Mark done** on the row in Incident logs › Needs action, which marks every alert in a grouped row) |
| Severe, Critical | Same SMS, plus an automated voice call to the nearest responder's hotline. Status `Auto-called`, or `Call failed` | Shows what was sent. **Send automatic alert now** appears only if no automatic alert went out |

The automatic call for Severe/Critical goes out on the detector's severity alone, before anyone reviews the incident. Whether that should wait for an operator is an open decision; the limits below apply either way.

**Dispatch checks (`20261201110000_dispatch_hardening.sql`).** Every automatic alert, automated voice call and "Call hotline" is first claimed by `public.claim_dispatch()` (service role only). Every attempt is a row in `dispatch_requests`, including the refused ones, with the reason. Each `notifications` row links to its claim through `dispatch_id`.

| Check | Rule | Refused with |
|---|---|---|
| One automatic alert per incident | Trigger and **Send automatic alert now** share it. A failed one (call failed, or nothing delivered) can be retried. A claim left unfinished for 5 minutes stops blocking. | 409 (the trigger gets 200 "skipped") |
| One send per click | The dashboard sends a new `request_key` with each confirmed click. The same key twice is answered once. | 409 |
| Responder | Active, has a hotline, and is either among the 3 nearest to the camera (what the dashboard offers) or within the alert radius | 400 |
| Same responder again | One call per responder per incident every 2 minutes | 429 |
| Per incident | At most 5 dashboard sends | 429 |
| Per operator | At most 10 sends in 10 minutes | 429 |
| Everyone | At most 30 **real** (not test mode) sends in 10 minutes, the trigger included. Past that, real alerts pause until the window clears: a flood usually means the detector is misfiring. | 429 |
| Test incidents | `is_test` incidents and `DEMO-` cameras always run in test mode | (not refused) |

- If the check itself cannot run, a dashboard request is refused (503) and nothing is sent. The trigger's automatic alert falls back to the earlier check (no automatic message logged yet) and still goes out.
- The limits are constants at the top of `claim_dispatch()`. Change them in a new migration.
- A signed-in account without the operator role trying to alert or call is written to `admin_audit` as "dispatch refused".
- Deploy order: apply the migration **before** deploying this version of the `alerts` function.

- Philippine numbers cannot receive MMS, so the video goes as a link in the SMS.
- **Nearest responder:** `nearest_responders(camera_id)` ranks active responders that have a phone number by **drive time** from the camera, within the radius set in the dashboard. It also returns the road distance.
  - **Where the distances come from:** the `alerts` function's `routes` action asks an OSRM routing server, through its table service, for the road distance and drive time from each camera to its 25 nearest responders. It stores them in `responder_routes`.
  - **Why OSRM:** it uses contraction hierarchies, which is faster than running A* per query. One request covers all 25 responders.
  - **No routing at alert time:** alerts read the stored values, so they never wait on the routing server.
  - **When it recomputes:** after camera locations or responders are saved in the dashboard, or with "Recompute road distances".
  - **No route yet:** a responder without a stored route gets an estimated drive time (straight line × 1.4 at 30 km/h, which is straight-line km × 2.8 minutes). It's labelled "straight line".
  - **Routing server:** the default is the public OSRM demo server (`router.project-osrm.org`), which allows about 1 request per second and isn't meant for production. For production, run your own OSRM with the Philippines map extract and set its URL in Settings → Emergency alerts.
  - **Drive times** are free-flow estimates and ignore traffic.
- **Responders:** hospitals, police, fire and ambulance stations from OpenStreetMap (89 imported around Batangas City). Clinics are imported switched off. Most have no hotline in OpenStreetMap: fill them in under Settings → Emergency alerts.
- **Test mode (on by default):** every SMS and call goes to the test numbers. The real recipient is only written to the log. The operator's own phone, the first leg of "Call hotline", is still rung. Test incidents and `DEMO-` cameras are always in test mode, whatever this setting says.
- **Log:** every attempt is a row in `notifications`: channel, recipient, status, Twilio SID and any error. The incident drawer shows it.
- **Security:**
  - Changing settings, editing responders and pressing call buttons all need an operator signed in with Supabase Auth.
  - The Twilio Auth Token is stored in `private.alert_secrets` and never sent to the browser.
  - The trigger authenticates itself to the function with a random secret stored in that same private table. The function compares it in constant time.

Tables: `alert_settings` (one row), `responders`, `notifications`, `dispatch_requests`. New columns: `cameras.lat`, `cameras.lng`, `incidents.responder_id`, `incidents.reviewed_at`, `incidents.reviewed_by`.
