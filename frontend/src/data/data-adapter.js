/* Data adapter: reads sjroad_v2 records from Supabase (REST, no SDK) and normalizes them to the fixture shapes in
   mock-data.js, so page rendering never sees raw rows. Without a configured url it returns null and the app keeps
   its fixtures. Field names follow BACKEND_DATA_CONTRACT.md; camelCase, lowercase (Postgres-folded) and snake_case
   column names are all accepted. */
(function () {
  "use strict";
  const CONFIG = window.ACCISENSE_SUPABASE || {};
  const MOCKS = window.ACCISENSE_MOCKS;
  const enabled = Boolean(CONFIG.url && CONFIG.anonKey);

  const SEVERITY = { NONE: null, MINOR: "Low", MODERATE: "Moderate", SEVERE: "High", CRITICAL: "High" };
  const UI_SEVERITIES = ["High", "Moderate", "Low"];

  // row.cameraId, row.cameraid and row.camera_id all answer pick(row, "cameraId")
  function pick(row, name) {
    if (row[name] !== undefined && row[name] !== null) return row[name];
    const lower = name.toLowerCase();
    const snake = name.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());
    return row[lower] ?? row[snake] ?? null;
  }
  const num = (v) => (v === null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
  const bool = (v) => (v === null ? null : v === true || v === "true" || v === 1);
  const list = (v) => (Array.isArray(v) ? v : typeof v === "string" && v.startsWith("{") ? v.slice(1, -1).split(",").filter(Boolean) : v ? [v] : []);

  function uiSeverity(row) {
    const direct = pick(row, "severity");
    if (UI_SEVERITIES.includes(direct)) return direct;
    for (const key of ["finalSeverity", "detectorSeverity", "severity"]) {
      const mapped = SEVERITY[String(pick(row, key) || "").toUpperCase()];
      if (mapped) return mapped;
    }
    return "Low";
  }

  // "20261127_105108_test_video_8_3.2s.jpg" -> { date: "2026-11-27", time: "10:51 AM" }
  function stampFromSnapshot(name) {
    const m = /(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})/.exec(String(name || "").split("/").pop());
    if (!m) return {};
    const hour = Number(m[4]);
    return { date: `${m[1]}-${m[2]}-${m[3]}`, time: `${String(hour % 12 || 12).padStart(2, "0")}:${m[5]} ${hour < 12 ? "AM" : "PM"}` };
  }

  // "snapshots/x.jpg", "x.jpg" or a full https URL -> public Storage URL in that bucket
  function storageUrl(ref, bucket) {
    if (!ref) return "";
    if (/^https?:\/\//.test(ref)) return ref;
    const path = String(ref).replace(new RegExp(`^${bucket}/`), "");
    return `${CONFIG.url.replace(/\/$/, "")}/storage/v1/object/public/${bucket}/${path.split("/").map(encodeURIComponent).join("/")}`;
  }

  function normalizeIncident(row) {
    const snapshot = pick(row, "footageRef") || pick(row, "snapshot") || "";
    const stamp = stampFromSnapshot(snapshot);
    const location = pick(row, "location") || "";
    const area = MOCKS.locations.find((item) => item.name === location);
    const reasons = list(pick(row, "reasons"));
    return {
      id: String(pick(row, "id")),
      footageRef: snapshot,
      snapshotUrl: storageUrl(snapshot, CONFIG.snapshotBucket),
      clipUrl: storageUrl(pick(row, "clipRef"), CONFIG.clipBucket || "clips"),
      time: pick(row, "time") || stamp.time || "",
      date: String(pick(row, "date") || stamp.date || "").slice(0, 10),
      location,
      locationDescription: pick(row, "locationDescription") || area?.description || "",
      severity: uiSeverity(row),
      dispatchStatus: pick(row, "dispatchStatus") || "Auto-relayed",
      responderDestination: pick(row, "responderDestination") || "Nearest emergency responder",
      routingMode: pick(row, "routingMode") || "AI-triggered automatic relay",
      cameraId: pick(row, "cameraId") || "",
      type: pick(row, "type") || pick(row, "kind") || "Accident",
      description: pick(row, "description") || reasons.join("; "),
      x: num(pick(row, "x")) ?? area?.x ?? 50,
      y: num(pick(row, "y")) ?? area?.y ?? 50,
      responderId: num(pick(row, "responderId")),
      reviewedAt: pick(row, "reviewedAt"),
      detection: {
        confidence: num(pick(row, "finalConfidence")) ?? num(pick(row, "confidence")),
        alertConfidence: num(pick(row, "confidence")),
        detectorSeverity: pick(row, "finalSeverity") || pick(row, "detectorSeverity"),
        medical: pick(row, "finalMedical") || pick(row, "medical"),
        medicalWhy: pick(row, "finalMedicalWhy") || pick(row, "medicalWhy"),
        visibleDamage: pick(row, "visibleDamage"),
        impactLevel: pick(row, "impactLevel"),
        vehiclesInvolved: num(pick(row, "vehiclesInvolved")),
        debris: bool(pick(row, "debris")),
        kind: pick(row, "kind"),
        vru: bool(pick(row, "vru")),
        evidence: num(pick(row, "evidence")),
        impact: num(pick(row, "impact")),
        vehicles: list(pick(row, "vehicles")),
        box: list(pick(row, "box")).map(Number),
        soundDb: num(pick(row, "soundDb")),
        degraded: bool(pick(row, "degraded")),
        source: pick(row, "source"),
        tEvent: num(pick(row, "tEvent")),
        reasons
      }
    };
  }

  function normalizeCamera(row) {
    const location = pick(row, "location") || "";
    const area = MOCKS.locations.find((item) => item.name === location);
    const status = String(pick(row, "status") || "offline").toLowerCase();
    return {
      id: String(pick(row, "id")),
      name: pick(row, "name") || String(pick(row, "id")),
      location,
      locationDescription: pick(row, "locationDescription") || area?.description || "",
      status: ["live", "offline", "maintenance"].includes(status) ? status : "offline",
      x: num(pick(row, "x")) ?? area?.x ?? 50,
      y: num(pick(row, "y")) ?? area?.y ?? 50,
      lat: num(pick(row, "lat")),
      lng: num(pick(row, "lng"))
    };
  }

  function normalizeRun(row) {
    const out = {};
    for (const key of ["source", "finished", "frames", "videoSeconds", "avgVehiclesPerFrame", "maxVehiclesPerFrame", "framesNoVehicle",
      "tracksCreated", "relinks", "trackResets", "shakeFrames", "lowLightFrames", "lowVisibilityFrames", "sceneCuts", "touchingFrames",
      "bestPairScore", "candidates", "verified", "rejected", "solo", "damageModelHits", "alerts"]) {
      const value = pick(row, key);
      out[key] = key === "source" || key === "finished" ? value : num(value);
    }
    out.hints = list(pick(row, "hints"));
    return out;
  }

  const normalizeEvent = (row) => ({ source: pick(row, "source"), event: pick(row, "event"), t: num(pick(row, "t")), detail: pick(row, "detail") || "" });

  const BASE = (CONFIG.url || "").replace(/\/$/, "");
  // Optional tables may be missing or need a sign-in: a failure there leaves that list empty instead of failing the load.
  const optional = (promise) => promise.catch((error) => { console.warn("[accisense]", error.message); return []; });

  // ---- operator sign-in (Supabase Auth, email + password). Session kept in this browser. ----
  const SESSION_KEY = "accisense:session";
  let session = null;
  try { session = JSON.parse(localStorage.getItem(SESSION_KEY) || "null"); } catch { session = null; }
  const saveSession = (value) => { session = value; try { value ? localStorage.setItem(SESSION_KEY, JSON.stringify(value)) : localStorage.removeItem(SESSION_KEY); } catch {} };

  async function authRequest(grant, body) {
    const response = await fetch(`${BASE}/auth/v1/token?grant_type=${grant}`, {
      method: "POST", headers: { apikey: CONFIG.anonKey, "Content-Type": "application/json" }, body: JSON.stringify(body)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error_description || data.msg || data.message || `sign-in failed (HTTP ${response.status})`);
    saveSession({ access_token: data.access_token, refresh_token: data.refresh_token, expires_at: Date.now() + data.expires_in * 1000, email: data.user?.email, id: data.user?.id });
    return session;
  }
  const signIn = (email, password) => authRequest("password", { email, password });
  async function signOut() {
    if (session) fetch(`${BASE}/auth/v1/logout`, { method: "POST", headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${session.access_token}` } }).catch(() => {});
    saveSession(null);
  }
  async function accessToken() {
    if (!session) return null;
    if (Date.now() > session.expires_at - 60000) {
      try { await authRequest("refresh_token", { refresh_token: session.refresh_token }); } catch { saveSession(null); return null; }
    }
    return session.access_token;
  }
  const currentUser = () => (session ? { email: session.email, id: session.id } : null);

  // Signed in: the user's JWT (role authenticated). Otherwise the publishable key (role anon).
  // Legacy anon JWTs also go in Authorization; sb_publishable_ keys must not.
  async function headers(extra = {}) {
    const token = await accessToken();
    const auth = token ? { Authorization: `Bearer ${token}` } : CONFIG.anonKey.startsWith("eyJ") ? { Authorization: `Bearer ${CONFIG.anonKey}` } : {};
    return { apikey: CONFIG.anonKey, ...auth, ...extra };
  }

  async function select(table, query) {
    const response = await fetch(`${BASE}/rest/v1/${table}?select=*${query}`, { headers: await headers() });
    if (!response.ok) throw new Error(`${table}: HTTP ${response.status} ${await response.text()}`);
    return response.json();
  }

  async function write(method, table, query, body, prefer = "return=representation") {
    const response = await fetch(`${BASE}/rest/v1/${table}${query}`, {
      method, headers: await headers({ "Content-Type": "application/json", Prefer: prefer }), body: body ? JSON.stringify(body) : undefined
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error(data?.message || `${table}: HTTP ${response.status}`);
    return data;
  }

  async function rpc(name, args) {
    const response = await fetch(`${BASE}/rest/v1/rpc/${name}`, { method: "POST", headers: await headers({ "Content-Type": "application/json" }), body: JSON.stringify(args) });
    if (!response.ok) throw new Error(`${name}: HTTP ${response.status} ${await response.text()}`);
    return response.json();
  }

  // The alerts Edge Function: Twilio SMS / calls, review actions, saving the Twilio token. Needs a signed-in operator.
  async function alerts(payload) {
    const token = await accessToken();
    if (!token) throw new Error("Sign in first (Settings → Emergency alerts).");
    const response = await fetch(`${BASE}/functions/v1/alerts`, {
      method: "POST", headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(payload)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `alerts: HTTP ${response.status}`);
    return data;
  }

  // Operator data: alert settings, responders, notification log (settings and log need a signed-in operator).
  async function loadOps() {
    const signedIn = Boolean(await accessToken());
    const [responders, settings, notifications] = await Promise.all([
      optional(select("responders", "&order=name.asc")),
      signedIn ? optional(select("alert_settings", "&id=eq.1")) : [],
      signedIn ? optional(select("notifications", "&order=id.desc&limit=500")) : []
    ]);
    return { responders, settings: settings[0] || null, notifications };
  }
  const nearestResponders = (cameraId, limit = 3) => rpc("nearest_responders", { p_camera_id: cameraId, p_limit: limit });

  async function load() {
    if (!enabled) return null;
    const t = CONFIG.tables;
    const [incidents, cameras, runs, events] = await Promise.all([
      select(t.incidents, "&order=id.desc&limit=500"),
      select(t.cameras, "&order=id.asc"),
      optional(select(t.runs, "&order=finished.desc&limit=50")),
      optional(select(t.events, "&limit=1000"))
    ]);
    return {
      incidents: incidents.map(normalizeIncident),
      cameras: cameras.map(normalizeCamera),
      runs: runs.map(normalizeRun),
      events: events.map(normalizeEvent)
    };
  }

  window.ACCISENSE_DATA = { enabled, load, loadOps, normalizeIncident, normalizeCamera, normalizeRun, normalizeEvent,
    signIn, signOut, currentUser, write, rpc, alerts, nearestResponders };
})();
