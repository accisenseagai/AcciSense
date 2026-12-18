# AcciSense

AcciSense utilizes existing road CCTV infrastructure and artificial intelligence to automatically identify vehicle collisions and evaluate their severity. The system provides operators with incident footage and essential information while promptly notifying authorized emergency responders through automated alerts and phone calls.

| Folder | What it is | Where it runs |
|---|---|---|
| `sjroad_v2/` | The detector (YOLO + ByteTrack + crash logic) and `upload_supabase.py`, which sends alerts, snapshots and clips to Supabase | A GPU machine next to the cameras |
| `supabase/` | Database migrations and the `alerts` Edge Function (Twilio SMS and calls, road distances) | Supabase |
| `frontend/` | The operator dashboard: static HTML, CSS and JavaScript, no build step | Vercel |

## How the parts connect

1. `sjroad_v2/detect_accidents.py` watches a camera and writes alerts, snapshots and 25 s clips to `sjroad_v2/incidents/`.
2. An operator runs `sjroad_v2/upload_supabase.py`, picks the camera for each alert, and the incident goes to Supabase.
3. A database trigger calls the `alerts` Edge Function, which texts the team and, for severe crashes, calls the nearest responder through Twilio.
4. Staff sign in to the dashboard on Vercel. Only active staff accounts can read anything; snapshots and clips are private and shown through signed links.

## Staff accounts

| Role | Can |
|---|---|
| Viewer | See incidents, the map, clips and responders |
| Operator | Also call responders, mark incidents checked, edit responders |
| Admin | Also create staff accounts, change roles, remove access, and edit Twilio settings and camera positions |

- **New staff:** an admin opens Settings, then Users, fills in name, email and role, and clicks "Create and email invite". The person gets an email from the AcciSense Gmail account with a one-time link, opens it and chooses their own password. Links expire after about an hour (Supabase Auth email OTP setting). If the email can't be sent, the dashboard shows the link to pass on by hand.
- **Email setup:** in Supabase, open Edge Functions, then Secrets, and add `GMAIL_USER` (the Gmail address that sends) and `GMAIL_APP_PASSWORD` (a Google app password for that account: Google Account, Security, 2-Step Verification, App passwords). Gmail allows about 500 emails a day.
- **Forgotten password:** an admin clicks "Send password link" next to the person.
- **Remove access:** switch the person off. It takes effect at once. Accounts are kept so the incident history still shows who did what.
- **Keep public sign-ups off** (Supabase, then Authentication, then Sign In / Providers). Accounts come only from admins.
- **First admin:** created once by the "alerts" function's `bootstrap-admin` action, which needs the database trigger secret and refuses when an admin already exists.

## Live camera video

- **Footage › Live** plays each camera.
- Admins type the camera's RTSP address in Footage › the camera's settings icon (or "Set up camera").
- The camera gateway in `sjroad_v2/gateway/` (MediaMTX plus a sync script, started with one PowerShell command) turns it into HLS. It also fills in the stream address and marks the camera live or offline. Setup is in `sjroad_v2/gateway/README.md`.
- A camera that already has its own HTTPS address (HLS, MP4/WebM, MJPEG) can use it directly instead.
- **Delete camera** hides the camera everywhere. Its past incidents keep their camera ID.
- **Footage › Recordings** lists the crash clips the detector uploaded for the selected camera, newest first.
- While the dashboard is open, a new incident shows a pop-up (and a tone for high severity, if Sound alerts is on in Settings › Notifications). SMS and calls are separate: see Emergency alerts.

## Setup

**Supabase**

- Apply `supabase/migrations/` in order (Supabase CLI: `supabase db push`, or paste them into the SQL editor).
- The trigger in `20261127153633_emergency_alerts.sql` names this project's URL. Change `ffaoqffqrydnyikjctph` when using another project.
- Deploy the function: `supabase functions deploy alerts --no-verify-jwt`. It authorizes every request itself. Apply the migrations first: the function needs `claim_dispatch()` from `20261201110000_dispatch_hardening.sql`.
- Tests (none of them reach Twilio or a real phone):
  - `deno test --allow-env --allow-read supabase/functions/alerts/`: the alerts function against a fake Supabase and Twilio. Run it without `--allow-net`.
  - `psql "$LOCAL_DB_URL" -v ON_ERROR_STOP=1 -f supabase/tests/dispatch_hardening.test.sql`: the dispatch checks, on a **local** database with every migration applied. It rolls itself back.
- Under Authentication, turn off public sign-ups. Staff accounts are created from the dashboard (see Staff accounts).

**Dashboard (Vercel)**

- Vercel project root directory: `frontend`, framework preset "Other", no build command.
- `frontend/src/data/supabase-config.js` holds the Supabase URL and the publishable key. Both are meant to be public. Never put a secret key there.

**Detector**

- See `sjroad_v2/README.md`. Copy `sjroad_v2/supabase.env.example` to `supabase.env` and paste the secret key there. That file is git-ignored and must stay on the uploading machine.

## Data contract

`frontend/BACKEND_DATA_CONTRACT.md` lists every table, column and file, and how detector output maps to what the dashboard shows
