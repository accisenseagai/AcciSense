# AcciSense frontend demo

A responsive, client-side dashboard prototype for the AcciSense traffic accident monitoring system. It uses plain HTML, CSS, and JavaScript with no build step, package installation, network font request, or backend service.

## Run it

Open `index.html` in a browser. It loads the interface from `src/app.js`, styles from `src/styles/app.css`, and seeded fixtures from `src/data/mock-data.js`.

## Frontend areas

- **Dashboard:** fixture-based incident and camera metrics, recent incidents, camera previews, activity chart, and activity list.
- **Footage:** camera selection and filters, a local camera setup form for IP or RTSP addresses, live or recording mode controls, video adapter events, and an empty stream state until a source is connected.
- **Maps:** schematic city map, severity filters, camera markers, hospital and clinic markers, zoom and layer controls, and incident/facility details.
- **Incident logs:** tabs Needs Action, Handled, Verified (an operator confirmed a real accident), False Alerts (answered "false alarm") and All, newest alert first; search, a severity filter by the detector's four levels (Critical, Severe, Moderate, Minor; any combination, with counts), dispatch-status/date-range filters, exact-day selection, pagination, read-only incident and routing details, CSV export, and report preview. AI detection and automatic nearest-responder routing are represented by local fixtures; no manual incident verification or outbound dispatch is performed by this frontend demo.
- **Settings:** locally saved preferences, theme controls, demo users, and visual integration states.

## Mock data and integration points

`src/data/mock-data.js` owns the seeded location, camera, facility, incident, activity, notification, and user fixtures, including the dispatch status and responder destination shown in incident details. `src/app.js` manages presentation and frontend state. Camera setup remains in memory for the current app session; appearance and settings preferences use browser storage. Incident records are read-only in this prototype and do not have a personnel verification or manual creation flow.

## Live data from sjroad_v2 (Supabase)

The dashboard can read the sjroad_v2 detector's records straight from Supabase. Fill in `src/data/supabase-config.js`:

```js
url: "https://<project>.supabase.co",
anonKey: "<anon / publishable key>",   // never the service_role key: every visitor can read it
```

With `url` empty the app runs on the fixtures in `src/data/mock-data.js`. With it set, `src/data/data-adapter.js` loads `incidents`, `cameras`, `detection_runs` and `detection_events` over the Supabase REST API and reloads them at the "Dashboard refresh interval" from Settings. If Supabase cannot be reached, the app says so and keeps the fixtures (or the last loaded data).

What the UI shows from the detector:

- **Incident drawer:** snapshot image, medical priority and reason, confidence (final and at alert), detector severity with visible damage and impact level, crash type, motorcycle/bicycle flag, vehicles and track IDs, impact speed, debris, impact sound, night/low-visibility flag, video source and time, the reasons it was flagged, and the detector notes within 10 s of the alert.
- **Dashboard → Recent activity:** the latest detector notes.
- **Settings → Data source / Detection runs:** connection state and one row per processed video or stream (alerts, candidates, rejections, conditions, hints).
- **Incident logs → Export CSV:** every detector field.

Table and column names, the SQL to create them, and the read policies are in `BACKEND_DATA_CONTRACT.md`. Column names may be camelCase, lowercase or snake_case.

Camera integrations can listen for the `accisense:stream-command` browser event in `src/app.js`. Live video and recorded clips are not connected.
