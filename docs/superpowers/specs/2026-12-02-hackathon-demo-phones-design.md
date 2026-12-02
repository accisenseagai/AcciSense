# Hackathon demo phones — design

## Why
At the hackathon we demo the full chain live: upload a crash clip, the AI detects the accident, the system's
nearest-responder checker picks the closest responder, and that phone really gets a Twilio SMS and call.
Three team phones play responders at 1, 2 and 3 km; Phone 1 (nearest) must be the one alerted, automatically.

## Goals
- Hackathon page: enter three phone numbers once ("Demo phones" card).
- Each AI run ("Run the AI on a video") places the three demo responders 1 / 2 / 3 km from the run's location and
  computes their road routes, so the real `nearest_responders` checker ranks them.
- When the demo clip's crash is detected, the automatic alert texts AND calls the nearest demo responder (Phone 1),
  whatever the severity.
- The page shows the ranking (straight and road km) and, after a run, who got the SMS and call.

## Non-goals / anti-goals
- A demo phone must never be reached by a crash on a real camera.
- A demo run must never reach a real responder (hospital, police, fire).
- No change to how real incidents are alerted (severity rules, test mode, claim_dispatch limits).

## Approaches
- **A. Real demo responders flagged demo-only (picked).** Real `responders` rows with `source = 'demo'`; the real
  checker and alert path run. Touches SQL, the alerts function and the page.
- B. Page-only simulation (page ranks phones, sets test numbers). Cheapest, but the system's checker never runs,
  which fails the "test the nearest responder checker" goal.
- Dropped: plain responders placed near a real camera — real crashes there would reach the demo phones.

## Design
**Data.** Three `responders` rows, `source = 'demo'`, names "Demo Phone 1/2/3", `hotline = sms_number =` the
phone number, `active = true`. Created / updated by the Demo phones card (operators can already write responders).
No new table, no new column.

**Placement (per run).** When an AI run is queued, the page moves the three rows to 1, 2 and 3 km from the chosen
"Place it at" location, all on one bearing (so road order follows distance order), then calls the alerts
function's `routes` action for the new `DEMO-` camera.

**Checker (`nearest_responders`, new migration).** `DEMO-` cameras see only `source = 'demo'` responders; every
other camera never sees them. Adds `source` to the returned columns (function is dropped and recreated;
`claim_dispatch` calls it and keeps working).

**Routing (`computeRoutes`).** Same split: demo responders are route candidates only for `DEMO-` cameras, so they
never take one of a real camera's 25 candidate slots.

**Alert (`autoAlert` / `deliver`).** For a `DEMO-` incident, when the nearest responder is a demo responder:
- SMS and call go straight to that phone (not redirected to `test_numbers`); the SMS keeps the `[TEST - for …]` prefix.
- It is called even when the crash is not Severe/Critical.
- Everything else on a demo incident (team SMS) stays in forced test mode, as today.
Guard: the direct send happens only if the incident's camera starts with `DEMO-` AND the responder's
`source = 'demo'`; both checked in the function, not trusted from the caller.

**Page.** "Demo phones" card on the Hackathon tab: three phone inputs + Save; a ranked list (Phone, straight km,
road km) for the latest demo camera; the demo run row shows the SMS / call result from `notifications`.

## Constraints
- Twilio trial accounts reach verified numbers only: all three phones must be verified in Twilio first.
- Alerts must be enabled and Twilio configured (Settings › Emergency alerts).
- Public OSRM server ~1 req/s; one camera per run is fine.

## Left to the builder
Exact bearing, card layout, migration file name, and how the run row fetches its notification results.
