# AcciSense

AcciSense watches existing road CCTV cameras, detects vehicle accidents, and puts each one in front of an operator with a video clip, its severity and the nearest emergency responder.

| Folder | What it is | Where it runs |
|---|---|---|
| `sjroad_v2/` | The detector (YOLO + ByteTrack + crash logic) and `upload_supabase.py`, which sends alerts, snapshots and clips to Supabase | A GPU machine next to the cameras |
| `supabase/` | Database migrations and the `alerts` Edge Function (Twilio SMS and calls, road distances) | Supabase |
| `frontend/` | The operator dashboard: static HTML, CSS and JavaScript, no build step | Vercel |

## How the parts connect

1. `sjroad_v2/detect_accidents.py` watches a camera and writes alerts, snapshots and 25 s clips to `sjroad_v2/incidents/`.
2. An operator runs `sjroad_v2/upload_supabase.py`, picks the camera for each alert, and the incident goes to Supabase.
3. A database trigger calls the `alerts` Edge Function, which texts the team and, for severe crashes, calls the nearest responder through Twilio.
4. The dashboard on Vercel reads Supabase with the publishable key (read only) and refreshes on its own.

## Setup

**Supabase**

- Apply `supabase/migrations/` in order (Supabase CLI: `supabase db push`, or paste them into the SQL editor).
- The trigger in `20261127153633_emergency_alerts.sql` names this project's URL. Change `ffaoqffqrydnyikjctph` when using another project.
- Deploy the function: `supabase functions deploy alerts --no-verify-jwt`. It authorizes every request itself.
- Under Authentication, create operator accounts and turn off public sign-ups.

**Dashboard (Vercel)**

- Vercel project root directory: `frontend`, framework preset "Other", no build command.
- `frontend/src/data/supabase-config.js` holds the Supabase URL and the publishable key. Both are meant to be public. Never put a secret key there.

**Detector**

- See `sjroad_v2/README.md`. Copy `sjroad_v2/supabase.env.example` to `supabase.env` and paste the secret key there. That file is git-ignored and must stay on the uploading machine.

## Data contract

`frontend/BACKEND_DATA_CONTRACT.md` lists every table, column and file, and how detector output maps to what the dashboard shows.
