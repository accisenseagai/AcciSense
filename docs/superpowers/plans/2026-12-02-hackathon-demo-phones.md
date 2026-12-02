# Hackathon Demo Phones Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Three demo phones at 1/2/3 km; the real nearest-responder checker picks Phone 1, which is texted and called automatically when a demo clip's crash is detected.

**Architecture:** Demo phones are `responders` rows with `source = 'demo'`. SQL and routing keep demo and real responders apart by camera prefix `DEMO-`. The alerts function sends directly (no test-number redirect) only to a demo responder on a `DEMO-` incident.

**Tech Stack:** Supabase Postgres (SQL migration), Deno Edge Function (`supabase/functions/alerts`), vanilla JS dashboard (`frontend/src/app.js`).

**Spec:** `docs/superpowers/specs/2026-12-02-hackathon-demo-phones-design.md`

## Global Constraints
- A demo phone is never returned, routed or sent to for a non-`DEMO-` camera.
- A `DEMO-` camera never sees a non-demo responder.
- Real-incident alert behaviour unchanged.
- No secrets in frontend; operator auth checks in the function unchanged.

## Review Focus
- Demo phones saved but no demo run yet: ranking card shows "Start an AI run to rank them", no error.
- A phone field left blank: that phone's row is switched off (`active = false`), not deleted, and never ranked.
- Invalid number: rejected by `phonesOrThrow` before any write.
- OSRM fails: ranking falls back to straight-line km (`by_road = false`), order still 1/2/3.
- Real camera placed where demo phones sit: `nearest_responders('CAM-…')` contains no `source = 'demo'` row (SQL check in Task 1).

---

### Task 1: SQL checker split
**Files:** Create `supabase/migrations/20261202120000_demo_responders.sql`
- [ ] Drop and recreate `public.nearest_responders(text, integer)` with an extra `source text` column; filter `(r.source = 'demo') = (p_camera_id like 'DEMO-%')`. Re-grant execute as before.
- [ ] Apply; check `claim_dispatch` still compiles (`select public.nearest_responders('CAM-010', 3)`), and that a demo row near CAM-010 is absent from it but present for a `DEMO-` camera at the same spot.

### Task 2: Alerts function
**Files:** Modify `supabase/functions/alerts/index.ts` (`computeRoutes`, `deliver`, `autoAlert`), `dispatch.ts` (`demoDirect`)
- [ ] `demoDirect(cameraId, responder)`: true only when `cameraId` starts with `DEMO-` and `responder.source === 'demo'`. Unit-checked with a Deno assert file.
- [ ] `computeRoutes`: candidates restricted to demo responders for `DEMO-` cameras and to non-demo for the rest.
- [ ] `Send.direct?: boolean` bypasses the test-number redirect (keeps the `[TEST - for …]` SMS prefix).
- [ ] `autoAlert`: when `demoDirect` holds for the nearest responder, SMS + call it directly whatever the severity.
- [ ] Deploy (`verify_jwt = false`), verify source matches.

### Task 3: Hackathon page
**Files:** Modify `frontend/src/app.js`, `frontend/index.html` (`?v=` bump)
- [ ] Split loaded responders: `state.responders` = non-demo, `state.demoPhones` = demo by name.
- [ ] "Demo phones" card: 3 tel inputs, Save upserts `Demo Phone 1..3` (`source 'demo'`, `type 'demo'`, hotline = sms = number, blank = inactive).
- [ ] On AI run queue: move phones to 1/2/3 km due north of the place, then `alerts({action:"routes", camera_ids:[cameraId]})`.
- [ ] Ranking list for latest demo run camera via `nearestResponders(id, 3)`, plus that run's SMS/call results from `notifications`.
