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

  // "20261201_082618_CAM-010_..._1796084777.1s.jpg" -> epoch ms of 2026-12-01 08:26:18 (the gateway PC's clock), or null
  function detectedAt(name) {
    const m = /(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/.exec(String(name || "").split("/").pop());
    return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : null;
  }

  // "20261127_105108_test_video_8_3.2s.jpg" -> { date: "2026-11-27", time: "10:51 AM" }
  function stampFromSnapshot(name) {
    const m = /(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})/.exec(String(name || "").split("/").pop());
    if (!m) return {};
    const hour = Number(m[4]);
    return { date: `${m[1]}-${m[2]}-${m[3]}`, time: `${String(hour % 12 || 12).padStart(2, "0")}:${m[5]} ${hour < 12 ? "AM" : "PM"}` };
  }

  // "snapshots/x.jpg" or "x.jpg" -> path inside the bucket; a full https URL is used as it is
  const bucketPath = (ref, bucket) => String(ref || "").replace(new RegExp(`^${bucket}/`), "");

  function normalizeIncident(row) {
    const snapshot = pick(row, "footageRef") || pick(row, "snapshot") || "";
    const stamp = stampFromSnapshot(snapshot);
    const location = pick(row, "location") || "";
    const area = MOCKS.locations.find((item) => item.name === location);
    const reasons = list(pick(row, "reasons"));
    return {
      id: String(pick(row, "id")),
      footageRef: snapshot,
      snapshotRef: snapshot,
      clipRef: pick(row, "clipRef") || "",
      clipAiRef: pick(row, "clipAiRef") || "",   // the same clip with the detector's boxes drawn on it (newer alerts)
      snapshotUrl: /^https?:\/\//.test(snapshot) ? snapshot : "",   // set by signMedia() for bucket paths
      clipUrl: "",
      clipAiUrl: "",
      isTest: pick(row, "isTest") === true,
      createdAt: pick(row, "createdAt") || "",     // when it reached Supabase (can be late: a backlog going up)
      detectedAt: detectedAt(snapshot),            // when the detector raised it, to the second: orders the incident logs
      verdict: pick(row, "verdict") || "",         // "real" / "false_alarm" from an operator; collected for training       // added by hand in Settings > Hackathon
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
      lng: num(pick(row, "lng")),
      streamUrl: pick(row, "streamUrl") || "",
      streamAiUrl: pick(row, "streamAiUrl") || "",   // optional: the same feed with the detector's boxes drawn on it   // what a browser can open: HLS .m3u8, MP4/WebM or MJPEG (see the camera_streams migration)
      linkStats: pick(row, "linkStats") || null,  // from the stream gateway: { state, error, kbps, loss_pct, checked_at }
      gatewayId: pick(row, "gatewayId") || "",    // the gateway PC that relays and scans it; "" = the primary gateway
      detectPedestrians: pick(row, "detectPedestrians") === true,   // its scanner also watches for vehicles hitting people
      pedestriansReady: "detect_pedestrians" in row || "detectPedestrians" in row   // the database has that setting yet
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
  // Ends this browser's session only (scope=local): other devices stay signed in. Awaited (briefly), so a quick
  // sign-in afterwards cannot race the logout.
  async function signOut() {
    const old = session;
    saveSession(null);
    if (!old) return;
    const logout = fetch(`${BASE}/auth/v1/logout?scope=local`, { method: "POST", headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${old.access_token}` } }).catch(() => {});
    await Promise.race([logout, new Promise((resolve) => setTimeout(resolve, 2500))]);
  }
  // Another tab may have refreshed the session (refresh tokens work once) or signed out: the stored copy wins.
  const canStore = (() => { try { localStorage.setItem("accisense:probe", "1"); localStorage.removeItem("accisense:probe"); return true; } catch { return false; } })();
  const storedSession = () => { if (!canStore) return session; try { return JSON.parse(localStorage.getItem(SESSION_KEY) || "null"); } catch { return null; } };
  let refreshing = null;   // one refresh at a time: parallel requests would spend the same refresh token
  async function accessToken() {
    const stored = storedSession();
    if (stored?.access_token !== session?.access_token) session = stored;
    if (!session) return null;
    if (Date.now() <= session.expires_at - 60000) return session.access_token;
    refreshing ??= (async () => {
      const used = session.refresh_token;
      try { await authRequest("refresh_token", { refresh_token: used }); }
      catch (error) {
        const latest = storedSession();
        if (latest && latest.refresh_token !== used) session = latest;                          // another tab refreshed first
        else if (/invalid|expired|not found|already used|HTTP 4/i.test(error.message)) saveSession(null);   // really signed out
        // a network failure keeps the session: the next request tries again
      } finally { refreshing = null; }
    })();
    await refreshing;
    return session && Date.now() <= session.expires_at ? session.access_token : null;
  }
  const currentUser = () => { session = storedSession(); return session ? { email: session.email, id: session.id } : null; };
  // Sign-in or sign-out in another tab of this browser.
  const onSessionChange = (callback) => addEventListener("storage", (event) => { if (event.key === SESSION_KEY) callback(); });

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
    const text = await response.text();   // a function that returns nothing answers 204 with no body
    return text ? JSON.parse(text) : null;
  }

  // The alerts Edge Function: Twilio SMS / calls, review actions, saving the Twilio token. Needs a signed-in operator.
  async function alerts(payload) {
    const token = await accessToken();
    if (!token) throw new Error("Sign in first (Settings → Emergency alerts).");
    const response = await fetch(`${BASE}/functions/v1/alerts`, {
      method: "POST", headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(payload)
    });
    const data = await response.json().catch(() => ({}));
    // 409: already done (a duplicate), 429: rate limited; the dashboard titles its message by the status
    if (!response.ok) throw Object.assign(new Error(data.error || `alerts: HTTP ${response.status}`), { status: response.status });
    return data;
  }

  // Operator data: alert settings, responders, notification log (settings and log need a signed-in operator).
  async function loadOps() {
    const signedIn = Boolean(await accessToken());
    const [responders, settings, notifications, sources, gateways] = await Promise.all([
      optional(select("responders", "&order=name.asc")),
      signedIn ? optional(select("alert_settings", "&id=eq.1")) : [],
      signedIn ? optional(select("notifications", "&order=id.desc&limit=500")) : [],
      signedIn ? optional(select("camera_sources", "")) : [],     // RTSP addresses: only admins get rows (RLS)
      signedIn ? optional(select("gateways", "&order=is_primary.desc,name.asc")) : []   // camera gateway PCs
    ]);
    return { responders, settings: settings[0] || null, notifications, sources, gateways };
  }
  const nearestResponders = (cameraId, limit = 3) => rpc("nearest_responders", { p_camera_id: cameraId, p_limit: limit });

  // The snapshots and clips buckets are private: staff get signed links, valid for an hour, re-signed before they expire.
  const SIGN_SECONDS = 3600;
  const signed = new Map();   // "bucket/path" -> { url, until }
  async function signMedia(incidents) {
    const jobs = [[CONFIG.snapshotBucket, "snapshotRef", "snapshotUrl"], [CONFIG.clipBucket || "clips", "clipRef", "clipUrl"], [CONFIG.clipBucket || "clips", "clipAiRef", "clipAiUrl"]];
    for (const [bucket, refKey, urlKey] of jobs) {
      const need = [...new Set(incidents.map((i) => i[refKey]).filter((r) => r && !/^https?:\/\//.test(r))
        .map((r) => bucketPath(r, bucket)).filter((path) => !(signed.get(`${bucket}/${path}`)?.until > Date.now() + 300000)))];
      for (let n = 0; n < need.length; n += 100) {
        try {
          const response = await fetch(`${BASE}/storage/v1/object/sign/${bucket}`, {
            method: "POST", headers: await headers({ "Content-Type": "application/json" }),
            body: JSON.stringify({ expiresIn: SIGN_SECONDS, paths: need.slice(n, n + 100) })
          });
          if (!response.ok) throw new Error(`${bucket}: HTTP ${response.status}`);
          for (const item of await response.json()) {
            if (item.signedURL) signed.set(`${bucket}/${item.path}`, { url: `${BASE}/storage/v1${item.signedURL}`, until: Date.now() + SIGN_SECONDS * 1000 });
          }
        } catch (error) { console.warn("[accisense] signing media failed:", error.message); }
      }
      for (const i of incidents) if (i[refKey] && !i[urlKey]) i[urlKey] = /^https?:\/\//.test(i[refKey]) ? i[refKey] : signed.get(`${bucket}/${bucketPath(i[refKey], bucket)}`)?.url || "";
    }
    return incidents;
  }

  // ---- staff accounts ----
  // Invite and set-password links open the dashboard at #auth=<token hash>&type=invite|recovery: verify it here.
  async function verifyAuthLink(tokenHash, type) {
    const response = await fetch(`${BASE}/auth/v1/verify`, {
      method: "POST", headers: { apikey: CONFIG.anonKey, "Content-Type": "application/json" }, body: JSON.stringify({ type, token_hash: tokenHash })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.access_token) throw new Error(data.error_description || data.msg || "This link has expired or was already used. Ask an admin for a new one.");
    saveSession({ access_token: data.access_token, refresh_token: data.refresh_token, expires_at: Date.now() + data.expires_in * 1000, email: data.user?.email, id: data.user?.id });
    return session;
  }
  async function setPassword(password) {
    const token = await accessToken();
    if (!token) throw new Error("The session expired. Open the link again.");
    const response = await fetch(`${BASE}/auth/v1/user`, {
      method: "PUT", headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ password })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.msg || data.error_description || data.message || `HTTP ${response.status}`);
  }
  // The signed-in person's staff record, or null (no account, or not staff, or deactivated).
  async function loadMe() {
    const me = currentUser();
    if (!me || !(await accessToken())) return null;
    const rows = await select("staff", `&user_id=eq.${encodeURIComponent(me.id)}`);   // a network error throws: the caller tells it apart from "not staff"
    return rows[0]?.active ? rows[0] : null;
  }
  const loadStaff = () => select("staff", "&order=created_at.asc");
  const loadAudit = () => select("admin_audit", "&order=at.desc&limit=40");   // admins only (RLS)

  async function load() {
    if (!enabled) return null;
    const t = CONFIG.tables;
    const [incidents, cameras, runs, events] = await Promise.all([
      select(t.incidents, "&archived_at=is.null&order=id.desc&limit=500"),   // archived: kept in the table, not shown
      select(t.cameras, "&removed_at=is.null&order=id.asc"),   // deleted cameras stay in the table for incident history
      optional(select(t.runs, "&order=finished.desc&limit=50")),
      optional(select(t.events, "&order=id.desc&limit=1000"))   // newest first: the table keeps every note
    ]);
    return {
      incidents: await signMedia(incidents.map(normalizeIncident)),
      cameras: cameras.map(normalizeCamera),
      runs: runs.map(normalizeRun),
      events: events.map(normalizeEvent)
    };
  }

  // Settings > Hackathon: test clips in the public "demo" bucket (admins upload and remove; anyone with the address can play).
  const DEMO_BUCKET = "demo";
  const demoUrl = (name) => `${BASE}/storage/v1/object/public/${DEMO_BUCKET}/${encodeURIComponent(name)}`;
  async function uploadDemo(file, name) {
    const response = await fetch(`${BASE}/storage/v1/object/${DEMO_BUCKET}/${encodeURIComponent(name)}`, {
      method: "POST", headers: await headers({ "Content-Type": file.type || "application/octet-stream", "x-upsert": "true", "cache-control": "3600" }), body: file
    });
    if (!response.ok) throw new Error(`Upload failed: HTTP ${response.status} ${(await response.text()).slice(0, 160)}`);
    return demoUrl(name);
  }
  async function listDemo() {
    const response = await fetch(`${BASE}/storage/v1/object/list/${DEMO_BUCKET}`, {
      method: "POST", headers: await headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ prefix: "", limit: 200, sortBy: { column: "created_at", order: "desc" } })
    });
    if (!response.ok) throw new Error(`Listing test clips failed: HTTP ${response.status}`);
    return (await response.json()).filter((item) => item.id).map((item) => ({ name: item.name, url: demoUrl(item.name), size: item.metadata?.size || 0, at: item.created_at }));
  }
  async function removeDemo(names) {
    const response = await fetch(`${BASE}/storage/v1/object/${DEMO_BUCKET}`, {
      method: "DELETE", headers: await headers({ "Content-Type": "application/json" }), body: JSON.stringify({ prefixes: names })
    });
    if (!response.ok) throw new Error(`Removing test clips failed: HTTP ${response.status}`);
  }

  // Training page: open questions (oldest first) with signed picture links, and how many are answered.
  async function loadTraining() {
    const [open, answered] = await Promise.all([
      select("training_items", "&answer=is.null&order=created_at.asc&limit=60"),
      select("training_items", "&answer=not.is.null&order=answered_at.desc&limit=2000")
    ]);
    const refs = [...new Set(open.flatMap((i) => [i.image_ref, i.frame_ref]).filter(Boolean).map((r) => bucketPath(r, "training")))];
    const urls = new Map();
    for (let n = 0; n < refs.length; n += 100) {
      const response = await fetch(`${BASE}/storage/v1/object/sign/training`, {
        method: "POST", headers: await headers({ "Content-Type": "application/json" }), body: JSON.stringify({ expiresIn: SIGN_SECONDS, paths: refs.slice(n, n + 100) })
      });
      if (!response.ok) throw new Error(`training pictures: HTTP ${response.status}`);
      for (const item of await response.json()) if (item.signedURL) urls.set(item.path, `${BASE}/storage/v1${item.signedURL}`);
    }
    const url = (ref) => (ref ? urls.get(bucketPath(ref, "training")) || "" : "");
    return {
      items: open.map((i) => ({ ...i, imageUrl: url(i.image_ref), frameUrl: url(i.frame_ref) })),
      answered: answered.filter((i) => i.answer !== "skip").length
    };
  }
  const answerTraining = (id, answer, cls = null) => rpc("answer_training_item", { p_id: id, p_answer: answer, p_class: cls });

  window.ACCISENSE_DATA = { enabled, load, loadOps, loadTraining, answerTraining, normalizeIncident, normalizeCamera, normalizeRun, normalizeEvent,
    signIn, signOut, currentUser, onSessionChange, write, rpc, alerts, nearestResponders, verifyAuthLink, setPassword, loadMe, loadStaff, loadAudit, uploadDemo, listDemo, removeDemo };
})();
