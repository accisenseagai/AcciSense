/* BACKEND INTEGRATION: Keep transport in a separate client-side adapter. Normalize responses to the fixture shapes from src/data/mock-data.js before passing them into this UI. */
(function () {
  "use strict";

  const MOCKS = window.ACCISENSE_MOCKS;
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  // BACKEND INTEGRATION: This browser storage is for theme/preferences and demo options only; use the data adapter for camera, incident, and video records.
  const safeStore = {
    get(key, fallback) { try { const value = localStorage.getItem(`accisense:${key}`); const parsed = value ? JSON.parse(value) : fallback; return Array.isArray(fallback) && !Array.isArray(parsed) ? fallback : parsed; } catch { return fallback; } },
    set(key, value) { try { localStorage.setItem(`accisense:${key}`, JSON.stringify(value)); } catch {} }
  };
  const DEFAULT_SETTINGS = {
    refreshInterval: "1 minute", defaultMap: "Traffic", realTimeAlerts: true,
    autoReports: true, videoClips: true, quietHours: false, emailAlerts: true,
    alertSound: true, twoFactor: true, compactMode: false, glassUI: false, reduceMotion: false, depthUI: true, modernUI: false,
    quietHoursStart: "22:00", quietHoursEnd: "07:00"
  };

  // Sample data (mock-data.js) only runs the dashboard when no Supabase project is configured, as a local demo.
  const SAMPLE = !window.ACCISENSE_DATA?.enabled;
  const state = {
    page: "dashboard",
    themePref: safeStore.get("themeMode", "system"),   // "light" | "dark" | "system"
    theme: "light",                                // what is shown: themePref, or the system's choice
    settingsTab: "General",
    incidents: SAMPLE ? MOCKS.incidents.map((incident) => ({ ...incident })) : [],
    notifications: SAMPLE ? MOCKS.notifications.filter((notice) => !safeStore.get("dismissedNotices", []).includes(notice.id)).map((notice) => ({ ...notice })) : [],
    locations: MOCKS.locations.map((location) => ({ ...location })),
    cameras: SAMPLE ? MOCKS.cameras.map((camera) => ({ ...camera })) : [],
    facilities: SAMPLE ? MOCKS.facilities.map((facility) => ({ ...facility })) : [],
    runs: SAMPLE ? MOCKS.detectorRuns || [] : [],
    events: SAMPLE ? MOCKS.detectorEvents || [] : [],
    dataMode: "fixture",
    dataError: "",
    dataLoadedAt: null,
    auth: window.ACCISENSE_DATA?.currentUser?.() || null,
    alertSettings: null,
    responders: [],
    alertLog: [],
    cameraSources: {},    // camera id -> { rtsp_url, rtsp_tcp }; admins only
    gateways: [],         // camera gateway PCs: { id, name, platform, url, is_primary, seen_at, stats, public_check }         // Twilio SMS and call attempts (notifications table); the bell uses state.notifications
    nearestCache: {},
    alertResponderId: null,
    alertBusy: false,
    pendingActions: new Map(),
    responderFilter: { q: "", type: "all", inUse: false },   // incident id -> action running for it (checked, bridge, voice, auto)
    staff: null,          // the signed-in person's staff record: { full_name, email, role, active }
    staffList: null,
    staffInvite: null,    // { email, link } after an invite or reset, shown once to the admin
    gate: null,           // null = app | "login" | "set-password" | "no-access"
    gateError: "",
    selectedCamera: "CAM-001",
    cameraStatus: "all",
    mapSeverities: new Set(["High", "Moderate", "Low"]),
    mapFacilityId: null,
    mapView: null,
    mapCameraId: null,
    mapShowResponders: true,
    mapBase: safeStore.get("mapBase", "osm"),   // "osm" | "roadmap" | "satellite" | "hybrid" (the last three are Google)
    myLocation: null,     // { lat, lng, accuracy } from this browser; never stored or sent
    flyToMe: false,       // "My location" was pressed before the first position arrived
    searchText: "",
    logSearch: "",
    logSeverities: [],          // detector levels shown (CRITICAL, SEVERE, MODERATE, MINOR); empty = all
    logStatus: "All statuses",
    logRange: "Last 30 days",
    logDate: "",
    logPage: 1,
    pageSize: 5,
    logView: "action",          // action (Needs Action) | handled | verified | false (False Alerts) | all: see LOG_TABS
    logChipToday: false,
    logSelected: new Set(),     // incident ids ticked in Incident logs (bulk Mark done / Remove)
    logFiltersOpen: false,
    logExpanded: new Set(),
    footageRange: "Last 24 hours",
    footageSearch: "",
    footagePlaying: false,
    footageLive: true,
    footageVolume: true,
    cameraEditId: null,
    cameraDeleteId: null,   // camera waiting for the delete confirmation
    noticePage: 1,
    online: 1,            // staff with the dashboard open right now (presence_ping); 1 = just you   // camera settings dialog: the camera being edited, null for a new one
    mapType: "Traffic",
    chartRange: "Last 7 days",
    footageProgress: 0,
    drawerIncidentId: null,
    modal: null,
    toastTimer: null,
    refreshInProgress: false,
    // stored settings from older versions lack newer keys, so defaults fill the gaps
    settings: { ...DEFAULT_SETTINGS, ...safeStore.get("settings", {}) },
    recordingClipId: null,   // Footage > Recordings: the incident whose clip is playing
    clipView: safeStore.get("clipView", "raw"),   // crash clips: "raw" camera picture or "ai" (the detector's boxes drawn on)
    connectedIntegrations: safeStore.get("integrations", []),
    users: safeStore.get("users", MOCKS.users.map((user) => ({ ...user })))
  };
  if (!Array.isArray(state.connectedIntegrations)) state.connectedIntegrations = [];
  if (!Array.isArray(state.users)) state.users = [];
  if (state.settings.defaultMap === "Incident density") state.mapType = "Incident density";

  const ICONS = {
    grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    camera: '<path d="M16.75 12h3.632a1 1 0 0 1 .894 1.447l-2.034 4.069a1 1 0 0 1-1.708.134l-2.124-2.97"/><path d="M17.106 9.053a1 1 0 0 1 .447 1.341l-3.106 6.211a1 1 0 0 1-1.342.447L3.61 12.3a2.92 2.92 0 0 1-1.3-3.91L3.69 5.6a2.92 2.92 0 0 1 3.92-1.3z"/><path d="M2 19h3.76a2 2 0 0 0 1.8-1.1L9 15"/><path d="M2 21v-4"/><path d="M7 9h.01"/>',
    pin: '<path d="M14.106 5.553a2 2 0 0 0 1.788 0l3.659-1.83A1 1 0 0 1 21 4.619v12.764a1 1 0 0 1-.553.894l-4.553 2.277a2 2 0 0 1-1.788 0l-4.212-2.106a2 2 0 0 0-1.788 0l-3.659 1.83A1 1 0 0 1 3 19.381V6.618a1 1 0 0 1 .553-.894l4.553-2.277a2 2 0 0 1 1.788 0z"/><path d="M15 5.764v15"/><path d="M9 3.236v15"/>',
    list: '<path d="M7 18v-6a5 5 0 1 1 10 0v6"/><path d="M5 21a1 1 0 0 0 1-1v-1a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1a1 1 0 0 0 1 1z"/><path d="M21 12h1"/><path d="M18.5 4.5 18 5"/><path d="M2 12h1"/><path d="M12 2v1"/><path d="m4.929 4.929.707.707"/><path d="M12 12v6"/>',
    settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
    bell: '<path d="M10.268 21a2 2 0 0 0 3.464 0"/><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"/>',
    search: '<circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 4 4"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M2 12h2m16 0h2M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42"/>',
    moon: '<path d="M20.6 15.4A8.6 8.6 0 0 1 8.6 3.4 8.7 8.7 0 1 0 20.6 15.4Z"/>',
    chevron: '<path d="m7 10 5 5 5-5"/>',
    arrow: '<path d="M5 12h14m-6-6 6 6-6 6"/>',
    external: '<path d="M14 4h6v6m0-6-9 9"/><path d="M18 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6"/>',
    play: '<path d="m8 5 12 7-12 7z"/>',
    pause: '<path d="M8 5h3v14H8zM15 5h3v14h-3z"/>',
    volume: '<path d="M11 5 6 9H3v6h3l5 4zM15 9a5 5 0 0 1 0 6m3-9a9 9 0 0 1 0 12"/>',
    volumeOff: '<path d="M11 5 6 9H3v6h3l5 4zM16 9l5 6m0-6-5 6"/>',
    zoomIn: '<circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 4 4M10.8 8v5.6M8 10.8h5.6"/>',
    zoomOut: '<circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 4 4M8 10.8h5.6"/>',
    record: '<circle cx="12" cy="12" r="6" fill="currentColor" stroke="none"/>',
    recordStop: '<rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none"/>',
    fullscreen: '<path d="M8 3H5a2 2 0 0 0-2 2v3m13-5h3a2 2 0 0 1 2 2v3M3 16v3a2 2 0 0 0 2 2h3m13-5v3a2 2 0 0 1-2 2h-3"/>',
    check: '<path d="m5 12 4 4L19 6"/>',
    phone: '<path d="M13.832 16.568a1 1 0 0 0 1.213-.303l.355-.465A2 2 0 0 1 17 15h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2A18 18 0 0 1 2 4a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v3a2 2 0 0 1-.8 1.6l-.468.351a1 1 0 0 0-.292 1.233 14 14 0 0 0 6.392 6.384"/>',
    alert: '<path d="M10.3 3.9 2.8 17a2 2 0 0 0 1.7 3h15a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4m0 4h.01"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    filter: '<path d="M4 6h16M7 12h10m-7 6h4"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4m4-5 5 5 5-5m-5 5V3"/>',
    close: '<path d="m18 6-12 12M6 6l12 12"/>',
    plus: '<path d="M12 5v14m-7-7h14"/>',
    minus: '<path d="M5 12h14"/>',
    refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
    training: '<path d="M22 10 12 5 2 10l10 5 10-5Z"/><path d="M6 12v5c3 2 9 2 12 0v-5"/>',
    layers: '<path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 12 9 5 9-5M3 16l9 5 9-5"/>',
    spark: '<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/><path d="M4 17v2"/><path d="M5 18H3"/>',
    eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
    chevronLeft: '<path d="m15 18-6-6 6-6"/>',
    chevronRight: '<path d="m9 18 6-6-6-6"/>',
    calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18"/>',
    location: '<path d="M12 21s7-4.4 7-11a7 7 0 1 0-14 0c0 6.6 7 11 7 11Z"/><circle cx="12" cy="10" r="2"/>',
    monitor: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
    logout: '<path d="M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4"/><path d="m15 8 4 4-4 4M19 12H9"/>',
    broadcast: '<circle cx="12" cy="12" r="2"/><path d="M16.2 7.8a6 6 0 0 1 0 8.4M7.8 16.2a6 6 0 0 1 0-8.4M19.1 4.9a10 10 0 0 1 0 14.2M4.9 19.1a10 10 0 0 1 0-14.2"/>',
    trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><path d="M10 11v6"/><path d="M14 11v6"/>',
    history: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>',
    keyboard: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M8 13h.01M12 13h.01M16 13h.01M8 16h8"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 7.5h.01"/>'
  };
  function icon(name, size = 18, extra = "") {
    return `<svg class="icon ${extra}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ICONS.spark}</svg>`;
  }
  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
  }
  const isLive = () => state.dataMode === "live";
  const datasetLabel = () => state.dataMode === "live" ? "Live · Supabase" : state.dataMode === "error" ? (state.dataLoadedAt ? "Supabase unreachable · last loaded data" : "Supabase unreachable · fixtures") : MOCKS.datasetMode;
  const ROLE_RANK = { viewer: 0, operator: 1, admin: 2 };
  // Fixture mode has no accounts: everything is a local demo, so the demo user may do everything.
  const can = (role) => !window.ACCISENSE_DATA?.enabled || (ROLE_RANK[state.staff?.role] ?? -1) >= ROLE_RANK[role];
  function who() {
    if (!state.staff) return window.ACCISENSE_DATA?.enabled ? { name: "Signed out", initials: "?", role: "" } : MOCKS.operator;
    const name = state.staff.full_name || state.staff.email;
    const initials = name.split(/[\s@._-]+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("") || "?";
    return { name, initials, role: state.staff.role.replace(/^./, (c) => c.toUpperCase()) };
  }
  const getIncident = (id) => state.incidents.find((incident) => incident.id === id);
  const getCamera = (id) => state.cameras.find((camera) => camera.id === id);

  const cameraState = (camera) => (isLive() ? titleCase(camera.status) : `Fixture · ${camera.status}`);
  const streamFor = (camera) => (state.clipView === "ai" && camera.streamAiUrl ? camera.streamAiUrl : camera.streamUrl);
  const ZOOM_KEYS = /Mac|iPhone|iPad/.test(navigator.userAgentData?.platform || navigator.platform || "") ? "⌘" : "Ctrl";
  const isDemoFeed = (url) => /\/assets\/demo\//.test(url || "");
  // A camera this PC's gateway streams (its address is on a gateway) is scanned there: until the scanner has loaded and
  // publishes its AI view, the camera has no stream_ai_url, so the AI vision is still starting up.
  function aiStarting(camera) {
    if (!isLive() || camera.status !== "live" || camera.streamAiUrl || !camera.streamUrl || isDemoFeed(camera.streamUrl)) return false;
    const bases = [...state.gateways.map((g) => g.url), state.alertSettings?.stream_gateway_url].filter(Boolean).map((u) => u.replace(/\/+$/, "") + "/");
    return bases.some((base) => camera.streamUrl.startsWith(base));
  }
  function streamSurface(camera, compact = false) {
    const url = isLive() ? streamFor(camera) : "";
    const demoStarting = camera.status === "maintenance" && camera.id.startsWith("DEMO-");
    const reason = url ? "Connecting…" : camera.status === "offline" ? "Camera offline" : demoStarting ? "Starting the AI scanner…" : camera.status === "maintenance" ? "Maintenance in progress"
      : isLive() ? "No stream address yet" : "Stream source not configured";
    const hint = compact || url ? "" : demoStarting ? "The video starts with the AI view once the scanner on the laptop is ready (about 10 seconds)." : isLive() ? (can("admin") ? "Add the camera's HLS or MJPEG address in its camera settings." : "An admin adds the stream address in camera settings.")
      : "Video sources can be attached through the frontend stream adapter.";
    return `<div class="stream-surface ${compact ? "compact-stream" : ""}" data-camera-id="${escapeHtml(camera.id)}"${url ? ` data-stream="${escapeHtml(url)}"` : ""}${url && camera.streamAiUrl ? ` data-stream-raw="${escapeHtml(camera.streamUrl)}" data-stream-ai="${escapeHtml(camera.streamAiUrl)}"` : ""}><video ${compact ? "" : 'id="camera-video"'} class="stream-video" data-camera-id="${escapeHtml(camera.id)}" muted playsinline crossorigin="anonymous"></video><div class="stream-empty">${icon("camera", compact ? 18 : 24)}<strong>${reason}</strong>${hint ? `<small>${hint}</small>` : ""}</div><span class="stream-status ${camera.status}"><i></i>${escapeHtml(cameraState(camera))}</span>${url && isDemoFeed(url) ? `<span class="stream-demo" title="This camera plays a recorded test clip on a loop">Test clip</span>` : ""}${url && camera.streamAiUrl && !isDemoFeed(camera.streamAiUrl) ? `<span class="stream-scan" title="The accident scanner is watching this camera live (its AI view is being published)"><i></i>AI scanning</span>` : ""}${url && aiStarting(camera) ? `<span class="stream-scan is-starting" title="The accident scanner is loading for this camera; its AI view appears in a few seconds"><i></i>AI vision starting…</span>` : ""}${url && camera.streamAiUrl && !compact ? viewSwitch(true) : url && !compact && aiStarting(camera) ? viewSwitch(false, true) : ""}</div>`;
  }

  const THEMES = [["light", "sun", "Light"], ["system", "monitor", "System"], ["dark", "moon", "Dark"]];
  const themeSwitch = () => `<div class="theme-switch" role="radiogroup" aria-label="Theme">${THEMES.map(([value, glyph, label]) => `<button role="radio" class="${state.themePref === value ? "selected" : ""}" aria-checked="${state.themePref === value}" data-action="set-theme" data-theme="${value}" title="${label}" aria-label="${label} theme">${icon(glyph, 16)}</button>`).join("")}</div>`;
  function syncThemeSwitch() {
    $$(".theme-switch button").forEach((button) => {
      const on = button.dataset.theme === state.themePref;
      button.classList.toggle("selected", on);
      button.setAttribute("aria-checked", String(on));
    });
  }

  // Sidebar badge on Incident logs: only what still needs an operator (the "Needs action" queue), not every
  // incident ever logged. Hidden at zero; capped at 99+ so it fits the pill.
  function navCount() {
    const n = state.incidents.filter(needsAction).length;
    if (!n) return "";
    const label = `${n} ${n === 1 ? "incident needs" : "incidents need"} action`;
    return `<span class="nav-count" title="${label}" aria-label="${label}">${n > 99 ? "99+" : n}</span>`;
  }
  function sidebar() {
    const items = [
      ["dashboard", "grid", "Dashboard"], ["footage", "camera", "Footage"], ["maps", "pin", "Maps"], ["logs", "list", "Incident logs"], ["system", "monitor", "System status"], ["training", "training", "Training"], ["settings", "settings", "Settings"]
    ];
    return `<aside class="sidebar" id="sidebar">
      <button class="brand" data-page="dashboard" aria-label="AcciSense dashboard"><img class="brand-logo" src="src/assets/accisense-logo-cropped.png" alt=""/><span class="brand-name">Acci<span>Sense</span></span><span class="brand-caption">Every second seen, every life matters.</span></button>
      <div class="workspace-label">Workspace <button class="icon-button tiny" data-action="workspace-menu" aria-label="Workspace options">${icon("chevron", 13)}</button></div>
      <nav class="primary-nav" aria-label="Main navigation"><span class="nav-indicator" aria-hidden="true"></span>${items.map(([page, glyph, label]) => `<button class="nav-link ${state.page === page ? "active" : ""}" data-page="${page}" ${state.page === page ? 'aria-current="page"' : ""}>${icon(glyph, 18)}<span>${label}</span>${page === "logs" ? navCount() : ""}</button>`).join("")}</nav>
      <div class="sidebar-bottom">
        ${themeSwitch()}
        ${window.ACCISENSE_DATA?.enabled ? `<button class="sidebar-logout" data-action="sign-out">${icon("logout", 17)}<span>Log out</span></button>` : ""}
      </div>
    </aside>`;
  }

  let bellCount = 0;
  let menuOpening = false;   // the open animation plays when a menu opens, not when it redraws (paging, removing)   // unread count at the last draw: the bell swings only when it goes up
  function topbar() {
    const unread = state.notifications.filter((notice) => notice.unread).length;
    queueMicrotask(() => { bellCount = unread; menuOpening = false; });
    return `<header class="topbar">
      <button class="mobile-menu icon-button" data-action="mobile-menu" aria-label="Toggle navigation">${icon("menu", 19)}</button>
      <div class="global-search-wrap">${icon("search", 17)}<input id="global-search" type="search" value="${escapeHtml(state.searchText)}" placeholder="Search incidents, cameras, settings…" autocomplete="off" aria-label="Search incidents, cameras, responders and settings"/><div id="search-results" class="search-results" hidden></div></div>
      <div class="topbar-actions">
        <span class="topbar-date">${icon("calendar", 15)} <span>${new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" }).format(new Date())}</span>
        <span class="live-status ${isLive() ? "is-live" : ""}" title="${isLive() ? "Connected to Supabase: new records load by themselves" : "Showing sample data"}">${icon("broadcast", 15)}<span>${isLive() ? "Live" : "Fixture"}</span>${isLive() ? '<i class="live-pulse" aria-hidden="true"></i>' : ""}</span>
        <span class="online-count" title="${onlineLabel()}" aria-label="${onlineLabel()}"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="12" cy="8" r="4.2" fill="currentColor"/><path d="M4 21c0-4.4 3.6-7.6 8-7.6s8 3.2 8 7.6z" fill="currentColor"/></svg><b>${state.online}</b></span></span>
        <div class="topbar-popover-wrap"><button class="notification-button ${unread ? "has-unread" : ""} ${unread > bellCount ? "ring" : ""} ${state.modal === "notifications" ? "open" : ""}" data-action="toggle-notifications" aria-label="Notifications, ${unread} unread" aria-expanded="${state.modal === "notifications"}">${icon("bell", 18)}${unread ? '<span class="alert-dot" aria-hidden="true"></span>' : ""}<span class="bell-label">${unread ? `${unread > 99 ? "99+" : unread} new` : "Alerts"}</span>${unread ? `<span class="notification-badge">${unread > 99 ? "99+" : unread}</span>` : ""}</button>${state.modal === "notifications" ? notificationPopover() : ""}</div>
        <div class="topbar-popover-wrap profile-wrap"><button class="profile-button ${state.modal === "profile" ? "open" : ""}" data-action="toggle-profile" aria-expanded="${state.modal === "profile"}"><span class="avatar avatar-small">${escapeHtml(who().initials)}</span><span class="profile-name">${escapeHtml(who().name)}</span>${icon("chevron", 14)}</button>${state.modal === "profile" ? profilePopover() : ""}</div>
      </div>
    </header>`;
  }

  const DARK_QUERY = window.matchMedia("(prefers-color-scheme: dark)");
  const resolvedTheme = () => (state.themePref === "system" ? (DARK_QUERY.matches ? "dark" : "light") : state.themePref);

  function renderTopbar() {
    const bar = $(".topbar");
    if (bar) bar.outerHTML = topbar(); else renderApp();
  }

  const NOTICES_PER_PAGE = 5;
  function notificationPopover() {
    const items = state.notifications;
    const unread = items.filter((item) => item.unread).length;
    const pages = Math.max(1, Math.ceil(items.length / NOTICES_PER_PAGE));
    state.noticePage = Math.min(Math.max(1, state.noticePage), pages);
    const shown = items.slice((state.noticePage - 1) * NOTICES_PER_PAGE, state.noticePage * NOTICES_PER_PAGE);
    const row = (item) => `<div class="notification-item ${item.unread ? "unread" : ""}"><button class="notification-open" data-action="open-notification" data-id="${escapeHtml(item.id)}"><span class="notification-icon ${item.icon}">${icon(item.icon === "alert" ? "alert" : item.icon === "camera" ? "camera" : "check", 15)}</span><span class="notification-copy"><strong>${escapeHtml(item.title)}</strong><span>${escapeHtml(item.text)}</span><small>${escapeHtml(item.time)}</small></span>${item.unread ? '<span class="unread-dot"></span>' : ""}</button><button class="notification-remove" data-action="remove-notification" data-id="${escapeHtml(item.id)}" aria-label="Remove this notification" title="Remove">${icon("close", 14)}</button></div>`;
    const body = items.length ? shown.map(row).join("")
      : `<div class="notification-empty"><span>${icon("check", 18)}</span><strong>You're all caught up</strong><small>New incidents show up here.</small></div>`;
    const pager = pages > 1 ? `<div class="notification-pager"><button class="icon-button" data-action="notice-page" data-step="-1" ${state.noticePage === 1 ? "disabled" : ""} aria-label="Newer notifications">${icon("chevronLeft", 15)}</button><span>Page ${state.noticePage} of ${pages}</span><button class="icon-button" data-action="notice-page" data-step="1" ${state.noticePage === pages ? "disabled" : ""} aria-label="Older notifications">${icon("chevronRight", 15)}</button></div>` : "";
    return `<div class="popover notification-popover ${menuOpening ? "opening" : ""}"><div class="popover-head"><div><strong>Notifications</strong><span>${unread ? `${unread} unread` : `${items.length} total`}</span></div><div class="popover-head-actions">${unread ? `<button class="text-button" data-action="mark-all-read">Mark all read</button>` : ""}${items.length ? `<button class="text-button danger-text" data-action="clear-notifications">Clear all</button>` : ""}</div></div><div class="notification-list">${body}</div>${pager}<button class="popover-footer-button" data-action="open-logs">View incident logs ${icon("arrow", 14)}</button></div>`;
  }

  function profilePopover() {
    return `<div class="popover profile-popover ${menuOpening ? "opening" : ""}"><div class="profile-card"><span class="avatar">${escapeHtml(who().initials)}</span><span><strong>${escapeHtml(who().name)}</strong><small>${escapeHtml(who().role)}</small></span></div><button data-action="open-account">${icon("users", 16)} Account preferences</button>${state.staff ? `<div class="popover-divider"></div><button data-action="sign-out">${icon("arrow", 16)} Sign out</button>` : ""}</div>`;
  }

  // ===== Scrolling: eased wheel scrolling (Lenis), cards that fade up as they come into view, a lifted top bar =====
  const MOTION_QUERY = window.matchMedia("(prefers-reduced-motion: reduce)");
  const reducedMotion = () => MOTION_QUERY.matches || Boolean(state.settings.reduceMotion);
  // areas with their own scrolling keep native wheel behaviour
  // (a box that is only scrollable sideways, like the incident table, must not swallow the wheel)
  function ownScroll(node) {
    for (let el = node; el && el.nodeType === 1 && el !== document.body; el = el.parentElement) {
      if (el.matches(".leaflet-container, select")) return true;
      const overflow = getComputedStyle(el).overflowY;
      if ((overflow === "auto" || overflow === "scroll") && el.scrollHeight > el.clientHeight + 1) return true;
    }
    return false;
  }
  let lenis = null;
  function startSmoothScroll() {
    addEventListener("scroll", () => document.body.classList.toggle("scrolled", scrollY > 8), { passive: true });
    setSmoothScroll(!reducedMotion());
  }
  function setSmoothScroll(on) {
    if (on && !lenis && window.Lenis) {
      lenis = new window.Lenis({ duration: 1.1, easing: (t) => 1 - Math.pow(1 - t, 4), smoothWheel: true, prevent: ownScroll });
      const frame = (time) => { if (!lenis) return; lenis.raf(time); requestAnimationFrame(frame); };
      requestAnimationFrame(frame);
    } else if (!on && lenis) { lenis.destroy(); lenis = null; }
  }
  const scrollToTop = () => (lenis ? lenis.scrollTo(0, { duration: .6 }) : scrollTo({ top: 0, behavior: reducedMotion() ? "auto" : "smooth" }));

  // Only after a page change: live refreshes redraw the page without hiding anything.
  function revealBelowFold() {
    if (reducedMotion() || !("IntersectionObserver" in window)) return;
    const fold = scrollY + innerHeight;   // measured in page coordinates: the scroll back to the top is still running
    const items = $$("#page-content :is(.panel, .metric-card, .settings-card, .map-location-card)").filter((el) => el.getBoundingClientRect().top + scrollY > fold);
    const seen = new IntersectionObserver((entries) => entries.forEach((entry) => {
      if (entry.isIntersecting) { entry.target.classList.add("in-view"); seen.unobserve(entry.target); }
    }), { rootMargin: "0px 0px -6% 0px" });
    items.forEach((el) => { el.classList.add("reveal"); seen.observe(el); });
  }

  function setPage(page) {
    if (page !== "dashboard") rememberVisit({ kind: "page", id: page });
    state.page = page;
    state.modal = null;
    state.searchText = "";
    state.drawerIncidentId = null;
    renderApp();
    $("#page-content")?.classList.add("page-in");
    revealBelowFold();
    scrollToTop();
  }

  function pageHeading(title, action = "") {
    return `<div class="page-heading"><div><div class="breadcrumb"><span>${escapeHtml(MOCKS.workspaceName)}</span>${icon("chevronRight", 13)}<span class="breadcrumb-current">${escapeHtml(title)}</span></div><h1>${escapeHtml(title)}</h1></div>${action ? `<div class="page-heading-actions">${action}</div>` : ""}</div>`;
  }
  const classPart = (v) => String(v).toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");   // DB text inside class="": never a quote
  function severityPill(severity) { return `<span class="severity-pill severity-${classPart(severity)}"><i></i>${escapeHtml(severity)}</span>`; }
  function statusPill(status) { return `<span class="status-pill status-${classPart(status)}"><i></i>${escapeHtml(status)}</span>`; }
  function cameraCard(camera) {
    return `<button class="camera-preview-card" data-action="open-camera" data-camera="${escapeHtml(camera.id)}" aria-label="Open ${escapeHtml(camera.name)} camera">
      ${streamSurface(camera, true)}
      <div class="camera-card-meta"><span><strong>${escapeHtml(camera.id)}</strong><small>${escapeHtml(camera.name)}</small></span><span class="camera-card-status"><i class="status-dot ${camera.status === "live" ? "online" : camera.status === "offline" ? "offline" : "maintenance"}"></i>${escapeHtml(cameraState(camera))}</span></div>
    </button>`;
  }

  function incidentRow(incident, compact = false) {
    return `<div class="incident-row ${compact ? "compact" : ""}"><span class="incident-row-marker sev-${incident.severity.toLowerCase()}">${icon(incident.severity === "High" ? "alert" : incident.severity === "Low" ? "check" : "alert", 14)}</span><button class="incident-row-main" data-action="open-incident" data-id="${escapeHtml(incident.id)}"><span><strong>${escapeHtml(incident.location)}</strong>${severityPill(incident.severity)}</span><small>${escapeHtml(incident.id)} <i>·</i> ${escapeHtml(incident.time)}</small></button>${statusPill(incident.dispatchStatus)}<button class="icon-button tiny row-arrow" data-action="open-incident" data-id="${escapeHtml(incident.id)}" aria-label="View ${escapeHtml(incident.id)}">${icon("chevronRight", 15)}</button></div>`;
  }

  function localDateKey(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function activityChart(range) {
    const today = new Date();
    const periods = range === "This year"
      ? Array.from({ length: today.getMonth() + 1 }, (_, month) => {
          const start = new Date(today.getFullYear(), month, 1);
          const end = new Date(today.getFullYear(), month + 1, 0);
          return { start, end, label: new Intl.DateTimeFormat(undefined, { month: "short" }).format(start) };
        })
      : Array.from({ length: range === "Last 30 days" ? 5 : 7 }, (_, index) => {
          const periodCount = range === "Last 30 days" ? 5 : 7;
          const periodDays = range === "Last 30 days" ? 7 : 1;
          const daysBack = (periodCount - index - 1) * periodDays;
          const end = new Date(today);
          end.setDate(today.getDate() - daysBack);
          const start = new Date(end);
          start.setDate(end.getDate() - periodDays + 1);
          const label = periodDays === 1 ? new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(end) : `${start.getDate()}–${end.getDate()}`;
          return { start, end, label };
        });
    const counts = periods.map(({ start, end, label }) => {
      const startKey = localDateKey(start);
      const endKey = localDateKey(end);
      const records = state.incidents.filter((incident) => incident.date >= startKey && incident.date <= endKey);
      return { label, detected: records.length, relayed: records.filter((incident) => incident.dispatchStatus === "Auto-relayed").length };
    });
    return { counts, max: Math.max(1, ...counts.map((item) => item.detected)), caption: `${range} · ${counts.reduce((sum, item) => sum + item.detected, 0)} ${isLive() ? "detector" : "fixture"} records` };
  }

  /* New interface chart (best practice: zero baseline, light gridlines with round numbers, the totals people look for
   * first above the chart, exact values on hover or keyboard focus, and a striped second series so the two are told
   * apart without colour). */
  function modernChart(chart) {
    const total = chart.counts.reduce((sum, c) => sum + c.detected, 0);
    const relayed = chart.counts.reduce((sum, c) => sum + c.relayed, 0);
    const pct = (n, of) => (of ? Math.round((n / of) * 100) : 0);
    const busiest = chart.counts.reduce((best, c) => (c.detected > best.detected ? c : best), chart.counts[0] || { label: "—", detected: 0 });
    const raw = chart.max / 4;
    const pow = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-9)));
    const step = Math.max(1, Math.ceil([1, 2, 5, 10].find((n) => n * pow >= raw) * pow));
    const top = step * 4;
    const ticks = [4, 3, 2, 1, 0].map((i) => i * step);
    const range = state.chartRange.toLowerCase();
    return `<div class="mchart-summary">
        <div><span>Detected</span><strong>${total}</strong><small>${escapeHtml(state.chartRange)}</small></div>
        <div><span>Auto-relayed</span><strong>${relayed}</strong><small>${pct(relayed, total)}% of detections</small></div>
        <div><span>Busiest</span><strong>${total ? escapeHtml(busiest.label) : "—"}</strong><small>${total ? `${busiest.detected} detected` : "No incidents yet"}</small></div>
      </div>
      <div class="mchart-legend" aria-hidden="true"><span><i class="mchart-key detected"></i>Detected</span><span><i class="mchart-key relayed"></i>Auto-relayed</span></div>
      <div class="mchart" role="group" aria-label="Detected and auto-relayed incidents, ${escapeHtml(range)}">
        <div class="mchart-grid" aria-hidden="true">${ticks.map((t) => `<div class="mchart-line"><span>${t}</span></div>`).join("")}</div>
        <div class="mchart-cols">${chart.counts.map((c) => `<button type="button" class="mchart-col" aria-label="${escapeHtml(c.label)}: ${c.detected} detected, ${c.relayed} auto-relayed">
          <span class="mchart-bars" aria-hidden="true"><span class="mchart-bar detected" style="height:${(c.detected / top) * 100}%">${c.detected ? `<b>${c.detected}</b>` : ""}</span><span class="mchart-bar relayed" style="height:${(c.relayed / top) * 100}%"></span></span>
          <span class="mchart-label" aria-hidden="true">${escapeHtml(c.label)}</span>
          <span class="mchart-tip" aria-hidden="true"><strong>${escapeHtml(c.label)}</strong><span><i class="mchart-key detected"></i>Detected<b>${c.detected}</b></span><span><i class="mchart-key relayed"></i>Auto-relayed<b>${c.relayed}</b></span><small>${c.detected ? `${pct(c.relayed, c.detected)}% relayed automatically` : "No incidents"}</small></span>
        </button>`).join("")}</div>
        ${total ? "" : `<div class="mchart-empty">No incidents in this period</div>`}
      </div>`;
  }

  const EVENT_KIND = { verified: "incident", damage: "incident", solo: "incident", stranded: "incident", rejected: "system", merged: "relayed", relink: "camera" };
  function activityItems() {
    if (!isLive()) return MOCKS.activity;
    return state.events.filter((e) => e.event !== "relink").slice(0, 4)
      .map((e) => ({ kind: EVENT_KIND[e.event] || "system", text: `${titleCase(String(e.event).replace(/_/g, " "))}: ${e.detail}`, time: eventWhere(e) }));
  }
  // "CAM-009 · 4:02:31 PM" for the live scanner (its source is the gateway's stream address, t is clock time);
  // "test_video_11.mp4 · 12.4 s" for a video file (t is seconds into the video)
  function eventWhere(e) {
    const src = String(e.source || "");
    const live = /^rtsps?:/i.test(src);
    const name = live ? (src.match(/\/(CAM-[A-Za-z0-9]+)-[0-9a-f]{12}/) || [])[1] || "Live camera" : src.split(/[\\/]/).pop();
    const when = e.t == null ? "" : e.t > 1e9
      ? new Date(e.t * 1000).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" })
      : `${e.t.toFixed(1)} s`;
    return [name, when].filter(Boolean).join(" · ");
  }

  // ===== Activity details: every detector note, newest first, 5 a page =====
  const ACTIVITY_PAGE = 5;
  const ACTIVITY_FILTERS = [["all", "All"], ["incident", "Crash evidence"], ["rejected", "Ruled out"], ["other", "Tracking"]];
  const ACTIVITY_LOOK = {
    incident: ["alert", "Crash evidence"], relayed: ["layers", "Merged"], camera: ["camera", "Tracking"], system: ["spark", "Detector"], rejected: ["shield", "Ruled out"]
  };
  function activityRows() {
    if (!isLive()) return MOCKS.activity.map((a) => ({ kind: a.kind, title: a.text, detail: "", where: a.time, incident: null }));
    return state.events.map((e) => {
      const kind = e.event === "rejected" ? "rejected" : EVENT_KIND[e.event] || "system";
      const incident = e.t == null ? null : state.incidents.find((i) => i.detection?.source === e.source && i.detection?.tEvent != null && Math.abs(i.detection.tEvent - e.t) <= 10) || null;
      return { kind, title: titleCase(String(e.event).replace(/_/g, " ")), detail: e.detail, where: eventWhere(e), incident };
    });
  }
  function activityModal() {
    const all = activityRows();
    const filter = state.activityFilter || "all";
    const match = (r) => filter === "all" || r.kind === filter || (filter === "other" && !["incident", "rejected"].includes(r.kind));
    const rows = all.filter(match);
    const pages = Math.max(1, Math.ceil(rows.length / ACTIVITY_PAGE));
    const page = Math.min(Math.max(1, state.activityPage || 1), pages);
    const shown = rows.slice((page - 1) * ACTIVITY_PAGE, page * ACTIVITY_PAGE);
    const count = (key) => all.filter((r) => key === "all" || r.kind === key || (key === "other" && !["incident", "rejected"].includes(r.kind))).length;
    const chips = ACTIVITY_FILTERS.map(([key, label]) => `<button class="activity-chip ${filter === key ? "on" : ""}" data-action="activity-filter" data-filter="${key}" aria-pressed="${filter === key}">${label} <span>${count(key)}</span></button>`).join("");
    const list = shown.length ? shown.map((r) => {
      const [glyph, label] = ACTIVITY_LOOK[r.kind] || ACTIVITY_LOOK.system;
      return `<article class="activity-row kind-${r.kind}"><span class="activity-row-icon">${icon(glyph, 16)}</span><div class="activity-row-body">
        <div class="activity-row-top"><strong>${escapeHtml(r.title)}</strong><span class="activity-kind">${label}</span></div>
        ${r.detail ? `<p>${escapeHtml(r.detail)}</p>` : ""}
        <div class="activity-row-meta"><span>${icon("clock", 13)} ${escapeHtml(r.where || "")}</span>${r.incident ? `<button class="activity-open" data-action="activity-open" data-id="${escapeHtml(r.incident.id)}">${icon("arrow", 13)} ${escapeHtml(r.incident.id)}</button>` : ""}</div>
      </div></article>`;
    }).join("") : `<div class="activity-empty">${icon("clock", 22)}<strong>${all.length ? "Nothing in this filter" : "No detector notes yet"}</strong><small>${all.length ? "Choose another filter above." : "They appear here while the accident scanner watches a camera."}</small></div>`;
    const from = rows.length ? (page - 1) * ACTIVITY_PAGE + 1 : 0;
    const nums = Array.from({ length: pages }, (_, i) => i + 1).filter((n) => n === 1 || n === pages || Math.abs(n - page) <= 1);
    const pager = pages < 2 ? "" : `<div class="activity-pager"><button class="page-arrow" data-action="activity-page" data-page-number="${page - 1}" ${page === 1 ? "disabled" : ""} aria-label="Previous page">${icon("chevronLeft", 16)}</button>${nums.map((n, i) => `${i && n - nums[i - 1] > 1 ? `<span class="page-gap" aria-hidden="true">…</span>` : ""}<button class="page-number ${n === page ? "current" : ""}" data-action="activity-page" data-page-number="${n}" ${n === page ? 'aria-current="page"' : ""}>${n}</button>`).join("")}<button class="page-arrow" data-action="activity-page" data-page-number="${page + 1}" ${page === pages ? "disabled" : ""} aria-label="Next page">${icon("chevronRight", 16)}</button></div>`;
    return `<div class="modal-backdrop" data-action="close-modal"><section class="modal-card activity-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
      <div class="modal-header"><div><span class="modal-kicker">${isLive() ? "Detector notes" : "Fixture activity"}</span><h2 id="modal-title">Activity</h2></div><button class="icon-button" data-action="close-modal" aria-label="Close">${icon("close", 18)}</button></div>
      <div class="activity-chips" role="group" aria-label="Show notes">${chips}</div>
      <div class="activity-list">${list}</div>
      <div class="activity-foot"><span>${rows.length ? `${from}–${from + shown.length - 1} of ${rows.length}` : ""}</span>${pager}</div>
    </section></div>`;
  }

  function dashboardPage() {
    const chart = activityChart(state.chartRange);
    const relayed = state.incidents.filter((incident) => incident.dispatchStatus === "Auto-relayed").length;
    const highSeverity = state.incidents.filter((incident) => incident.severity === "High").length;
    const online = state.cameras.filter((camera) => camera.status === "live").length;
    const total = state.incidents.length;
    const today = localDateKey(new Date());
    const todayCount = state.incidents.filter((incident) => incident.date === today).length;
    const waiting = state.incidents.filter(needsAction).length;
    const pct = (n, of) => (of ? Math.round((n / of) * 100) : 0);
    const camerasPct = pct(online, state.cameras.length);
    // [label, value, icon, tone, note, share 0-100 for the bar, page it opens]
    const cards = [
      ["Incident records", total, "list", "blue", todayCount ? `${todayCount} today` : "None today", null, "logs"],
      ["Cameras online", `${online}<small> / ${state.cameras.length}</small>`, "camera", !state.cameras.length ? "blue" : camerasPct >= 90 ? "green" : camerasPct >= 60 ? "amber" : "red",
        !state.cameras.length ? "No cameras set up" : online === state.cameras.length ? "All cameras up" : `${state.cameras.length - online} need attention`, camerasPct, "footage"],
      isLive() ? ["Awaiting review", waiting, "clock", waiting ? "amber" : "green", waiting ? `${pct(waiting, total)}% of incidents · needs action` : "Nothing waiting", pct(waiting, total), "logs"]
        : ["Auto-relayed", relayed, "arrow", "green", `${pct(relayed, total)}% of incidents`, pct(relayed, total), "logs"],
      ["High severity", highSeverity, "alert", highSeverity ? "red" : "green", `${pct(highSeverity, total)}% of incidents`, pct(highSeverity, total), "logs"]
    ];
    const action = `<span class="fixture-label">${escapeHtml(datasetLabel())}</span><button class="button button-secondary" data-action="refresh-dashboard">${icon("refresh", 15)} Refresh view</button>`;
    return `${pageHeading("Dashboard", action)}
      <section class="metric-grid" aria-label="Incident summary">${cards.map(([label, value, glyph, tone, note, share, page]) => `<button class="metric-card tone-${tone}" data-page="${page}" aria-label="${escapeHtml(label)}: ${escapeHtml(String(value).replace(/<[^>]+>/g, ""))}. ${escapeHtml(note)}"><div class="metric-card-top"><span>${escapeHtml(label)}</span><span class="metric-icon">${icon(glyph, 17)}</span></div><div class="metric-value-row"><strong>${value}</strong></div><div class="metric-foot">${share != null ? `<span class="metric-bar"><i style="--share:${share}%"></i></span>` : ""}<small>${escapeHtml(note)}</small></div></button>`).join("")}</section>
      <section class="dashboard-main-grid">
        <div class="panel live-panel"><div class="panel-header"><div class="panel-title-wrap"><span class="panel-title-icon lime-icon">${icon("camera", 17)}</span><h2>Camera feeds</h2></div><button class="button button-quiet" data-page="footage">All cameras ${icon("arrow", 14)}</button></div><div class="live-camera-grid">${state.cameras.filter((camera) => camera.status === "live").slice(0, 4).map((camera) => cameraCard(camera)).join("")}</div><div class="panel-foot"><span><i class="status-dot online"></i> ${online} of ${state.cameras.length} ${isLive() ? "cameras" : "fixtures"} marked live</span><button data-page="footage" class="text-button">Camera list ${icon("arrow", 13)}</button></div></div>
      </section>
      <section class="dashboard-lower-grid"><div class="panel chart-panel"><div class="panel-header"><div class="panel-title-wrap"><span class="panel-title-icon blue-icon">${icon("layers", 17)}</span><div><h2>Detection and relay activity</h2><p>${escapeHtml(chart.caption)}</p></div></div><select class="select-compact" id="chart-range" aria-label="Incident activity range"><option ${state.chartRange === "Last 7 days" ? "selected" : ""}>Last 7 days</option><option ${state.chartRange === "Last 30 days" ? "selected" : ""}>Last 30 days</option><option ${state.chartRange === "This year" ? "selected" : ""}>This year</option></select></div>${state.settings.modernUI ? modernChart(chart) : `<div class="chart-legend"><span><i></i> Detected</span><span><i></i> Auto-relayed</span></div><div class="activity-chart" role="img" aria-label="Incident detection and relay counts for ${escapeHtml(state.chartRange.toLowerCase())}">${chart.counts.map((item) => `<div class="chart-column" title="${escapeHtml(item.label)}: ${item.detected} detected, ${item.relayed} auto-relayed"><div class="chart-bars"><span class="chart-bar detected" style="height:${Math.max(item.detected ? 4 : 0, item.detected / chart.max * 100)}%"></span><span class="chart-bar relayed" style="height:${Math.max(item.relayed ? 4 : 0, item.relayed / chart.max * 100)}%"></span></div><small>${escapeHtml(item.label)}</small></div>`).join("")}</div>`}</div>
        <div class="panel activity-panel"><div class="panel-header"><div class="panel-title-wrap"><span class="panel-title-icon purple-icon">${icon("clock", 17)}</span><h2>Recent activity</h2></div><button class="icon-button" data-action="activity-details" aria-label="Activity details">${icon("more", 16)}</button></div><div class="timeline-list">${activityItems().map((event) => `<div class="timeline-item"><span class="timeline-icon ${event.kind}">${icon(event.kind === "incident" ? "alert" : event.kind === "camera" ? "camera" : event.kind === "relayed" ? "check" : "shield", 14)}</span><span><strong>${escapeHtml(event.text)}</strong><small>${escapeHtml(event.time)} <i>·</i> ${isLive() ? "Detector note" : "Fixture activity"}</small></span></div>`).join("")}</div><button class="panel-full-link" data-action="activity-details">Activity details ${icon("arrow", 14)}</button></div></section>`;
  }

  // ===== System status page: one card per server AcciSense runs on, with its CPU, RAM, GPU and VRAM: every camera
  // gateway PC (gateways table, each writes its row every 10 s); before any gateway registered, the single gateway's
  // alert_settings.stream_gateway_stats. Re-read every 10 s while the page is open. =====
  const OS_NAME = { windows: "Windows", macos: "Mac", linux: "Linux" };
  function gatewayCameraCount(g) { return state.cameras.filter((c) => (c.gatewayId || primaryGateway()?.id) === g.id).length; }
  function primaryGateway() { return state.gateways.find((g) => g.is_primary) || null; }
  function servers() {
    if (state.gateways.length) return state.gateways.map((g) => {
      const n = gatewayCameraCount(g);
      const legacy = state.alertSettings?.stream_gateway_stats;   // an older gateway build reports only there
      const stats = g.is_primary && legacy?.at && (!g.stats?.at || legacy.at > g.stats.at) ? legacy : g.stats;
      return { id: g.id, name: g.name, glyph: "camera", stats,
        role: `Camera gateway${g.platform ? ` · ${OS_NAME[g.platform] || g.platform}` : ""}${g.is_primary ? " · primary (takes unassigned cameras)" : ""} · ${n} camera${n === 1 ? "" : "s"}` };
    });
    const s = state.alertSettings;
    return [
      { id: "gateway", name: "Camera gateway PC", role: "Relays the cameras to the dashboard and runs the accident AI", glyph: "camera", stats: s?.stream_gateway_stats }
    ];
  }
  function serverCard(server) {
    const st = server.stats;
    const at = st?.at ? new Date(st.at) : null;
    const age = at ? Math.max(0, Math.round((Date.now() - at.getTime()) / 1000)) : null;
    const fresh = age != null && age < 60;
    const gb = (mb) => (Number(mb) / 1024).toFixed(1);
    const pct = (used, total) => (total ? Math.round((used / total) * 100) : null);
    const meters = [
      ["CPU", st?.cpu ? Math.round(st.cpu.percent) : null, st?.cpu ? "Processor load" : "Not reported yet"],
      ["RAM", st?.ram ? pct(st.ram.used_mb, st.ram.total_mb) : null, st?.ram ? `${gb(st.ram.used_mb)} of ${gb(st.ram.total_mb)} GB` : "Not reported"],
      ["GPU", st?.gpu ? Math.round(st.gpu.percent) : null, st?.gpu?.name || "No NVIDIA GPU found"],
      ["VRAM", st?.gpu ? pct(st.gpu.used_mb, st.gpu.total_mb) : null, st?.gpu ? `${gb(st.gpu.used_mb)} of ${gb(st.gpu.total_mb)} GB` : "No NVIDIA GPU found"]
    ];
    const tone = (v) => (v == null ? "none" : v >= 90 ? "red" : v >= 70 ? "amber" : "green");
    const when = at?.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const [dot, text] = !at ? ["maintenance", "Waiting for its first report"] : fresh ? ["online", "Online"] : ["offline", "Offline"];
    return `<section class="panel server-card ${fresh ? "" : "is-stale"}" aria-label="${escapeHtml(server.name)}">
      <div class="panel-header"><div class="panel-title-wrap"><span class="panel-title-icon blue-icon">${icon(server.glyph, 17)}</span><div><h2>${escapeHtml(server.name)}</h2><p>${escapeHtml(server.role)}</p></div></div><span class="integration-state"><i class="status-dot ${dot}"></i>${text}</span></div>
      <div class="system-meters">${meters.map(([label, value, note]) => `<div class="system-meter tone-${tone(value)}" role="meter" aria-label="${label}: ${escapeHtml(note)}" aria-valuemin="0" aria-valuemax="100" ${value != null ? `aria-valuenow="${value}"` : ""}><div class="system-meter-top"><span>${label}</span><strong>${value != null ? `${value}%` : "—"}</strong></div><span class="system-meter-bar"><i style="--share:${value ?? 0}%"></i></span><small title="${escapeHtml(note)}">${escapeHtml(note)}</small></div>`).join("")}</div>
      ${cameraUsage(st)}
      <div class="panel-foot"><span>${at ? `Last report ${escapeHtml(when)}${fresh ? ` · ${age < 5 ? "just now" : `${age} s ago`}` : ""}` : "It reports here every 10 seconds while it runs."}</span></div>
    </section>`;
  }
  // Each camera scanner's own share of this PC (the gateway sends what every detect_accidents.py measures of itself).
  // One row per camera on a shared 0-100% scale: CPU and GPU as reported, RAM and VRAM as a share of the PC's total.
  function cameraUsage(st) {
    const rows = Object.entries(st?.cameras || {}).sort(([a], [b]) => a.localeCompare(b));
    if (!rows.length) return "";
    const share = (mb, total) => (mb != null && total ? Math.min(100, (mb / total) * 100) : null);
    const gb = (mb) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);
    const cols = [
      ["CPU", (u) => u.cpu_percent, (u) => `${Math.round(u.cpu_percent)}%`],
      ["RAM", (u) => share(u.ram_mb, st.ram?.total_mb), (u) => gb(u.ram_mb)],
      ["GPU", (u) => u.gpu_percent, (u) => `${Math.round(u.gpu_percent)}%`],
      ["VRAM", (u) => share(u.vram_mb, st.gpu?.total_mb), (u) => gb(u.vram_mb)]
    ];
    const sum = (key) => rows.reduce((t, [, u]) => t + (Number(u[key]) || 0), 0);
    const total = { cpu_percent: sum("cpu_percent"), ram_mb: sum("ram_mb"), gpu_percent: sum("gpu_percent"), vram_mb: sum("vram_mb") };
    const name = (id) => getCamera(id)?.name || id;
    const cell = (u, [label, value, text], camLabel) => {
      const v = u[{ CPU: "cpu_percent", RAM: "ram_mb", GPU: "gpu_percent", VRAM: "vram_mb" }[label]] == null ? null : value(u);
      const shown = v == null ? "—" : text(u);
      const tip = v == null ? `${camLabel} ${label}: not measured` : `${camLabel} ${label}: ${shown}${label === "RAM" || label === "VRAM" ? ` (${Math.round(v)}% of the PC)` : " of the PC"}`;
      return `<div class="cam-usage-cell" data-label="${label}" role="img" aria-label="${escapeHtml(tip)}" title="${escapeHtml(tip)}"><span class="cam-usage-bar"><i style="--share:${v == null ? 0 : Math.max(v, 1.5).toFixed(1)}%"></i></span><span class="cam-usage-value">${shown}</span></div>`;
    };
    const row = (id, u, label, cls = "") => `<div class="cam-usage-row ${cls}" role="row"><div class="cam-usage-name" role="rowheader"><strong>${escapeHtml(label)}</strong>${u.fps != null ? `<small>${u.fps} fps</small>` : ""}</div>${cols.map((c) => cell(u, c, label)).join("")}</div>`;
    return `<div class="cam-usage" role="table" aria-label="Usage by camera">
      <div class="cam-usage-head" role="row"><span role="columnheader">Usage by camera</span>${cols.map(([l]) => `<span role="columnheader">${l}</span>`).join("")}</div>
      ${rows.map(([id, u]) => row(id, u, `${id} · ${name(id)}`)).join("")}
      ${rows.length > 1 ? row("", total, "All cameras", "is-total") : ""}
      <p class="cam-usage-note">Each camera's accident scanner, as a share of this PC. VRAM is what the AI model holds; the rest of the bars above is the gateway, the browser and other apps.</p>
    </div>`;
  }
  function serverList() {
    if (!isLive() || !state.alertSettings) return `<div class="empty-state"><span class="empty-icon">${icon("monitor", 20)}</span><strong>No servers to show</strong><small>Sign in to the live workspace: servers report their usage there.</small></div>`;
    return servers().map(serverCard).join("");
  }
  function systemPage() {
    const action = isLive() ? `<button class="button button-secondary" data-action="refresh-system">${icon("refresh", 15)} Refresh</button>` : "";
    return `${pageHeading("System status", action)}<p class="page-lead">Usage of the computers AcciSense runs on. Bars turn amber at 70% and red at 90%.</p><div class="server-list" id="server-list">${serverList()}</div>`;
  }
  let statsTimer = null;
  let aiStartTimer = null;
  async function pollAiStart() {   // a redraw schedules the next look itself; an unchanged load does not, so this does
    await loadLiveData();
    clearTimeout(aiStartTimer);
    if (state.cameras.some(aiStarting)) aiStartTimer = setTimeout(pollAiStart, 5000);
  }
  async function refreshSystem() {
    if (!isLive() || !state.alertSettings) return;
    try {
      const [rows, gateways] = await Promise.all([
        window.ACCISENSE_DATA.write("GET", "alert_settings", "?select=stream_gateway_stats&id=eq.1"),
        window.ACCISENSE_DATA.write("GET", "gateways", "?select=*&order=is_primary.desc,name.asc").catch(() => null)
      ]);
      if (rows?.[0]) state.alertSettings.stream_gateway_stats = rows[0].stream_gateway_stats;
      if (Array.isArray(gateways)) state.gateways = gateways;
    } catch { /* keep the last values; each card shows how old they are */ }
    drawSystem();
  }
  function drawSystem() {
    const list = $("#server-list"); if (list && state.page === "system") list.innerHTML = serverList();
    $$("[data-usage]").forEach((el) => { const camera = getCamera(el.dataset.usage); if (camera) el.outerHTML = footageUsage(camera); });
  }
  // This camera's scanner usage as its gateway last reported it: { usage, stats (the whole PC), gateway } or null
  function usageOfCamera(id) {
    const legacy = state.alertSettings?.stream_gateway_stats;
    const sources = [...state.gateways.map((g) => ({ stats: g.stats, gateway: g.name })), ...(legacy ? [{ stats: legacy, gateway: "Camera gateway PC" }] : [])];
    const found = sources.filter((src) => src.stats?.cameras?.[id]).sort((a, b) => (b.stats.cameras[id].at || 0) - (a.stats.cameras[id].at || 0))[0];
    return found ? { usage: found.stats.cameras[id], stats: found.stats, gateway: found.gateway } : null;
  }
  // Footage: the selected camera's own share of the PC that scans it (same numbers as System status > Usage by camera)
  function footageUsage(camera) {
    if (!isLive()) return "";
    const found = usageOfCamera(camera.id);
    const reportAge = found?.stats?.at ? (Date.now() - new Date(found.stats.at).getTime()) / 1000 : Infinity;
    if (!found || reportAge > 60) return `<div class="footage-usage is-empty" data-usage="${escapeHtml(camera.id)}"><span class="footage-usage-title"><b>${icon("monitor", 14)} AI scanner usage</b></span><small>Not reported: no gateway is scanning this camera right now.</small></div>`;
    const { usage: u, stats: st, gateway } = found;
    const gb = (mb) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);
    const share = (mb, total) => (mb != null && total ? Math.min(100, (mb / total) * 100) : null);
    const items = [
      ["CPU", u.cpu_percent, u.cpu_percent != null ? `${Math.round(u.cpu_percent)}%` : null, "of the PC's processor"],
      ["RAM", share(u.ram_mb, st.ram?.total_mb), u.ram_mb != null ? gb(u.ram_mb) : null, st.ram?.total_mb ? `of ${gb(st.ram.total_mb)}` : ""],
      ["GPU", u.gpu_percent, u.gpu_percent != null ? `${Math.round(u.gpu_percent)}%` : null, "of the graphics card"],
      ["VRAM", share(u.vram_mb, st.gpu?.total_mb), u.vram_mb != null ? gb(u.vram_mb) : null, st.gpu?.total_mb ? `of ${gb(st.gpu.total_mb)}, held by the AI model` : "held by the AI model"]
    ];
    return `<div class="footage-usage" data-usage="${escapeHtml(camera.id)}"><span class="footage-usage-title"><b>${icon("monitor", 14)} AI scanner usage</b><small>on ${escapeHtml(gateway)}${u.fps != null ? ` · ${u.fps} fps` : ""}${camera.detectPedestrians ? " · watching pedestrians" : ""}</small></span>
      ${items.map(([label, v, text, note]) => { const tip = text ? `${label}: ${text} ${note}` : `${label}: not measured`; return `<div class="footage-usage-item" title="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}"><span>${label}<strong>${text || "—"}</strong></span><span class="cam-usage-bar"><i style="--share:${v == null ? 0 : Math.max(v, 1.5).toFixed(1)}%"></i></span></div>`; }).join("")}</div>`;
  }
  function startStats() { if (statsTimer || !isLive()) return; statsTimer = setInterval(refreshSystem, 10000); }
  function stopStats() { clearInterval(statsTimer); statsTimer = null; }

  // ===== Camera signal: the round trip from this browser to the server that streams the camera (every 15 s on
  // Footage), combined with the camera link reported by the stream gateway (packet loss on the camera's own connection).
  // A browser can only send HTTPS, which runs over TCP (no ICMP or UDP ping): it asks the stream server's bare address
  // (one small answer: no playlist, no redirect, no video session) three times on the same connection and keeps the
  // fastest, so a new connection's TLS handshake or a busy moment does not count as the network's delay. =====
  const pings = {};   // camera id -> { ms, ok, at }
  let pingTimer = null;
  const pingTargets = new Map();   // stream server origin -> the last result, shared by its cameras
  async function pingOrigin(origin) {
    let best = null;
    for (let i = 0; i < 3; i++) {
      const control = new AbortController();
      const limit = setTimeout(() => control.abort(), 4000);
      const started = performance.now();
      try {
        await fetch(`${origin}/?ping=${Date.now()}`, { cache: "no-store", mode: "no-cors", signal: control.signal });   // any answer, even 404, counts
        const ms = performance.now() - started;
        best = best == null ? ms : Math.min(best, ms);
      } catch { /* no answer, blocked, or over 4 s */ }
      clearTimeout(limit);
    }
    return best == null ? { ok: false, ms: null } : { ok: true, ms: Math.max(1, Math.round(best)) };
  }
  async function pingCameras() {
    if (state.page !== "footage" || !isLive()) return;
    const cameras = state.cameras.filter((c) => c.streamUrl && !isDemoFeed(c.streamUrl));
    const originOf = (camera) => { try { return new URL(camera.streamUrl).origin; } catch { return null; } };
    const origins = [...new Set(cameras.map(originOf).filter(Boolean))];
    await Promise.all(origins.map(async (origin) => pingTargets.set(origin, await pingOrigin(origin))));
    for (const camera of cameras) {
      const result = pingTargets.get(originOf(camera));
      if (result) pings[camera.id] = { ...result, at: Date.now() };
    }
    refreshSignals();
  }
  function startPings() { if (pingTimer || !isLive()) return; pingCameras(); pingTimer = setInterval(pingCameras, 15000); }
  function stopPings() { clearInterval(pingTimer); pingTimer = null; }

  const SIGNAL_NAMES = ["No signal", "Weak", "Fair", "Good", "Strong"];
  const SIGNAL_TONES = ["bad", "poor", "fair", "good", "great"];
  function signalOf(camera) {
    if (!isLive() || !camera.streamUrl) return { level: null, tone: "none", label: isLive() ? "No stream" : "Fixture" };
    const ping = pings[camera.id], link = camera.linkStats;
    if (link?.state === "error") return { level: 0, tone: "bad", label: "Camera unreachable", note: link.error || "" };
    if (!ping) return { level: null, tone: "none", label: "Checking…" };
    if (!ping.ok) return { level: 0, tone: "bad", label: "No answer", note: "this browser cannot reach the stream server (offline, blocked by the network, or a local-network permission)" };
    // round trip over HTTPS/TCP: under 100 ms feels instant, 250 ms is fine for live video, past 600 ms it lags
    let level = ping.ms <= 100 ? 4 : ping.ms <= 250 ? 3 : ping.ms <= 600 ? 2 : 1;
    if (link?.loss_pct > 5) level = Math.min(level, 1); else if (link?.loss_pct > 1) level = Math.min(level, 2);
    return { level, tone: SIGNAL_TONES[level], label: SIGNAL_NAMES[level], ms: ping.ms };
  }
  function signalBadge(camera, full = false) {
    const s = signalOf(camera), link = camera.linkStats;
    const details = [s.label, s.ms != null && `ping ${s.ms} ms (HTTPS over TCP, this browser to the stream server)`, link?.loss_pct != null && `${link.loss_pct}% packet loss`,
      link?.kbps && `${(link.kbps / 1000).toFixed(1)} Mbps from the camera`, s.note].filter(Boolean).join(" · ");
    const bars = [1, 2, 3, 4].map((n) => `<i class="${s.level != null && n <= s.level ? "on" : ""}"></i>`).join("");
    const text = full ? (s.ms != null ? `${s.ms} ms · ${s.label}` : s.label) : (s.ms != null ? `${s.ms} ms` : s.level === 0 ? "—" : "");
    return `<span class="signal tone-${s.tone} ${full ? "full" : ""}" data-signal="${escapeHtml(camera.id)}" title="${escapeHtml(details)}" aria-label="Signal: ${escapeHtml(details)}"><span class="signal-bars" aria-hidden="true">${bars}</span>${text ? `<span class="signal-text">${escapeHtml(text)}</span>` : ""}</span>`;
  }
  function refreshSignals() {
    $$("[data-signal]").forEach((el) => { const camera = getCamera(el.dataset.signal); if (camera) el.outerHTML = signalBadge(camera, el.classList.contains("full")); });
  }

  // Recordings: the crash clips the detector uploaded for this camera, newest first.
  const RANGE_MS = { "Last 24 hours": 864e5, "Last 7 days": 7 * 864e5, "Last 30 days": 30 * 864e5 };
  function cameraClips(cameraId) {
    const since = Date.now() - (RANGE_MS[state.footageRange] || RANGE_MS["Last 24 hours"]);
    return state.incidents.filter((i) => i.cameraId === cameraId && i.clipUrl && incidentTime(i) >= since).sort((a, b) => incidentTime(b) - incidentTime(a));
  }

  function footagePage() {
    const camera = getCamera(state.selectedCamera) || state.cameras[0];
    if (!camera) return `${pageHeading("Footage", can("admin") && isLive() ? `<button class="button button-primary" data-action="add-camera">${icon("plus", 15)} Set up camera</button>` : "")}<div class="panel empty-state"><span class="empty-icon">${icon("camera", 19)}</span><strong>No cameras yet</strong><small>${can("admin") ? "Set up the first camera to see its feed here." : "An admin adds cameras."}</small></div>`;
    const clips = state.footageLive ? [] : cameraClips(camera.id);
    const clip = clips.find((i) => i.id === state.recordingClipId) || clips[0] || null;
    const linked = state.footageLive ? [...state.incidents].filter((i) => i.cameraId === camera.id).sort((a, b) => incidentTime(b) - incidentTime(a))[0] : clip;
    const cameraList = state.cameras.filter((item) => {
      const statusMatch = state.cameraStatus === "all" || (state.cameraStatus === "online" ? item.status === "live" : item.status !== "live");
      const searchMatch = `${item.id} ${item.name} ${item.location} ${item.locationDescription || ""}`.toLowerCase().includes(state.footageSearch.toLowerCase());
      return statusMatch && searchMatch;
    });
    const range = state.footageRange.toLowerCase();
    const action = `${can("admin") ? `<button class="button button-secondary" data-action="add-camera">${icon("plus", 15)} Set up camera</button>` : ""}<div class="segmented footage-mode pill-tabs" data-seg="footage-mode"><span class="seg-indicator" aria-hidden="true"></span><span class="seg-hover" aria-hidden="true"></span><button id="live-mode-button" class="${state.footageLive ? "selected" : ""}" data-action="footage-mode" data-mode="live">Live</button><button id="recorded-mode-button" class="${state.footageLive ? "" : "selected"}" data-action="footage-mode" data-mode="recordings">Recordings</button></div>${state.footageLive && (camera.status !== "live" || camera.streamUrl) ? `<button class="button button-primary" data-action="retry-camera">${icon("refresh", 15)} Reconnect</button>` : ""}`;
    const frame = state.footageLive ? streamSurface(camera)
      : clip ? `<div class="stream-surface"><video id="camera-video" class="stream-video" playsinline preload="metadata" crossorigin="anonymous" src="${escapeHtml(clipSrc(clip))}" ${clipData(clip)}${clip.snapshotUrl ? ` poster="${escapeHtml(clip.snapshotUrl)}"` : ""}></video>${clipViewSwitch(clip)}</div>`
      : `<div class="stream-surface"><video id="camera-video" class="stream-video" playsinline></video><div class="stream-empty">${icon("clock", 24)}<strong>No recorded clips</strong><small>No crash clips from ${escapeHtml(camera.id)} in the ${escapeHtml(range)}.${isLive() ? "" : " Fixture records carry no clips."}</small></div></div>`;
    const clipList = state.footageLive ? "" : `<div class="clip-list"><div class="clip-list-head"><strong>Crash clips</strong><small>${clips.length} in the ${escapeHtml(range)}</small></div>${clips.length ? `<div class="clip-items">${clips.map((item) => `<button class="clip-item ${clip?.id === item.id ? "selected" : ""}" data-action="play-clip" data-id="${escapeHtml(item.id)}"><span class="clip-time">${escapeHtml(relativeTime(item))}</span>${severityPill(item.severity)}<small>${escapeHtml(item.id)}</small></button>`).join("")}</div>` : ""}</div>`;
    let footerText = `Camera ${camera.status}`;
    if (!state.footageLive) footerText = "Each clip runs from 10 s before to 15 s after the crash";
    else if (isLive() && camera.streamUrl) { try { footerText = `Stream from ${new URL(camera.streamUrl).host}`; } catch { footerText = "Stream address set"; } }
    else if (camera.status === "live") footerText = isLive() ? "No stream address yet" : "No stream source attached";
    const detailsLabel = isLive() && can("admin") ? "Camera settings" : "Camera details";
    return `${pageHeading("Footage", action)}
      <div class="toolbar footage-toolbar"><div class="segmented pill-tabs" data-seg="camera-status" aria-label="Filter camera status"><span class="seg-indicator" aria-hidden="true"></span><span class="seg-hover" aria-hidden="true"></span><button class="${state.cameraStatus === "all" ? "selected" : ""}" data-action="camera-filter-status" data-status="all">All cameras <span>${state.cameras.length}</span></button><button class="${state.cameraStatus === "online" ? "selected" : ""}" data-action="camera-filter-status" data-status="online">Online <span>${state.cameras.filter((item) => item.status === "live").length}</span></button><button class="${state.cameraStatus === "attention" ? "selected" : ""}" data-action="camera-filter-status" data-status="attention">Needs attention <span>${state.cameras.filter((item) => item.status !== "live").length}</span></button></div>${state.footageLive ? "" : `<label class="toolbar-select">${icon("clock", 15)}<select id="footage-range" aria-label="Recording time range"><option ${state.footageRange === "Last 24 hours" ? "selected" : ""}>Last 24 hours</option><option ${state.footageRange === "Last 7 days" ? "selected" : ""}>Last 7 days</option><option ${state.footageRange === "Last 30 days" ? "selected" : ""}>Last 30 days</option></select>${icon("chevron", 13)}</label>`}<label class="toolbar-search">${icon("search", 15)}<input id="camera-filter" type="search" value="${escapeHtml(state.footageSearch)}" placeholder="Search cameras…"/></label><button class="button button-quiet" data-action="export-footage">${icon("download", 15)} Export frame</button></div>
      <div class="footage-layout"><section class="panel camera-list-panel"><div class="panel-header"><div><h2>Camera list</h2><p>${cameraList.length} configured</p></div><button class="icon-button" data-action="refresh-cameras" aria-label="Refresh camera list">${icon("refresh", 15)}</button></div><div class="camera-list">${cameraList.length ? cameraList.map((item) => `<div class="camera-list-row"><button class="camera-list-item ${state.selectedCamera === item.id ? "selected" : ""}" data-action="select-camera" data-camera="${escapeHtml(item.id)}"><span class="camera-row-icon">${icon("camera", 16)}</span><span class="camera-row-copy"><strong>${escapeHtml(item.id)} <i class="status-dot ${item.status === "live" ? "online" : item.status === "offline" ? "offline" : "maintenance"}"></i>${signalBadge(item)}</strong><small>${escapeHtml(item.location)} · ${escapeHtml(item.name)}</small></span>${icon("chevronRight", 14)}</button>${can("admin") ? `<button class="camera-delete" data-action="ask-delete-camera" data-camera="${escapeHtml(item.id)}" aria-label="Delete ${escapeHtml(item.id)}" title="Delete camera">${icon("trash", 15)}</button>` : ""}</div>`).join("") : '<div class="empty-state small-empty"><span class="empty-icon">' + icon("search", 19) + '</span><strong>No cameras found</strong><small>Try a different search or filter.</small></div>'}</div><div class="camera-list-footer"><span class="status-dot online"></span> ${state.cameras.filter((item) => item.status === "live").length} live</div></section>
        <section class="panel video-panel"><div class="video-panel-header"><div><div class="video-title-row"><span class="live-indicator ${camera.status !== "live" ? "is-offline" : ""}"><i></i>${escapeHtml(cameraState(camera))}</span><span class="camera-ref">${escapeHtml(camera.id)}</span>${signalBadge(camera, true)}<span class="stream-mode-badge">${state.footageLive ? "Live view" : `Recordings · ${escapeHtml(state.footageRange)}`}</span></div><h2>${escapeHtml(camera.name)} <span>· ${escapeHtml(camera.location)}</span></h2><p class="location-context">${escapeHtml(camera.locationDescription || "")}</p></div><button class="icon-button" data-action="camera-details" aria-label="${detailsLabel}" title="${detailsLabel}">${icon(detailsLabel === "Camera settings" ? "settings" : "more", 17)}</button></div>
        <div class="video-frame" data-camera-id="${escapeHtml(camera.id)}">${frame}<div class="zoom-rail" aria-label="Zoom"><span>6×</span><input id="zoom-rail-input" type="range" min="1" max="6" step="0.1" value="1" aria-label="Zoom level" title="${ZOOM_KEYS} + scroll on the video to zoom"/><span>1×</span></div></div>
        <div class="video-controls"><button class="video-control-button primary-control" data-action="toggle-play" aria-label="${state.footagePlaying ? "Pause" : "Play"}">${icon(state.footagePlaying ? "pause" : "play", 17)}</button><span class="video-time" data-video-position>--:--</span><input class="scrubber" id="footage-seek" type="range" min="0" max="100" value="${state.footageProgress}" aria-label="Seek video" disabled/><span class="video-time" data-video-duration>--:--</span><button class="video-control-button" data-action="toggle-volume" aria-label="Toggle audio">${icon(state.footageVolume ? "volume" : "volumeOff", 16)}</button>${state.footageLive ? `<button class="video-control-button go-live" data-action="go-live" title="Back to live" aria-label="Back to live"><i></i>LIVE</button>` : ""}<span class="video-control-sep" aria-hidden="true"></span><button class="video-control-button" data-action="zoom" data-step="-1" aria-label="Zoom out" title="Zoom out">${icon("zoomOut", 16)}</button><button class="video-zoom-level" data-action="zoom" data-step="0" title="Reset zoom (${ZOOM_KEYS} + scroll on the video to zoom, drag to move)" aria-label="Reset zoom">1×</button><button class="video-control-button" data-action="zoom" data-step="1" aria-label="Zoom in" title="Zoom in">${icon("zoomIn", 16)}</button><button class="video-control-button record-control" data-action="record-footage" aria-label="Record" title="Record what is playing (saved to your computer)">${icon("record", 15)}<span class="rec-time"></span></button><button class="video-control-button" data-action="fullscreen">${icon("fullscreen", 16)}<span class="sr-only">Toggle full screen</span></button></div>
        ${footageUsage(camera)}
        ${clipList}
        ${linked ? `<button class="linked-incident" data-action="open-incident" data-id="${linked.id}">${icon("alert", 15)}<span><strong>${escapeHtml(linked.id)}</strong><small>${state.footageLive ? "Latest incident · " : ""}${escapeHtml(linked.type)} · ${escapeHtml(relativeTime(linked))}</small></span>${severityPill(linked.severity)}${icon("chevronRight", 15)}</button>` : ""}
        <div class="video-panel-footer"><span><i class="status-dot ${camera.status === "live" ? "online" : camera.status === "offline" ? "offline" : "maintenance"}"></i>${escapeHtml(footerText)}</span><button class="text-button" data-action="open-camera-map">${icon("pin", 14)} View on map</button></div></section></div>`;
  }

  // ===== Video playback. Browsers cannot open RTSP: cameras publish through a gateway (MediaMTX, go2rtc) as
  // HLS (.m3u8) over HTTPS. hls.js plays HLS outside Safari and loads only when a page shows an HLS stream. =====
  const HLS_JS = { src: "https://unpkg.com/hls.js@1.7.4/dist/hls.min.js", integrity: "sha384-p9vgU/7IYJWd3I4STrtqxqR/2cAQlhIX7D/HrTnIMEjjcUox165b7se7sxmm3zDg" };
  let hlsReady = null;
  let hlsPlayers = [];
  function loadHls() {
    hlsReady ??= new Promise((resolve, reject) => {
      const script = Object.assign(document.createElement("script"), { src: HLS_JS.src, integrity: HLS_JS.integrity, crossOrigin: "anonymous", onload: () => resolve(window.Hls), onerror: () => { hlsReady = null; reject(new Error("hls.js did not load")); } });
      document.head.append(script);
    });
    return hlsReady;
  }
  const LIVE_DELAY_MAX = 6;   // seconds: the most a stream's own hold-back may push live playback back (see playStream)
  const streamKind = (url) => (/\.m3u8(\?|#|$)/i.test(url) ? "hls" : /\.(mp4|webm|ogv|mov)(\?|#|$)/i.test(url) ? "file" : "image");
  function stopStreams() { if (recorder && recorder.state !== "inactive") recorder.stop(); hlsPlayers.forEach((player) => player.destroy()); hlsPlayers = []; }
  function attachStreams() {
    stopStreams();
    $$(".stream-surface[data-stream]").forEach((surface) => playStream(surface, surface.dataset.stream));
  }
  function playStream(surface, url) {
    let media = $(".stream-video", surface);
    const empty = $(".stream-empty", surface);
    const say = (title, detail = "") => { if (!empty) return; empty.hidden = false; $("strong", empty).textContent = title; const small = $("small", empty) || empty.appendChild(document.createElement("small")); small.textContent = detail; };
    const playing = () => { if (empty) empty.hidden = true; surface.classList.add("is-playing"); syncFootageControls(); };
    const failed = (detail) => { surface.classList.remove("is-playing"); say("Stream unreachable", surface.classList.contains("compact-stream") ? "" : detail); };
    say("Connecting…");
    const kind = streamKind(url);
    if (kind === "image") {   // MJPEG or a refreshing still image: an <img> keeps drawing new frames by itself
      const image = Object.assign(document.createElement("img"), { className: "stream-video", alt: "", crossOrigin: "anonymous", src: url });
      if (media.id) image.id = media.id;
      image.dataset.cameraId = media.dataset.cameraId || "";
      image.addEventListener("load", playing, { once: true });
      image.addEventListener("error", () => failed("The camera address did not answer. Check the gateway and that it allows this site (CORS)."));
      media.replaceWith(image);
      return;
    }
    media.addEventListener("playing", playing);
    media.addEventListener("error", () => failed("The browser could not play this address."));
    const start = () => media.play().catch(() => {});
    if (kind === "file") media.loop = true;   // a recorded clip standing in for a camera keeps playing
    if (kind === "file") { media.src = url; start(); return; }
    // hls.js first, wherever it runs. The browser's own HLS player only where hls.js cannot (older iPhones): new
    // Chromium (Edge, Chrome, Opera) answers canPlayType("...mpegurl") with "maybe", but its native player cannot
    // parse the gateway's low-latency HLS (DEMUXER_ERROR_COULD_NOT_PARSE) and the stream showed as unreachable.
    const native = () => { if (media.canPlayType("application/vnd.apple.mpegurl")) { media.src = url; start(); return true; } return false; };
    loadHls().then((Hls) => {
      if (!media.isConnected) return;
      if (!Hls?.isSupported()) { if (!native()) failed("This browser cannot play HLS video."); return; }
      // liveSyncDuration 1 s: closer than the stream's own 3-part hold-back (~1.6 s with 4 s camera keyframes); measured
      // 1.55 s -> 1.07 s browser delay over Funnel, no extra stalls (0.7 s stalled). maxLiveSyncPlaybackRate plays up to
      // 1.5x while behind; more than 10 s behind jumps straight back to live
      const player = new Hls({ lowLatencyMode: true, backBufferLength: 30, liveSyncDuration: 1, liveMaxLatencyDuration: 10, maxLiveSyncPlaybackRate: 1.5 });
      hlsPlayers.push(player);
      // Never closer to live than the stream itself allows (its PART-HOLD-BACK, capped below the 10 s jump back to live).
      // The camera allows 0.5 s, so it keeps the 1 s above. The AI view is made at the detector's uneven frame rate and
      // asks for 1.5-3.5 s: held at 1 s its buffer ran dry and it paused every few seconds (measured over the Funnel:
      // 4 pauses, 8.4 s stalled in 40 s). hls.js speeds up to cut delay but never slows down to add it, so after a
      // pause playback restarts at the safe distance instead of where the buffer ran out.
      player.on(Hls.Events.LEVEL_UPDATED, (_, data) => {
        const hold = Math.min(data.details?.partHoldBack || 0, LIVE_DELAY_MAX);
        if (hold > player.config.liveSyncDuration) player.config.liveSyncDuration = hold;
      });
      media.addEventListener("waiting", () => {
        const target = player.targetLatency, latency = player.latency, at = player.liveSyncPosition;
        if (target && at != null && latency < target - 0.25) media.currentTime = at;   // a rewound picture is further back: left alone
      });
      player.on(Hls.Events.ERROR, (_, data) => { if (data.fatal) failed(data.type === "networkError" ? "The stream did not answer. Check the gateway, HTTPS and CORS." : "The stream could not be decoded."); });
      media.hls = player;   // live rewind changes its catch-up settings (seekLive)
      player.loadSource(url);
      player.attachMedia(media);
      start();
    }).catch(() => { if (!native()) failed("The video player could not load. Check the network."); });
  }

  // ===== Incident map: Leaflet + OpenStreetMap tiles, incidents grouped at their camera's real coordinates =====
  let leafletMap = null;
  let nearestLine = null;
  let mapGroups = new Map();
  const areaCoords = (name) => MOCKS.locations.find((l) => l.name === name);
  const SEVERITY_RANK = { High: 3, Moderate: 2, Low: 1 };

  // Responders on the map: live = the active ones from Supabase; fixtures = the sample care facilities.
  function mapResponders() {
    const list = isLive() ? state.responders.filter((r) => r.active) : state.facilities.map((f) => ({ ...f, type: f.type.toLowerCase() }));
    return list.filter((r) => r.lat != null && r.lng != null);
  }

  // One group per camera (or per area when an incident has no camera position): every incident at that camera.
  function cameraGroups() {
    const groups = new Map();
    for (const camera of state.cameras) {
      const area = areaCoords(camera.location);
      const lat = camera.lat ?? area?.lat, lng = camera.lng ?? area?.lng;
      if (lat != null && lng != null) groups.set(camera.id, { key: camera.id, camera, lat, lng, incidents: [] });
    }
    for (const incident of state.incidents.filter((i) => state.mapSeverities.has(i.severity))) {
      let group = groups.get(incident.cameraId);
      if (!group) {
        const area = areaCoords(incident.location);
        if (!area) continue;
        group = groups.get(`area:${area.name}`) || { key: `area:${area.name}`, camera: null, lat: area.lat, lng: area.lng, incidents: [] };
        groups.set(group.key, group);
      }
      group.incidents.push(incident);
    }
    for (const group of groups.values()) {
      group.incidents.sort((a, b) => `${b.date} ${b.time}`.localeCompare(`${a.date} ${a.time}`));
      group.worst = group.incidents.reduce((w, i) => (SEVERITY_RANK[i.severity] > SEVERITY_RANK[w] ? i.severity : w), group.incidents[0]?.severity || null);
    }
    return [...groups.values()];
  }

  function groupPopup(group) {
    const title = group.camera ? `${group.camera.id} · ${group.camera.name}` : group.key.slice(5);
    const place = group.camera ? group.camera.location : "No camera position";
    const shown = group.incidents.slice(0, 25);
    const rows = shown.map((i) => `<li><button data-action="open-incident" data-id="${escapeHtml(i.id)}"><span class="map-popup-row-top"><strong>${escapeHtml(i.id)}</strong>${severityPill(i.severity)}</span><small>${escapeHtml(i.type)} · ${escapeHtml(i.date)} ${escapeHtml(i.time)} · ${escapeHtml(i.dispatchStatus)}</small></button></li>`).join("");
    const more = group.incidents.length > shown.length ? `<small class="map-popup-more">+ ${group.incidents.length - shown.length} more in Incident logs</small>` : "";
    return `<div class="map-popup"><strong>${escapeHtml(title)}</strong><small>${escapeHtml(place)} · ${group.incidents.length} incident${group.incidents.length === 1 ? "" : "s"}</small>${rows ? `<ul>${rows}</ul>${more}` : ""}${group.camera ? `<button class="text-button" data-action="map-camera" data-camera="${escapeHtml(group.camera.id)}">${icon("camera", 14)} Open camera</button>` : ""}${nearestNote(group)}</div>`;
  }

  function nearestNote(group) {
    const list = group.camera ? state.nearestCache[group.camera.id] : null;
    const r = list && (list.find((x) => x.hotline) || list[0]);
    return r ? `<p class="map-popup-nearest">Nearest responder: ${escapeHtml(r.name)}, ${escapeHtml(distanceLabel(r))}${r.hotline ? ` · ${escapeHtml(r.hotline)}` : ""}</p>` : "";
  }

  const RESPONDER_GLYPH = { hospital: "plus", clinic: "plus", police: "shield", fire: "alert", rescue: "plus", other: "pin" };

  function drawNearestLine(cameraId) {
    if (!leafletMap) return;
    if (nearestLine) { nearestLine.remove(); nearestLine = null; }
    const camera = getCamera(cameraId);
    const nearest = (state.nearestCache[cameraId] || []).find((r) => r.hotline) || (state.nearestCache[cameraId] || [])[0];
    if (!camera || camera.lat == null || camera.lng == null || !nearest || nearest.lat == null || nearest.lng == null) return;
    nearestLine = window.L.polyline([[camera.lat, camera.lng], [nearest.lat, nearest.lng]], { className: "nearest-line", weight: 3, dashArray: "6 8" })
      .addTo(leafletMap).bindTooltip(`Nearest: ${escapeHtml(nearest.name)} · ${escapeHtml(distanceLabel(nearest))}`, { permanent: true, direction: "center", className: "nearest-tooltip" });
    const line = nearestLine;
    fetch(`${routerUrl()}/route/v1/driving/${camera.lng},${camera.lat};${nearest.lng},${nearest.lat}?overview=full&geometries=geojson`)
      .then((res) => res.json())
      .then((j) => {
        const coords = j.routes?.[0]?.geometry?.coordinates;
        if (coords && nearestLine === line) line.setLatLngs(coords.map(([lng, lat]) => [lat, lng])).setStyle({ dashArray: null });
      })
      .catch(() => {});   // keep the straight dashed line
    // the open popup gains the nearest-responder line (setPopupContent also re-fits it inside the map)
    leafletMap.eachLayer((layer) => { if (layer.isPopupOpen?.() && mapGroups.has(layer.options.groupKey)) layer.setPopupContent(groupPopup(mapGroups.get(layer.options.groupKey))); });
  }

  const MAP_BASES = [["osm", "OpenStreetMap"], ["roadmap", "Google map"], ["satellite", "Google satellite"], ["hybrid", "Google hybrid"]];
  function mapBasePicker() {
    const hasKey = Boolean(state.alertSettings?.google_maps_key);
    const hint = hasKey ? "" : ` title="Add a Google Maps API key in Settings › Integrations to use Google styles"`;
    return `<label class="toolbar-select map-base-select"${hint}>${icon("pin", 15)}<select id="map-base" aria-label="Map style">${MAP_BASES.map(([value, label]) =>
      `<option value="${value}" ${state.mapBase === value ? "selected" : ""} ${value !== "osm" && !hasKey ? "disabled" : ""}>${label}${value !== "osm" && !hasKey ? " (needs a key)" : ""}</option>`).join("")}</select>${icon("chevron", 13)}</label>`;
  }

  // Google Maps JavaScript API + the GoogleMutant Leaflet layer, loaded once and only when a Google style is chosen.
  // Google calls gm_authFailure when the key is wrong, not enabled for "Maps JavaScript API", or not allowed on this site.
  let googleMapsLoading = null;
  function loadGoogleMaps(key) {
    googleMapsLoading ??= new Promise((resolve, reject) => {
      window.gm_authFailure = () => {
        state.mapBase = "osm"; safeStore.set("mapBase", "osm");
        if (state.page === "maps") renderPage();   // the style menu and the map, back on OpenStreetMap
        // after the map's own location notice, so this one stays on screen
        setTimeout(() => showToast("Google Maps refused the key", "Check it in Settings › Integrations: Maps JavaScript API enabled, billing on, and this site allowed. Showing OpenStreetMap."), 900);
      };
      window.__accisenseGoogleReady = () => {
        const mutant = Object.assign(document.createElement("script"), {
          src: "https://unpkg.com/leaflet.gridlayer.googlemutant@0.16.0/dist/Leaflet.GoogleMutant.js",
          integrity: "sha384-NVeApJLhFaaKalRqZ2xBNeRECGMKMkF5VMTDJtXWk2g0Tq+5Jo1N7CZjhL3gQSFW", crossOrigin: "anonymous"
        });
        mutant.onload = resolve;
        mutant.onerror = () => reject(new Error("The Google layer for the map could not load."));
        document.head.append(mutant);
      };
      const api = Object.assign(document.createElement("script"), {
        src: `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&loading=async&callback=__accisenseGoogleReady`, async: true
      });
      api.onerror = () => reject(new Error("Google Maps did not answer."));
      document.head.append(api);
    }).catch((error) => { googleMapsLoading = null; throw error; });
    return googleMapsLoading;
  }

  // Camera form: where the camera is. Click the map, drag the pin, type the numbers, use this device's location, or
  // paste a relay address that carries one ("?loc=lat,lng", added by the AcciSense relay apps).
  let placePicker = null;
  function setPlace(lat, lng, note, zoom) {
    const form = $("#camera-edit-form");
    if (!form) return;
    form.elements.lat.value = lat.toFixed(6);
    form.elements.lng.value = lng.toFixed(6);
    if (note) $("#cam-place-note").textContent = note;
    if (!placePicker) return;
    placePicker.marker.setLatLng([lat, lng]).addTo(placePicker.map);
    placePicker.map.setView([lat, lng], zoom || Math.max(placePicker.map.getZoom(), 16));
  }
  function initPlacePicker() {
    const L = window.L, host = $("#cam-place-map"), form = $("#camera-edit-form");
    if (placePicker) { placePicker.map.remove(); placePicker = null; }
    if (!L || !host || !form) return;
    const world = L.latLngBounds([-85, -180], [85, 180]);
    const map = L.map(host, { maxBounds: world, maxBoundsViscosity: 1, minZoom: 2, scrollWheelZoom: true, attributionControl: true });
    map.attributionControl.setPrefix(false);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, noWrap: true, bounds: world, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors' }).addTo(map);
    const marker = L.marker([0, 0], { draggable: true, icon: L.divIcon({ className: "", html: `<span class="camera-pin sev-none">${icon("camera", 15)}</span>`, iconSize: [38, 38], iconAnchor: [19, 19] }) });
    marker.on("dragend", () => { const p = marker.getLatLng(); setPlace(p.lat, p.lng, "Placed by dragging the pin."); });
    map.on("click", (e) => setPlace(e.latlng.lat, e.latlng.lng, "Placed by clicking the map."));
    placePicker = { map, marker };
    const lat = parseFloat(form.elements.lat.value), lng = parseFloat(form.elements.lng.value);
    if (Number.isFinite(lat) && Number.isFinite(lng)) { marker.setLatLng([lat, lng]).addTo(map); map.setView([lat, lng], 16); }
    else map.setView([13.7565, 121.0583], 13);
    setTimeout(() => map.invalidateSize(), 250);   // the modal animates in
  }
  const relayLoc = (url) => { const m = /[?&]loc=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/.exec(url || ""); return m && Math.abs(m[1]) <= 90 && Math.abs(m[2]) <= 180 ? [Number(m[1]), Number(m[2])] : null; };

  function initMap() {
    if (leafletMap) { leafletMap.remove(); leafletMap = null; nearestLine = null; }
    const host = $("#leaflet-map");
    if (!host) return;
    const L = window.L;
    if (!L) { host.innerHTML = `<div class="empty-state"><strong>The map could not load</strong><small>Leaflet and the map tiles come from the internet: check the connection.</small></div>`; return; }
    // one copy of the world: no repeated maps side by side, no panning past its edges, no zooming out beyond it
    const world = L.latLngBounds([-85, -180], [85, 180]);
    const map = L.map(host, { zoomControl: true, scrollWheelZoom: true, maxBounds: world, maxBoundsViscosity: 1 });
    map.setMinZoom(Math.ceil(map.getBoundsZoom(world, true)));
    map.attributionControl.setPrefix(false);   // drop "Leaflet"; the map data credit stays (required), shrunk to a © chip in CSS
    const osm = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19, noWrap: true, bounds: world, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors'
    }).addTo(map);
    const googleKey = state.alertSettings?.google_maps_key;
    if (state.mapBase !== "osm" && googleKey) {
      loadGoogleMaps(googleKey).then(() => {
        if (leafletMap !== map || !L.gridLayer.googleMutant) return;   // the map was rebuilt meanwhile
        osm.remove();
        L.gridLayer.googleMutant({ type: state.mapBase, maxZoom: 21 }).addTo(map);
      }).catch((error) => showToast("Google Maps could not load", `${error.message} Showing OpenStreetMap instead.`));
    }

    if (state.mapShowResponders) {
      for (const r of mapResponders()) {
        const glyph = RESPONDER_GLYPH[r.type] || "pin";
        L.marker([r.lat, r.lng], { icon: L.divIcon({ className: "", html: `<span class="responder-pin type-${escapeHtml(r.type)}">${icon(glyph, 12)}</span>`, iconSize: [24, 24], iconAnchor: [12, 12] }), keyboard: false, zIndexOffset: -100 })
          .addTo(map)
          .bindPopup(`<div class="map-popup"><strong>${escapeHtml(r.name)}</strong><small>${escapeHtml(r.type)}${r.address ? ` · ${escapeHtml(r.address)}` : ""}</small>${r.hotline ? `<a href="tel:${escapeHtml(r.hotline)}">${icon("external", 13)} ${escapeHtml(r.hotline)}</a>` : `<small>No hotline yet: add it in Settings → Emergency alerts.</small>`}</div>`);
      }
    }

    const groups = cameraGroups();
    mapGroups = new Map(groups.map((g) => [g.key, g]));
    const markers = {};
    for (const group of groups) {
      const sev = group.worst ? group.worst.toLowerCase() : "none";
      const count = group.incidents.length;
      const layer = state.mapType === "Incident density"
        ? L.circleMarker([group.lat, group.lng], { radius: count ? 10 + Math.sqrt(count) * 6 : 6, className: `density-dot sev-${sev}`, weight: 2, groupKey: group.key })
        : L.marker([group.lat, group.lng], {
            icon: L.divIcon({ className: "", html: `<span class="camera-pin sev-${sev}">${icon("camera", 15)}${count ? `<b>${count}</b>` : ""}</span>`, iconSize: [38, 38], iconAnchor: [19, 19] }),
            title: group.camera ? `${group.camera.id} · ${count} incidents` : `${count} incidents`, riseOnHover: true, groupKey: group.key
          });
      layer.addTo(map).bindPopup(groupPopup(group), { maxWidth: 380, minWidth: 320, autoPanPadding: [24, 24] });
      layer.on("popupopen", () => {
        state.mapCameraId = group.key;
        if (group.camera) { loadNearest(group.camera.id).then(() => drawNearestLine(group.camera.id)); drawNearestLine(group.camera.id); }
      });
      layer.on("popupclose", () => { if (state.mapCameraId === group.key) state.mapCameraId = null; if (nearestLine) { nearestLine.remove(); nearestLine = null; } });
      markers[group.key] = layer;
    }

    const points = groups.map((g) => [g.lat, g.lng]);
    if (state.mapView) map.setView(state.mapView.center, state.mapView.zoom);
    else if (points.length) map.fitBounds(points, { padding: [60, 60], maxZoom: 15 });
    else map.setView([13.7565, 121.0583], 13);
    map.on("moveend", () => { state.mapView = { center: map.getCenter(), zoom: map.getZoom() }; });
    leafletMap = map;
    meLayer = null;
    drawMyLocation();
    watchMyLocation();
    if (state.mapCameraId && markers[state.mapCameraId]) markers[state.mapCameraId].openPopup();
  }

  // ===== Your position on the incident map: the browser's own location, shown only on this screen. It is not
  // stored or sent anywhere. The browser asks once per site; the watch stops when you leave Maps. =====
  let locationWatch = null;
  let meLayer = null;   // { marker, ring } on the current map
  const PERSON_SVG = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><circle cx="12" cy="7.2" r="4.2" fill="currentColor"/><path d="M3.8 21.5c0-4.7 3.7-8.2 8.2-8.2s8.2 3.5 8.2 8.2z" fill="currentColor"/></svg>';
  function watchMyLocation() {
    if (locationWatch !== null || !navigator.geolocation) return;
    locationWatch = navigator.geolocation.watchPosition((position) => {
      state.myLocation = { lat: position.coords.latitude, lng: position.coords.longitude, accuracy: position.coords.accuracy };
      drawMyLocation();
      if (state.flyToMe) { state.flyToMe = false; flyToMe(); }
    }, (error) => {
      const denied = error.code === error.PERMISSION_DENIED;
      if (denied) { stopWatchingLocation(); state.myLocation = null; meLayer?.marker.remove(); meLayer?.ring.remove(); meLayer = null; }   // a timeout keeps the watch going; a refusal ends it and hides the dot
      if (state.flyToMe || denied) {
        state.flyToMe = false;
        showToast("Location not shown", denied ? "Location access is blocked for this site. Allow it in the browser's site settings, then press My location." : "Your location could not be found right now.");
      }
    }, { enableHighAccuracy: true, maximumAge: 15000, timeout: 20000 });
  }
  function stopWatchingLocation() {
    if (locationWatch !== null) navigator.geolocation.clearWatch(locationWatch);
    locationWatch = null;
  }
  function drawMyLocation() {
    const me = state.myLocation;
    if (!leafletMap || !me) return;
    const at = [me.lat, me.lng];
    const note = `<div class="map-popup"><strong>You are here</strong><small>Accurate to about ${Math.round(me.accuracy)} m · only shown on this screen</small></div>`;
    if (meLayer) {
      meLayer.marker.setLatLng(at).setPopupContent(note);
      meLayer.ring.setLatLng(at).setRadius(me.accuracy);
      return;
    }
    const L = window.L;
    meLayer = {
      ring: L.circle(at, { radius: me.accuracy, color: "#2f7cf6", weight: 1, opacity: .5, fillColor: "#2f7cf6", fillOpacity: .1, interactive: false }).addTo(leafletMap),
      marker: L.marker(at, { icon: L.divIcon({ className: "", html: `<span class="me-pin">${PERSON_SVG}</span>`, iconSize: [32, 32], iconAnchor: [16, 16] }), zIndexOffset: 1000, title: "Your location" })
        .addTo(leafletMap).bindPopup(note)
    };
  }
  function flyToMe() {
    if (!leafletMap || !state.myLocation) return;
    leafletMap.flyTo([state.myLocation.lat, state.myLocation.lng], Math.max(leafletMap.getZoom(), 16), { duration: reducedMotion() ? 0 : .8 });
    meLayer?.marker.openPopup();
  }

  function mapsPage() {
    const visibleIncidents = state.incidents.filter((incident) => state.mapSeverities.has(incident.severity));
    const responders = mapResponders();
    return `${pageHeading("Incident map", `<button class="button button-secondary" data-action="map-center">${icon("location", 15)} Show all cameras</button>`)}
      <div class="map-toolbar"><div class="map-status-line"><span>${escapeHtml(datasetLabel())}</span><i></i><span>${visibleIncidents.length} incidents</span><i></i><span>${state.cameras.length} cameras</span><i></i><span>${responders.length} responders</span></div><div class="map-toolbar-actions tool-group"><div class="segmented pill-tabs compact" data-seg="map-type" role="radiogroup" aria-label="Map layer"><span class="seg-indicator" aria-hidden="true"></span><span class="seg-hover" aria-hidden="true"></span><button role="radio" aria-checked="${state.mapType === "Traffic"}" class="${state.mapType === "Traffic" ? "selected" : ""}" data-action="map-type" data-map-type="Traffic">${icon("camera", 15)} Cameras</button><button role="radio" aria-checked="${state.mapType === "Incident density"}" class="${state.mapType === "Incident density" ? "selected" : ""}" data-action="map-type" data-map-type="Incident density">${icon("layers", 15)} Incident density</button></div><span class="tool-sep" aria-hidden="true"></span>${mapBasePicker()}<span class="tool-sep" aria-hidden="true"></span><button class="tool-chip ${state.mapShowResponders ? "on" : ""}" data-action="map-responders" aria-pressed="${state.mapShowResponders}">${icon("plus", 15)} Responders</button><button class="tool-chip ${state.myLocation ? "on" : ""}" data-action="map-locate" title="Show where you are">${PERSON_SVG.replace('width="15" height="15"', 'width="15" height="15"')} My location</button><div class="map-filter-wrap"><button class="tool-chip ${state.mapSeverities.size < 3 ? "on" : ""}" data-action="map-filter" aria-expanded="${state.modal === "map-filters"}" aria-haspopup="true" title="Filter incidents by severity">${icon("filter", 15)} Severity${state.mapSeverities.size < 3 ? `<span class="chip-count">${state.mapSeverities.size}</span>` : ""}</button>
      ${state.modal === "map-filters" ? `<div class="map-filter-popover" role="group" aria-label="Show incidents by severity"><div class="map-filter-head"><strong>Show severities</strong><button type="button" class="text-button" data-action="map-severity-all">Show all</button></div>${["High", "Moderate", "Low"].map((severity) => { const n = state.incidents.filter((i) => i.severity === severity).length; return `<label class="map-filter-option sev-${severity.toLowerCase()}"><input type="checkbox" data-action="map-severity" data-severity="${severity}" ${state.mapSeverities.has(severity) ? "checked" : ""}/><span class="map-filter-check" aria-hidden="true">${icon("check", 12)}</span><i class="severity-dot ${severity.toLowerCase()}"></i><span>${severity}</span><em>${n}</em></label>`; }).join("")}</div>` : ""}</div></div></div>
      <section class="panel map-panel"><div id="leaflet-map" class="leaflet-host" aria-label="Incident map"></div><div class="map-footer"><div class="map-legend"><span><i class="severity-dot high"></i> High</span><span><i class="severity-dot moderate"></i> Moderate</span><span><i class="severity-dot low"></i> Low</span><span><i class="camera-legend-dot"></i> Camera, no incidents</span><span><i class="facility-legend-dot"></i> Responder</span></div><span class="map-updated">Each camera marker shows how many incidents it recorded</span></div></section>
      ${(() => { const areas = SAMPLE ? state.locations : [...new Set(state.cameras.map((c) => c.location).filter(Boolean))].map((name) => ({ name, description: state.locations.find((l) => l.name === name)?.description || `${state.cameras.filter((c) => c.location === name).length} camera(s)` }));
        return areas.length ? `<section class="panel map-locations-panel"><div class="panel-header"><div><h2>Monitoring areas</h2><p>${SAMPLE ? "Barangays covered by this workspace" : "Barangays the cameras cover"}</p></div><span class="fixture-label">${areas.length} ${areas.length === 1 ? "area" : "areas"}</span></div><div class="map-location-grid">${areas.map((location) => `<article class="map-location-card"><strong>${escapeHtml(location.name)}</strong><small>${escapeHtml(location.description)}</small></article>`).join("")}</div></section>` : ""; })()}`;
  }

  // ===== Incident logs: a "Needs action" queue first, repeat alerts merged, one-glance rows =====
  const NEEDS_ACTION = ["Awaiting review", "Call failed"];
  const needsAction = (incident) => NEEDS_ACTION.includes(incident.dispatchStatus);
  const SEV_RANK = { High: 3, Moderate: 2, Low: 1 };
  const GROUP_WINDOW_MS = 2 * 60 * 1000;   // alerts from one camera this close together are one crash

  // "2026-11-27" + "09:52 AM" -> epoch ms (the time is local, as the detector wrote it)
  function incidentTime(incident) {
    const m = /(\d{1,2}):(\d{2})\s*(AM|PM)?/i.exec(incident.time || "");
    let hour = m ? Number(m[1]) : 0;
    if (m?.[3]) hour = (hour % 12) + (m[3].toUpperCase() === "PM" ? 12 : 0);
    const [y, mo, d] = String(incident.date || "1970-01-01").split("-").map(Number);
    return new Date(y, (mo || 1) - 1, d || 1, hour, m ? Number(m[2]) : 0).getTime();
  }

  function relativeTime(incident) {
    const ms = incidentTime(incident), diff = Date.now() - ms, min = Math.round(diff / 60000);
    if (min < 1) return "just now";
    if (min < 60) return `${min} min ago`;
    if (min < 12 * 60) return `${Math.round(min / 60)} h ago`;
    const day = new Date(ms), today = new Date();
    const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
    if (day.toDateString() === yesterday.toDateString()) return `yesterday ${incident.time}`;
    if (day.toDateString() === today.toDateString()) return incident.time;
    return `${day.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${incident.time}`;
  }

  // Every filter except the view tab: tabs show their counts under the same search, chips and filters.
  // Severity filter: the detector's four levels (the SMS and the automatic call use them; Severe and Critical are
  // called automatically). The dashboard's own High / Moderate / Low merges Severe and Critical, so it is not used here.
  const SEVERITY_LEVELS = [["CRITICAL", "Critical"], ["SEVERE", "Severe"], ["MODERATE", "Moderate"], ["MINOR", "Minor"]];
  const LEVEL_FROM_UI = { High: "SEVERE", Moderate: "MODERATE", Low: "MINOR" };   // records without a detector level (fixtures)
  function severityLevel(incident) {
    const level = String(incident.detection?.detectorSeverity || "").toUpperCase();
    return SEVERITY_LEVELS.some(([key]) => key === level) ? level : LEVEL_FROM_UI[incident.severity] || "MINOR";
  }
  // incidents per level under every other filter and the current tab, counted like the tabs (grouped)
  function severityCounts() {
    const pool = baseFilteredIncidents(true).filter((incident) => inView(incident));
    return Object.fromEntries(SEVERITY_LEVELS.map(([key]) => [key, groupIncidents(pool.filter((incident) => severityLevel(incident) === key)).length]));
  }
  function severityChips() {
    const counts = severityCounts();
    const chips = SEVERITY_LEVELS.map(([key, label]) => {
      const on = state.logSeverities.includes(key);
      return `<button class="tool-chip sev-chip sev-${key.toLowerCase()} ${on ? "on" : ""}" data-action="log-severity" data-level="${key}" aria-pressed="${on}"><i aria-hidden="true"></i>${label}<span class="chip-count" data-count-sev="${key}">${counts[key]}</span></button>`;
    }).join("");
    const clear = state.logSeverities.length ? `<button class="button button-quiet sev-clear" data-action="log-severity-clear">${icon("refresh", 13)} All levels</button>` : "";
    return `<div class="logs-severity" role="group" aria-label="Filter by severity"><span class="logs-severity-label">Severity</span>${chips}${clear}</div>`;
  }

  function baseFilteredIncidents(ignoreSeverity = false) {
    const today = localDateKey(new Date());
    const oldestDate = (daysBack) => {
      const date = new Date();
      date.setDate(date.getDate() - daysBack);
      return localDateKey(date);
    };
    return state.incidents.filter((incident) => {
      const query = state.logSearch.toLowerCase().trim();
      const matchesQuery = !query || `${incident.id} ${incident.location} ${incident.locationDescription || ""} ${incident.cameraId} ${incident.type} ${incident.detection?.medical || ""} ${incident.detection?.kind || ""} ${incident.detection?.source || ""}`.toLowerCase().includes(query);
      const matchesSeverity = ignoreSeverity || !state.logSeverities.length || state.logSeverities.includes(severityLevel(incident));
      const matchesStatus = state.logStatus === "All statuses" || incident.dispatchStatus === state.logStatus;
      const matchesDate = !state.logDate || incident.date === state.logDate;
      const matchesRange = state.logRange === "All dates" ? true : state.logRange === "Last 24 hours" ? incident.date === today : state.logRange === "Last 7 days" ? incident.date >= oldestDate(6) : incident.date >= oldestDate(29);
      const matchesChips = !state.logChipToday || incident.date === today;
      return matchesQuery && matchesSeverity && matchesStatus && matchesDate && matchesRange && matchesChips;
    });
  }

  // The incident log's tabs. An operator's "false alarm" answer takes an incident out of the queue into False Alerts,
  // whatever its dispatch status; the rest split by status: still to handle (Needs Action) or done (Handled).
  // Verified = an operator answered "real accident": it can also be in Needs Action or Handled.
  const LOG_TABS = [["action", "Needs Action", "alert"], ["handled", "Handled", "check"], ["verified", "Verified", "shield"], ["false", "False Alerts", "close"], ["all", "All", "list"]];
  const isFalseAlert = (incident) => incident.verdict === "false_alarm";
  function inView(incident, view = state.logView) {
    if (view === "all") return true;
    if (view === "false") return isFalseAlert(incident);
    if (view === "verified") return incident.verdict === "real";
    if (isFalseAlert(incident)) return false;
    return view === "action" ? needsAction(incident) : !needsAction(incident);
  }

  // When the alert was raised: the detector's time from the snapshot name (to the second), else the upload time, else
  // its date and minute. Not the upload time first: alerts that went up late (a backlog) would show as new.
  const sentAt = (incident) => incident.detectedAt || Date.parse(incident.createdAt || "") || incidentTime(incident);

  // The records the page, the CSV export and the report use: the current tab, newest alert first.
  function filteredIncidents() {
    return baseFilteredIncidents().filter((i) => inView(i)).sort((a, b) => sentAt(b) - sentAt(a) || String(b.id).localeCompare(String(a.id)));
  }

  // Alerts from the same camera within GROUP_WINDOW_MS of each other become one group (one crash, several alerts).
  function groupIncidents(list) {
    const byCamera = new Map();
    for (const incident of [...list].sort((a, b) => incidentTime(a) - incidentTime(b))) {
      // one camera, one video source: a camera has a single stream, test uploads under one camera do not merge
      const key = `${incident.cameraId || incident.location}|${incident.detection?.source || ""}`;
      const groups = byCamera.get(key) || [];
      const last = groups[groups.length - 1];
      if (last && incidentTime(incident) - incidentTime(last.items[0]) <= GROUP_WINDOW_MS) last.items.push(incident);   // within 2 min of the group's first alert
      else groups.push({ items: [incident] });
      byCamera.set(key, groups);
    }
    const leadOf = new Map();
    for (const groups of byCamera.values()) {
      for (const g of groups) {
        // the lead row: worst severity, then most recent
        const lead = [...g.items].sort((a, b) => (SEV_RANK[b.severity] || 0) - (SEV_RANK[a.severity] || 0) || incidentTime(b) - incidentTime(a))[0];
        leadOf.set(lead.id, { lead, items: g.items, key: lead.id });
      }
    }
    // one entry per group, newest first by the group's latest alert (the lead may be an earlier, worse one)
    const latest = (group) => Math.max(...group.items.map(sentAt));
    return [...leadOf.values()].sort((a, b) => latest(b) - latest(a));
  }

  const PENDING_LABEL = { checked: "Saving…", bridge: "Calling…", voice: "Calling…", auto: "Sending alert…", close: "Saving…", remove: "Removing…" };
  const pendingPill = (action) => `<span class="row-pending" role="status">${icon("refresh", 13, "spin-icon")}<span>${PENDING_LABEL[action] || "Working…"}</span><i class="row-progress" aria-hidden="true"></i></span>`;
  // Calling happens in the incident panel, where the photo, responder and history are in view. Marking done is also
  // here on the row: it closes every alert of the row's group that still needs action, with the outcome chosen.
  function rowActions(incident, group = null) {
    if (state.pendingActions.has(incident.id)) return pendingPill(state.pendingActions.get(incident.id));
    const open = (group ? group.items : [incident]).filter((i) => needsAction(i) && !state.pendingActions.has(i.id));
    const done = open.length && can("operator")
      ? `<button class="button button-checked done-button" data-action="log-done" data-ids="${escapeHtml(open.map((i) => i.id).join(","))}" title="Choose how it ended">${icon("check", 14)} Mark done${open.length > 1 ? ` (${open.length})` : ""}</button>`
      : "";
    return `<span class="row-buttons">${done}<button class="button button-table details-button" data-action="open-incident" data-id="${escapeHtml(incident.id)}">More details ${icon("chevronRight", 13)}</button></span>`;
  }

  // ===== Mark done: the operator picks how it ended. close_incidents (database) sets status and verdict for all of
  // them in one call and logs who did it. Sample data has no backend: the change is shown locally only and says so. =====
  const OUTCOMES = [
    ["successful", "Successful", "check", "Responders handled it.", "Handled"],
    ["real", "Real Accident", "shield", "Confirmed as a real accident. Also teaches the detector.", "Handled and Verified"],
    ["false_alarm", "False Alert", "close", "Not an accident. Also teaches the detector.", "False Alerts"],
    ["failed", "Failed", "alert", "The response could not be completed.", "Handled, marked failed"],
  ];
  function markIncidentsDone(ids) {
    ids = [...new Set(ids)].filter((id) => id && getIncident(id) && !state.pendingActions.has(id));
    if (!ids.length || !can("operator")) return;
    state.closeIds = ids;
    state.modal = "close-incidents";
    renderApp();
  }
  function closeIncidentsModal() {
    const ids = state.closeIds || [];
    const one = ids.length === 1 ? getIncident(ids[0]) : null;
    const what = one ? `${titleCase(one.type)} · ${one.id}${one.cameraId ? ` · ${one.cameraId}` : ""}` : `${ids.length} incidents`;
    const options = OUTCOMES.map(([key, label, glyph, text, where]) => `<button type="button" class="outcome-option outcome-${key}" data-action="close-outcome" data-outcome="${key}"><span class="outcome-icon">${icon(glyph, 18)}</span><span class="outcome-text"><strong>${label}</strong><small>${text}</small></span><span class="outcome-where">${where}</span></button>`).join("");
    return `<div class="modal-backdrop" data-action="close-modal"><section class="modal-card outcome-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-header"><div><span class="modal-kicker">Mark done</span><h2 id="modal-title">How did it end?</h2><p class="outcome-subject">${escapeHtml(what)}</p></div><button class="icon-button" data-action="close-modal" aria-label="Close">${icon("close", 18)}</button></div><div class="outcome-grid" role="group" aria-label="Outcome">${options}</div><div class="modal-actions"><button class="button button-secondary" data-action="close-modal">Cancel</button></div></section></div>`;
  }
  async function applyOutcome(outcome) {
    const meta = OUTCOMES.find(([key]) => key === outcome);
    const ids = (state.closeIds || []).filter((id) => !state.pendingActions.has(id));
    state.modal = null;
    state.closeIds = null;
    if (!meta || !ids.length) { renderApp(); return; }
    ids.forEach((id) => state.logSelected.delete(id));
    const label = ids.length === 1 ? ids[0] : `${ids.length} incidents`;
    if (SAMPLE) {
      for (const incident of ids.map(getIncident).filter(Boolean)) {
        incident.dispatchStatus = outcome === "failed" ? "Response failed" : "Checked";
        if (outcome === "real" || outcome === "false_alarm") incident.verdict = outcome;
      }
      renderApp();
      showToast(`${label}: ${meta[1]}`, `Moved to ${meta[4]}. Sample data: shown here only, not saved.`);
      return;
    }
    ids.forEach((id) => state.pendingActions.set(id, "close"));
    state.alertBusy = true;
    renderApp();
    let toast;
    try {
      const changed = await window.ACCISENSE_DATA.rpc("close_incidents", { p_ids: ids, p_outcome: outcome });
      const missed = ids.length - Number(changed ?? ids.length);
      toast = [`${label}: ${meta[1]}`, `Moved to ${meta[4]}.${missed > 0 ? ` ${missed} had already been removed.` : ""}`];
    } catch (error) {
      toast = ["Not saved", String(error?.message || error)];
    }
    // the lock holds until the reloaded records show the new status, so the row cannot be clicked twice
    lastDataSignature = "";
    await loadLiveData();
    ids.forEach((id) => state.pendingActions.delete(id));
    state.alertBusy = state.pendingActions.size > 0;
    renderApp();
    showToast(...toast);
  }

  // ===== Select rows, then act on all of them: Mark done (operators) or Remove (admins). Remove = archive_incidents:
  // the incidents leave every tab, the map and reports; nothing is erased, and Undo brings them back. =====
  const UNDO_MS = 20000;
  function askRemove(ids) {
    ids = [...new Set(ids)].filter((id) => id && getIncident(id));
    if (!ids.length || !can("admin")) return;
    state.removeIds = ids;
    state.modal = "remove-incidents";
    renderApp();
  }
  function removeIncidentsModal() {
    const n = (state.removeIds || []).length;
    return `<div class="modal-backdrop" data-action="close-modal"><section class="modal-card confirm-modal" role="alertdialog" aria-modal="true" aria-labelledby="modal-title" aria-describedby="modal-text"><span class="confirm-icon">${icon("trash", 20)}</span><h2 id="modal-title">Remove ${n} ${n === 1 ? "incident" : "incidents"} from the logs?</h2><p id="modal-text">${n === 1 ? "It disappears" : "They disappear"} from every tab, the map and reports. Nothing is erased: the record, clips and verdicts stay, and you can undo this right after.</p><div class="modal-actions"><button class="button button-secondary" data-action="close-modal">Cancel</button><button class="button button-danger" data-action="confirm-remove-incidents">${icon("trash", 15)} Remove ${n}</button></div></section></div>`;
  }
  async function removeIncidents(ids, restore = false) {
    if (!ids?.length || !can("admin")) return;
    state.modal = null;
    state.removeIds = null;
    const label = ids.length === 1 ? ids[0] : `${ids.length} incidents`;
    let toast;
    if (SAMPLE) {
      if (restore) state.incidents.push(...(state.removedSample || []).filter((i) => ids.includes(i.id)));
      else { state.removedSample = state.incidents.filter((i) => ids.includes(i.id)); state.incidents = state.incidents.filter((i) => !ids.includes(i.id)); }
      toast = [restore ? `${label} restored` : `${label} removed`, "Sample data: shown here only, not saved."];
    } else {
      ids.forEach((id) => state.pendingActions.set(id, "remove"));
      if (state.page === "logs") renderLogTable();
      try {
        await window.ACCISENSE_DATA.rpc("archive_incidents", { p_ids: ids, p_restore: restore });
        toast = [restore ? `${label} restored` : `${label} removed`, restore ? "Back in the logs." : "Hidden from the logs; the records are kept."];
      } catch (error) {
        toast = [restore ? "Not restored" : "Not removed", String(error?.message || error)];
        restore = true;   // nothing to undo
      }
      lastDataSignature = "";
      await loadLiveData();
      ids.forEach((id) => state.pendingActions.delete(id));
    }
    ids.forEach((id) => state.logSelected.delete(id));
    clearTimeout(state.undoTimer);
    state.undoRemoved = restore ? null : { ids, until: Date.now() + UNDO_MS };
    if (!restore) state.undoTimer = setTimeout(() => { state.undoRemoved = null; if (state.page === "logs") renderLogTable(); }, UNDO_MS);
    renderApp();
    showToast(...toast);
  }
  // the bar above the table: what is selected and what can be done with it, or Undo just after a removal
  function bulkBar(visible) {
    const n = state.logSelected.size;
    if (n) {
      const all = visible.length > n ? `<button type="button" class="text-button" data-action="log-select-all">Select all ${visible.length} in this view</button>` : "";
      return `<div class="bulk-bar" role="region" aria-label="Selected incidents"><span class="bulk-count"><strong>${n}</strong> selected</span>${all}<span class="bulk-actions"><button class="button button-checked" data-action="bulk-done">${icon("check", 14)} Mark done…</button>${can("admin") ? `<button class="button button-danger-soft" data-action="bulk-remove">${icon("trash", 14)} Remove…</button>` : ""}<button class="button button-quiet" data-action="log-select-clear">Clear</button></span></div>`;
    }
    const undo = state.undoRemoved && Date.now() < state.undoRemoved.until ? state.undoRemoved : null;
    if (undo) return `<div class="bulk-bar undo-bar" role="status"><span class="bulk-count">${icon("trash", 14)} ${undo.ids.length === 1 ? `${escapeHtml(undo.ids[0])} removed` : `${undo.ids.length} incidents removed`}</span><span class="bulk-actions"><button class="button button-secondary" data-action="undo-remove">${icon("refresh", 14)} Undo</button></span></div>`;
    return "";
  }
  const selectBox = (ids) => {
    if (!can("operator") || !ids.length) return "";
    const on = ids.every((id) => state.logSelected.has(id));
    return `<label class="row-select ${on ? "on" : ""}" title="${on ? "Unselect" : "Select"}"><input type="checkbox" data-action="log-select" data-ids="${escapeHtml(ids.join(","))}" ${on ? "checked" : ""} aria-label="Select ${escapeHtml(ids[0])}${ids.length > 1 ? ` and ${ids.length - 1} more alerts` : ""}"/><span aria-hidden="true">${icon("check", 12)}</span></label>`;
  };

  function logRow(incident, group = null, child = false) {
    const count = group ? group.items.length : 1;
    const expanded = group && state.logExpanded.has(group.key);
    const camera = getCamera(incident.cameraId);
    const thumb = incident.snapshotUrl
      ? `<img src="${escapeHtml(incident.snapshotUrl)}" alt="" decoding="async" onload="this.classList.add('ready')" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'thumb-empty'}))"/>`
      : `<span class="thumb-empty"></span>`;
    const meta = `<span class="log-meta"><span class="meta-chip chip-location" title="Location">${icon("location", 14)}${escapeHtml(incident.location || "Unknown area")}</span><span class="meta-chip chip-camera" title="${escapeHtml(camera?.name || "Camera")}">${icon("camera", 14)}${escapeHtml(incident.cameraId || "—")}</span></span>`;
    const badge = count > 1 ? `<button class="group-badge ${expanded ? "open" : ""}" data-action="toggle-log-group" data-group="${escapeHtml(group.key)}" aria-expanded="${expanded}" title="Alerts from this camera within 2 minutes">${icon("layers", 13)}<span>${expanded ? "Hide" : "Show"} ${count} alerts</span>${icon("chevron", 12)}</button>` : "";
    const status = needsAction(incident) || incident.dispatchStatus === "Response failed" ? statusPill(incident.dispatchStatus) : `<span class="status-quiet">${escapeHtml(incident.dispatchStatus)}</span>`;
    const ids = (group ? group.items : [incident]).map((i) => i.id);
    const selected = ids.every((id) => state.logSelected.has(id));
    return `<tr class="log-row sev-${incident.severity.toLowerCase()} ${child ? "group-child" : ""} ${state.pendingActions.has(incident.id) ? "is-pending" : ""} ${selected ? "is-selected" : ""}">
      <td class="log-media">${selectBox(ids)}<button class="log-thumb sev-${incident.severity.toLowerCase()}" data-action="open-incident" data-id="${escapeHtml(incident.id)}" aria-label="Photo of ${escapeHtml(incident.id)}">${thumb}</button></td>
      <td class="log-what"><button class="log-open" data-action="open-incident" data-id="${escapeHtml(incident.id)}"><span class="log-text"><strong>${incident.isTest ? `<em class="test-tag">Test</em>` : ""}${escapeHtml(titleCase(incident.type))}</strong>${meta}</span></button>${badge}</td>
      <td class="log-when" title="${escapeHtml(`${incident.date} ${incident.time} · ${incident.id}`)}">${escapeHtml(relativeTime(incident))}</td>
      <td class="log-status">${status}</td>
      <td class="log-actions">${rowActions(incident, group)}</td></tr>`;
  }

  // The alerts merged into one incident: a strip of small cards (time, severity, status) under its row, oldest first.
  function groupStrip(group) {
    const items = [...group.items].sort((a, b) => incidentTime(a) - incidentTime(b));
    const camera = group.lead.cameraId || group.lead.location;
    const cards = items.map((i, n) => `<button class="merged-alert sev-${i.severity.toLowerCase()} ${i.id === group.lead.id ? "is-lead" : ""}" data-action="open-incident" data-id="${escapeHtml(i.id)}" aria-label="Open alert ${n + 1}, ${escapeHtml(i.time)}">
        <span class="merged-alert-thumb">${i.snapshotUrl ? `<img src="${escapeHtml(i.snapshotUrl)}" alt="" loading="lazy" decoding="async"/>` : `<span class="thumb-empty"></span>`}<b>${n + 1}</b></span>
        <span class="merged-alert-body"><span class="merged-alert-top"><strong>${escapeHtml(i.time || relativeTime(i))}</strong>${severityPill(i.severity)}</span><small>${i.id === group.lead.id ? "Shown above · " : ""}${escapeHtml(i.dispatchStatus)}</small></span></button>`).join("");
    return `<tr class="group-strip-row"><td colspan="5"><div class="group-strip">
      <div class="group-strip-head">${icon("layers", 15)}<span><strong>${items.length} alerts from ${escapeHtml(camera)} within 2 minutes</strong><small>Usually the same crash caught several times. Open one to call or mark it checked.</small></span></div>
      <div class="group-strip-list">${cards}</div></div></td></tr>`;
  }

  // Switching pages: placeholder rows while the new page's photos load (at most 1.5 s), then the rows slide in.
  let logPageTurn = 0;
  async function changeLogPage(page) {
    if (page === state.logPage) return;
    const turn = ++logPageTurn;
    state.logPage = page;
    const tbody = $("#logs-body");
    const groups = groupIncidents(filteredIncidents());
    const rows = groups.slice((page - 1) * state.pageSize, page * state.pageSize);
    if (tbody) {
      tbody.classList.remove("rows-in");
      tbody.innerHTML = rows.map(() => `<tr class="log-row skeleton-row" aria-hidden="true"><td class="log-media"><span class="skeleton sk-thumb"></span></td><td><span class="skeleton sk-title"></span><span class="skeleton sk-chips"></span></td><td><span class="skeleton sk-short"></span></td><td><span class="skeleton sk-short"></span></td><td class="log-actions"><span class="skeleton sk-button"></span></td></tr>`).join("");
      tbody.setAttribute("aria-busy", "true");
      $("#page-label") && ($("#page-label").textContent = "Loading…");
    }
    const photos = rows.map((g) => g.lead.snapshotUrl).filter(Boolean).map((src) => new Promise((done) => { const img = new Image(); img.onload = img.onerror = done; img.src = src; }));
    await Promise.all([Promise.race([Promise.all(photos), new Promise((r) => setTimeout(r, 1500))]), pause(reducedMotion() ? 0 : 220)]);
    if (turn !== logPageTurn) return;   // another page was picked meanwhile
    tbody?.removeAttribute("aria-busy");
    renderLogTable();
    if (tbody && !reducedMotion()) { tbody.classList.add("rows-in"); setTimeout(() => tbody.classList.remove("rows-in"), 900); }
  }

  function renderLogTable() {
    const visible = filteredIncidents();
    const inViewIds = new Set(visible.map((i) => i.id));
    for (const id of state.logSelected) if (!inViewIds.has(id)) state.logSelected.delete(id);   // left the tab or filters
    const bulk = $("#log-bulk");
    if (bulk) bulk.innerHTML = bulkBar(visible);
    const base = baseFilteredIncidents();
    $$("[data-count-view]").forEach((el) => { el.textContent = groupIncidents(base.filter((i) => inView(i, el.dataset.countView))).length; });
    const sevCounts = severityCounts();   // typing in search re-counts without redrawing the page
    $$("[data-count-sev]").forEach((el) => { el.textContent = sevCounts[el.dataset.countSev]; });
    const groups = groupIncidents(filteredIncidents());
    const tbody = $("#logs-body");
    const filtering = state.logSearch || state.logSeverities.length || state.logStatus !== "All statuses" || state.logDate || state.logChipToday;
    const empty = state.logView === "action" && !filtering
      ? `<div class="empty-state table-empty"><span class="empty-icon">${icon("check", 20)}</span><strong>Nothing needs action</strong><small>Every incident in this view has been called, checked or marked a false alarm.</small><button class="button button-secondary" data-action="log-view" data-view="all">Show all incidents</button></div>`
      : state.logView === "false" && !filtering
      ? `<div class="empty-state table-empty"><span class="empty-icon">${icon("close", 20)}</span><strong>No false alerts</strong><small>Incidents an operator marks as a false alarm move here.</small></div>`
      : state.logView === "verified" && !filtering
      ? `<div class="empty-state table-empty"><span class="empty-icon">${icon("shield", 20)}</span><strong>No verified accidents</strong><small>Incidents an operator confirms as a real accident appear here.</small></div>`
      : `<div class="empty-state table-empty"><span class="empty-icon">${icon("search", 20)}</span><strong>No incidents match these filters</strong><small>Clear a filter or try a different search.</small><button class="button button-secondary" data-action="clear-log-filters">Clear filters</button></div>`;
    state.logPage = Math.min(Math.max(1, state.logPage), Math.max(1, Math.ceil(groups.length / state.pageSize)));
    const start = (state.logPage - 1) * state.pageSize;
    const page = groups.slice(start, start + state.pageSize);
    if (tbody) tbody.innerHTML = groups.length
      ? page.map((g) => logRow(g.lead, g) + (state.logExpanded.has(g.key) ? groupStrip(g) : "")).join("")
      : `<tr><td colspan="5">${empty}</td></tr>`;
    const pageCount = Math.max(1, Math.ceil(groups.length / state.pageSize));
    const alerts = groups.reduce((n, g) => n + g.items.length, 0);
    const pageLabel = $("#page-label");
    if (pageLabel) pageLabel.textContent = groups.length ? `Showing ${start + 1}–${Math.min(start + state.pageSize, groups.length)} of ${groups.length} incidents${alerts > groups.length ? ` (${alerts} alerts)` : ""}` : "No incidents to display";
    const pagination = $("#pagination");
    const pages = Array.from({ length: pageCount }, (_, i) => i + 1).filter((n) => pageCount <= 7 || n === 1 || n === pageCount || Math.abs(n - state.logPage) <= 1);
    const numbers = pages.map((n, i) => `${i && n - pages[i - 1] > 1 ? `<span class="page-gap" aria-hidden="true">…</span>` : ""}<button class="page-number ${n === state.logPage ? "current" : ""}" data-action="page-logs" data-page-number="${n}" ${n === state.logPage ? 'aria-current="page"' : ""} aria-label="Page ${n}">${n}</button>`).join("");
    if (pagination) pagination.innerHTML = pageCount < 2 ? "" : `<button class="page-arrow" data-action="page-logs" data-page-number="${Math.max(1, state.logPage - 1)}" ${state.logPage === 1 ? "disabled" : ""} aria-label="Previous page">${icon("chevronLeft", 18)}</button>${numbers}<button class="page-arrow" data-action="page-logs" data-page-number="${Math.min(pageCount, state.logPage + 1)}" ${state.logPage >= pageCount ? "disabled" : ""} aria-label="Next page">${icon("chevronRight", 18)}</button>`;
  }

  function logsPage() {
    const base = baseFilteredIncidents();
    const count = (view) => groupIncidents(base.filter((i) => inView(i, view))).length;
    const tabs = LOG_TABS.map(([view, label, glyph]) => `<button role="tab" aria-selected="${state.logView === view}" class="${state.logView === view ? "selected" : ""}" data-action="log-view" data-view="${view}">${icon(glyph, 15)}${label}<span data-count-view="${view}">${count(view)}</span></button>`).join("");
    const advanced = [state.logStatus !== "All statuses", state.logRange !== "Last 30 days", Boolean(state.logDate)].filter(Boolean).length;
    const statusFilter = `<label class="filter-select"><select id="log-status" aria-label="Filter by status"><option ${state.logStatus === "All statuses" ? "selected" : ""}>All statuses</option>${["Awaiting review", "Auto-called", "Responder called", "Checked", "Response failed", "Call failed", "Auto-relayed"].map((st) => `<option ${state.logStatus === st ? "selected" : ""}>${st}</option>`).join("")}</select>${icon("chevron", 13)}</label>`;
    const rangeFilter = `<label class="filter-select date-filter">${icon("calendar", 14)}<select id="log-range" aria-label="Filter by date range"><option ${state.logRange === "All dates" ? "selected" : ""}>All dates</option><option ${state.logRange === "Last 30 days" ? "selected" : ""}>Last 30 days</option><option ${state.logRange === "Last 7 days" ? "selected" : ""}>Last 7 days</option><option ${state.logRange === "Last 24 hours" ? "selected" : ""}>Last 24 hours</option></select>${icon("chevron", 13)}</label>`;
    const exactDateFilter = `<label class="exact-date-filter"><span>On date</span><input id="log-date" type="date" value="${escapeHtml(state.logDate)}" max="${localDateKey(new Date())}" aria-label="Show incidents on a date"/></label>`;
    const searchFilter = `<label class="logs-search">${icon("search", 15)}<input id="log-search" type="search" value="${escapeHtml(state.logSearch)}" placeholder="Search incidents, cameras, places…"/></label>`;
    const chips = `<span class="tool-group"><button class="tool-chip ${state.logChipToday ? "on" : ""}" data-action="log-chip" data-chip="Today" aria-pressed="${state.logChipToday}">${icon("calendar", 15)} Today</button>`;
    const filtersButton = `<button class="tool-chip ${state.logFiltersOpen || advanced ? "on" : ""}" data-action="log-filters" aria-expanded="${state.logFiltersOpen}">${icon("filter", 15)} Filters${advanced ? `<span class="chip-count">${advanced}</span>` : ""}</button></span>`;
    const headingAction = `<button class="button button-secondary" data-action="export-csv">${icon("download", 15)} Export CSV</button><button class="button button-primary" data-action="create-report">${icon("layers", 15)} Create report</button>`;
    return `${pageHeading("Incident logs", headingAction)}
      <div class="logs-toolbar"><div class="log-tabs segmented pill-tabs" data-seg="log-view" role="tablist" aria-label="Incident queue"><span class="seg-indicator" aria-hidden="true"></span><span class="seg-hover" aria-hidden="true"></span>${tabs}</div><div class="logs-toolbar-right">${searchFilter}${chips}${filtersButton}</div></div>
      ${severityChips()}
      ${state.logFiltersOpen ? `<div class="logs-advanced">${statusFilter}${rangeFilter}${exactDateFilter}<button class="button button-quiet" data-action="clear-log-filters">${icon("refresh", 14)} Reset all</button></div>` : ""}
      <div id="log-bulk" aria-live="polite"></div>
      <section class="panel logs-panel"><div class="logs-table-wrap"><table class="logs-table compact-logs"><colgroup><col class="col-photo"/><col class="col-incident"/><col class="col-when"/><col class="col-status"/><col class="col-actions"/></colgroup><thead><tr><th><span class="sr-only">Photo</span></th><th>Incident</th><th>When</th><th>Status</th><th><span class="sr-only">Actions</span></th></tr></thead><tbody id="logs-body"></tbody></table></div><div class="table-footer"><span id="page-label"></span><div class="pagination"><div id="pagination" class="pagination-buttons"></div></div></div></section>
      <div class="logs-summary"><div class="summary-note">${icon("shield", 16)} <span>${isLive() ? "Records come from the sjroad_v2 detector via <strong>Supabase</strong>." : "Records and dispatch information use <strong>local fixtures</strong>."} Alerts from one camera within 2 minutes are grouped as one incident.</span></div><span>${state.incidents.length} total records</span></div>`;
  }

  function applyBodyPrefs() {
    document.body.classList.toggle("compact-mode", Boolean(state.settings.compactMode));
    document.body.classList.toggle("glass-ui", Boolean(state.settings.glassUI));
    document.body.classList.toggle("reduce-motion", Boolean(state.settings.reduceMotion));
    document.body.classList.toggle("depth-ui", state.settings.depthUI !== false);
    document.body.classList.toggle("ui-modern", Boolean(state.settings.modernUI));
    // New interface: San Francisco on Apple devices (system font, not shipped: Apple's licence forbids web use);
    // Inter, the closest free match, everywhere else, loaded only once someone turns the new interface on
    if (state.settings.modernUI && !document.getElementById("modern-font")) {
      document.head.append(Object.assign(document.createElement("link"), { id: "modern-font", rel: "stylesheet",
        href: "https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" }));
    }
  }

  function switchSetting(key, value) {
    state.settings[key] = value;
    if (key === "defaultMap") state.mapType = value;
    if (key === "refreshInterval") scheduleLiveRefresh();
    if (key === "reduceMotion") setSmoothScroll(!reducedMotion());
    safeStore.set("settings", state.settings);
    renderPage();
    showToast("Preference updated", "Your change is saved in this browser.");
  }
  function toggleControl(label, key, description) {
    return `<div class="setting-line"><span><strong>${label}</strong><small>${description}</small></span><button class="switch ${state.settings[key] ? "on" : ""}" role="switch" aria-checked="${state.settings[key]}" data-action="toggle-setting" data-setting="${key}" aria-label="${label}"><span></span></button></div>`;
  }

  function settingsContent() {
    if (state.settingsTab === "Emergency alerts") return emergencySettings();
    if (state.settingsTab === "General") return `<div class="settings-grid"><section class="panel settings-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("settings", 17)}</span><div><h2>General preferences</h2></div></div><div class="setting-line"><span><strong>Dashboard refresh interval</strong><small>${isLive() ? "How often new records load from Supabase." : "Refresh the local fixture view."}</small></span><label class="setting-select"><select data-setting-select="refreshInterval" aria-label="Dashboard refresh interval">${["30 seconds", "1 minute", "5 minutes", "Manual"].map((o) => `<option ${state.settings.refreshInterval === o ? "selected" : ""}>${o}</option>`).join("")}</select>${icon("chevron", 13)}</label></div><div class="setting-line"><span><strong>Default map layer</strong><small>Choose the layer shown when Maps opens.</small></span><label class="setting-select"><select data-setting-select="defaultMap" aria-label="Default map layer"><option ${state.settings.defaultMap === "Traffic" ? "selected" : ""}>Traffic</option><option ${state.settings.defaultMap === "Incident density" ? "selected" : ""}>Incident density</option></select>${icon("chevron", 13)}</label></div>${toggleControl("Incident alerts", "realTimeAlerts", isLive() ? "Pop-up when a new incident arrives while the dashboard is open." : "Show local notifications for fixture incidents.")}<div class="settings-card-footer"><span>Preferences are saved in this browser.</span><button class="button button-secondary" data-action="reset-settings">${icon("refresh", 15)} Reset defaults</button></div></section><section class="panel system-information-card"><div class="settings-card-heading"><span class="settings-card-icon info-icon">${icon("shield", 17)}</span><div><h2>Data source</h2></div></div>${dataSourceStatus()}<dl class="system-info-list"><div><dt>Incident records</dt><dd>${state.incidents.length} incidents</dd></div><div><dt>Camera records</dt><dd>${state.cameras.length} cameras</dd></div><div><dt>Detection runs</dt><dd>${state.runs.length} runs</dd></div><div><dt>Detector notes</dt><dd>${state.events.length} notes</dd></div><div><dt>Backend connection</dt><dd>${isLive() ? "Supabase" : "None"}</dd></div></dl><p class="local-note">${isLive() ? `Refreshes every ${escapeHtml(state.settings.refreshInterval)}.` : "Set url and anonKey in src/data/supabase-config.js to load live sjroad_v2 data."}</p></section>${detectionRunsPanel()}</div>`;
    if (state.settingsTab === "Notifications") return `<div class="settings-grid"><section class="panel settings-card"><div class="settings-card-heading"><span class="settings-card-icon amber-icon">${icon("bell", 17)}</span><div><h2>Notification preferences</h2><p>Choose which events should reach your team.</p></div></div>${toggleControl("Critical incident alerts", "realTimeAlerts", "Pop-up in this browser when a new incident arrives.")}${toggleControl("Alert sound", "alertSound", "Play a sound when a new incident arrives while the dashboard is open (a stronger one for high severity).")}${toggleControl("Quiet hours", "quietHours", "Pause pop-ups for low and moderate incidents overnight.")}<div class="settings-card-footer"><span>${isLive() ? "These alerts show while the dashboard is open. SMS and calls are set in Emergency alerts." : "Notification delivery is simulated in this demo."}</span><button class="button button-secondary" data-action="preview-notification">${icon("bell", 15)} Preview notification</button></div></section><section class="panel system-information-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("clock", 17)}</span><div><h2>Quiet hours</h2><p>Set when routine alerts are paused.</p></div></div><div class="quiet-hours-fields"><label>Start time<input type="time" data-quiet-hours="quietHoursStart" value="${escapeHtml(state.settings.quietHoursStart || "22:00")}" aria-label="Quiet hours start time"/></label><label>End time<input type="time" data-quiet-hours="quietHoursEnd" value="${escapeHtml(state.settings.quietHoursEnd || "07:00")}" aria-label="Quiet hours end time"/></label></div><div class="quiet-note">${icon("alert", 15)} Critical incident alerts remain active during quiet hours.</div><button class="button button-primary full-button" data-action="save-quiet-hours">${icon("check", 15)} Save quiet hours</button></section></div>`;
    if (state.settingsTab === "Users" && window.ACCISENSE_DATA?.enabled) return staffPanel();
    if (state.settingsTab === "Users") return `<div class="panel users-panel"><div class="users-panel-header"><div><h2>Team members</h2><p>Manage who can access this monitoring workspace.</p></div><button class="button button-primary" data-action="invite-user">${icon("plus", 15)} Invite teammate</button></div><div class="users-table"><div class="user-table-head"><span>Name</span><span>Role</span><span>Access</span><span></span></div>${state.users.map((user, index) => `<div class="user-table-row"><span class="user-ident"><span class="avatar ${index % 2 ? "avatar-alt" : ""}">${escapeHtml(user.initials)}</span><span><strong>${escapeHtml(user.name)}</strong><small>${escapeHtml(user.email)}</small></span></span><span class="user-role">${escapeHtml(user.role)}</span><span class="user-access"><i class="status-dot online"></i> Active</span><button class="icon-button" data-action="user-menu" data-user="${escapeHtml(user.email)}" aria-label="Manage ${escapeHtml(user.name)}">${icon("more", 16)}</button></div>`).join("")}</div><div class="users-panel-footer"><span>${state.users.length} team members <i>·</i> Demo workspace</span><span>${icon("shield", 14)} User management is simulated locally</span></div></div>`;
    if (state.settingsTab === "Hackathon" && isLive() && can("admin")) return hackathonPanel();
    if (state.settingsTab === "Integrations" && isLive()) return liveIntegrations();
    if (state.settingsTab === "Integrations") return `<div class="integration-intro"><span class="settings-card-icon info-icon">${icon("layers", 17)}</span><div><h2>Connected services</h2><p>Connect tools to enhance your traffic monitoring workflow. Connections are visual demo states only.</p></div></div><div class="integration-grid">${[
      ["City emergency services", "Share incident summaries with response teams.", "shield", "Emergency"], ["Map data provider", "Traffic and road context for the incident map.", "pin", "Mapping"], ["Email notifications", "Send incident alerts and scheduled summaries.", "bell", "Notifications"], ["Video storage", "Organize and retain relevant footage clips.", "camera", "Storage"]
    ].map(([name, description, glyph, type], index) => { const connected = state.connectedIntegrations.includes(name); return `<article class="panel integration-card"><div class="integration-card-top"><span class="integration-icon integration-${index}">${icon(glyph, 20)}</span><span class="integration-type">${type}</span></div><h3>${name}</h3><p>${description}</p><div class="integration-card-footer"><span class="integration-state ${connected ? "connected" : ""}"><i></i>${connected ? "Connected (demo)" : "Not connected"}</span><button class="button ${connected ? "button-secondary" : "button-primary"}" data-action="toggle-integration" data-integration="${name}">${connected ? "Disconnect" : "Connect"}</button></div></article>`; }).join("")}</div>`;
    return `<div class="panel appearance-panel"><div class="settings-card-heading"><span class="settings-card-icon">${icon("sun", 17)}</span><div><h2>Appearance</h2><p>Personalize the AcciSense workspace to your preference.</p></div></div>${toggleControl("New interface", "modernUI", `<span class="beta-tag">New</span> San Francisco font (Inter on Windows and Android), redesigned dropdown menus and a clearer activity chart. Turn off to go back to the current look.`)}<div class="appearance-options three">${[["light", "Light", "Clear and bright"], ["dark", "Dark", "Focused and low glare"], ["system", "System", "Follows this device"]].map(([value, label, note]) => `<button class="theme-option ${state.themePref === value ? "selected" : ""}" data-action="set-theme" data-theme="${value}"><span class="theme-preview ${value}-preview"><i></i><i></i><i></i></span><strong>${label}</strong><small>${note}</small>${state.themePref === value ? `<span class="option-check">${icon("check", 13)}</span>` : ""}</button>`).join("")}</div><div class="setting-line compact-setting"><span><strong>Compact tables</strong><small>Reduce row spacing in incident records.</small></span><button class="switch ${state.settings.compactMode ? "on" : ""}" role="switch" aria-checked="${state.settings.compactMode}" data-action="toggle-setting" data-setting="compactMode" aria-label="Compact tables"><span></span></button></div>${toggleControl("Glass interface", "glassUI", `<span class="beta-tag">Beta</span> Frosted, see-through sidebar, top bar and menus. Still being tested.`)}<div class="performance-block"><div class="settings-card-heading"><span class="settings-card-icon">${icon("spark", 17)}</span><div><h2>Performance</h2><p>Turn effects down on slower computers.</p></div></div>${toggleControl("Reduce motion", "reduceMotion", "Stops page, menu and theme animations and eased scrolling.")}${toggleControl("3D depth", "depthUI", "Soft shadows and raised buttons and tabs. Turn off for a flat, lighter interface.")}</div><div class="appearance-footnote">Your appearance preferences are saved in this browser.</div></div>`;
  }

  // Live: the real state of each service the dashboard depends on (read-only; each is changed where it lives).
  function liveIntegrations() {
    const s = state.alertSettings;
    const streams = state.cameras.filter((c) => c.streamUrl).length;
    let router = "router.project-osrm.org";
    try { router = new URL(routerUrl()).host; } catch {}
    const twilio = !s ? ["maintenance", "Admins see this status"] : !s.twilio_token_set ? ["offline", "Auth token not saved"] : !s.enabled ? ["offline", "Sending is off"]
      : s.test_mode ? ["maintenance", "On · test mode, test numbers only"] : ["online", "On · texting and calling responders"];
    const services = [
      ["Supabase", "Incidents, cameras, staff accounts, clips and snapshots.", "shield", "Database", ["online", `Connected · loaded ${state.dataLoadedAt?.toLocaleTimeString() || ""}`], ""],
      ["Twilio", "SMS and calls to the team and the nearest responders.", "bell", "Alerts", twilio, can("admin") ? `<button class="button button-secondary" data-action="settings-tab" data-tab="Emergency alerts">Alert settings</button>` : ""],
      ["Camera streams", "Live video on the Footage page, through the camera gateway.", "camera", "Video", [streams ? "online" : "offline", `${streams} of ${state.cameras.length} cameras have a stream address`], `<button class="button button-secondary" data-page="footage">Footage</button>`],
      ["Road routing", "Road distance from each camera to the nearest responders (OSRM).", "pin", "Routing", ["online", router], ""],
      ["Map tiles", "The base map on the incident map.", "location", "Mapping", ["online", "OpenStreetMap"], ""],
      ["Staff email", "Invites and password links, emailed by the alerts function (Brevo, or Gmail).", "users", "Email", ["maintenance", "Checked each time an invite is sent"], can("admin") ? `<button class="button button-secondary" data-action="settings-tab" data-tab="Users">Staff</button>` : ""]
    ];
    const seen = s?.stream_gateway_seen_at ? new Date(s.stream_gateway_seen_at) : null;
    const fresh = seen && Date.now() - seen.getTime() < 60000;
    const check = s?.stream_gateway_check;
    const checked = check && check.url === s?.stream_gateway_url;   // the check is of the address saved now
    const [gwDot, gwText] = !fresh ? [seen ? "offline" : "maintenance", seen ? `Last seen ${seen.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}` : "Not set up yet"]
      : !s?.stream_gateway_url ? ["maintenance", "Running, no address yet"]
      : !checked ? ["maintenance", "Running, checking the address"]
      : check.ok ? ["online", "Running"] : ["offline", "Address not reachable"];
    const gwError = fresh && checked && !check.ok && check.error ? `<p class="gateway-error" role="alert">${icon("alert", 14)} ${escapeHtml(check.error)}</p>` : "";
    const rtspCount = Object.keys(state.cameraSources).length;
    const gatewayCard = can("admin") ? `<section class="panel settings-card gateway-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("camera", 17)}</span><div><h2>Camera gateway</h2><p>Turns each camera's RTSP address into live video for this dashboard. It runs on a PC on the same network as the cameras.</p></div><span class="integration-state"><i class="status-dot ${gwDot}"></i>${escapeHtml(gwText)}</span></div>
      <ol class="gateway-steps"><li><span>On the PC that runs the accident detector, put <code>accisense-gateway.exe</code> in <code>sjroad_v2\\gateway</code> and double-click it. The window walks through the Supabase key, MediaMTX and <a href="https://tailscale.com/kb/1223/funnel" target="_blank" rel="noopener">Tailscale Funnel</a>, fills in the address below by itself, then streams and scans every camera.</span></li><li><span>Give each camera its RTSP address in Footage › camera settings (${rtspCount} ${rtspCount === 1 ? "camera has" : "cameras have"} one). Passwords may be typed as they are.</span></li><li><span>Camera somewhere else? Invite that person to your tailnet and send them the relay app for their Mac or Windows PC. It gives them an address like <code>rtsp://100.x.x.x:8554/camera-…</code>: use it as that camera's RTSP address.</span></li></ol><div class="gateway-downloads"><a class="button button-secondary" href="downloads/AcciSense-Gateway-Windows.zip" download>${icon("download", 15)} Gateway for Windows</a><a class="button button-secondary" href="https://github.com/accisenseagai/Accisense/releases/download/mac-relay-latest/AcciSense-Relay.dmg">${icon("download", 15)} Camera relay for Mac (.dmg)</a><a class="button button-secondary" href="downloads/AcciSense-Relay-Windows.zip" download>${icon("download", 15)} Camera relay for Windows</a></div>
      <form id="gateway-form" class="gateway-form"><label class="form-field">Gateway address<input name="stream_gateway_url" type="url" value="${escapeHtml(s?.stream_gateway_url || "")}" placeholder="https://camera-pc.your-tailnet.ts.net" autocomplete="off" spellcheck="false"/></label><button class="button button-primary" type="submit">${icon("check", 15)} Save address</button></form>${gwError}</section>` : "";
    // Email and SMS keys, saved through the alerts function into a private table: never sent back to the page, only
    // whether each one is saved. Blank fields keep what is saved.
    const keyGroup = (title, glyph, ready, readyText, note, fields, extra = "") => `<div class="msgkey-group"><div class="msgkey-head"><span class="msgkey-icon">${icon(glyph, 16)}</span><strong>${title}</strong><span class="pill ${ready ? "pill-ok" : "pill-warn"}">${ready ? readyText : "Not set up"}</span></div><p>${note}</p><div class="msgkey-fields">${fields}</div>${extra}</div>`;
    const secretField = (name, label, saved, placeholder) => `<label class="form-field"><span class="field-label">${label}</span><input name="${name}" type="password" autocomplete="new-password" spellcheck="false" placeholder="${saved ? "Saved · type a new one to replace it" : escapeHtml(placeholder)}"/></label>`;
    const plainField = (name, label, value, placeholder) => `<label class="form-field"><span class="field-label">${label}</span><input name="${name}" type="email" autocomplete="off" spellcheck="false" value="${escapeHtml(value || "")}" placeholder="${escapeHtml(placeholder)}"/></label>`;
    const brevoReady = Boolean(s?.brevo_key_set && s?.mail_from), gmailReady = Boolean(s?.gmail_password_set && s?.gmail_user), smsReady = Boolean(s?.smsgate_set);
    const messagingCard = can("admin") ? `<section class="panel settings-card gateway-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("shield", 17)}</span><div><h2>Messaging keys</h2><p>Where staff invites and alert texts are sent from. Keys are stored privately: this page only shows whether each one is saved. Leave a field blank to keep what is saved.</p></div><span class="integration-state"><i class="status-dot ${(brevoReady || gmailReady) && smsReady ? "online" : brevoReady || gmailReady || smsReady ? "maintenance" : "offline"}"></i>${[brevoReady || gmailReady ? "Email" : "", smsReady ? "SMS" : ""].filter(Boolean).join(" and ") || "Nothing"} ready</span></div>
      <form id="messaging-form" class="msgkey-form">
        ${keyGroup("Email through Brevo", "bell", brevoReady, "Ready · used first", `Brevo › SMTP & API › API keys (starts with <code>xkeysib-</code>), and the sender address verified under Senders.`,
          secretField("brevo_api_key", "API key", s?.brevo_key_set, "xkeysib-…") + plainField("mail_from", "Sender address", s?.mail_from, "alerts@example.com"),
          s?.brevo_key_set ? `<button type="button" class="text-button" data-action="messaging-clear" data-group="brevo">${icon("trash", 14)} Remove Brevo key</button>` : "")}
        ${keyGroup("Email through Gmail", "bell", gmailReady, brevoReady ? "Ready · backup" : "Ready", `Used when no Brevo key is saved. Google account › Security › 2-Step Verification › App passwords (16 letters).`,
          plainField("gmail_user", "Gmail address", s?.gmail_user, "name@gmail.com") + secretField("gmail_app_password", "App password", s?.gmail_password_set, "abcd efgh ijkl mnop"),
          s?.gmail_password_set ? `<button type="button" class="text-button" data-action="messaging-clear" data-group="gmail">${icon("trash", 14)} Remove Gmail password</button>` : "")}
        ${keyGroup("Texts through an Android phone", "broadcast", smsReady, "Ready", `The AcciSense Gateway app › Cloud server shows the username and password. Without them, texts go through Twilio. Without Twilio, severe-crash calls ring from this phone.`,
          secretField("smsgate_user", "Username", s?.smsgate_set, "1ABC2D") + secretField("smsgate_password", "Password", s?.smsgate_set, "the code the app shows"),
          `<div class="msgkey-test"><input id="test-sms-to" type="tel" inputmode="tel" placeholder="+639171234567" aria-label="Number for a test text"/><button type="button" class="button button-secondary" data-action="test-sms">${icon("broadcast", 15)} Send test text</button><button type="button" class="button button-secondary" data-action="test-sms" data-call="1" title="Needs the AcciSense Gateway app on the phone">${icon("bell", 15)} Test call</button>${smsReady ? `<button type="button" class="text-button" data-action="messaging-clear" data-group="sms">${icon("trash", 14)} Remove</button>` : ""}</div>`)}
        <div class="msgkey-actions"><button class="button button-primary" type="submit">${icon("check", 15)} Save keys</button></div>
      </form></section>` : "";
    const mapsCard = can("admin") ? `<section class="panel settings-card gateway-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("pin", 17)}</span><div><h2>Google Maps</h2><p>Optional: lets the Maps page show Google's map, satellite and hybrid styles next to OpenStreetMap.</p></div><span class="integration-state"><i class="status-dot ${s?.google_maps_key ? "online" : "maintenance"}"></i>${s?.google_maps_key ? "Key saved" : "Not set up"}</span></div>
      <ol class="gateway-steps"><li><span>In <a href="https://console.cloud.google.com/google/maps-apis/start" target="_blank" rel="noopener">Google Cloud</a>, create a project, turn on billing (Google gives a monthly free allowance) and enable <b>Maps JavaScript API</b>.</span></li><li><span>Under Keys and credentials, create an API key. Restrict it: application restriction <b>Websites</b> with <code>https://accisense.vercel.app/*</code>, API restriction <b>Maps JavaScript API</b>. Every visitor's browser receives this key, so the restriction is what keeps others from using it.</span></li><li><span>Paste it below. Then choose a Google style in the map's style menu.</span></li></ol>
      <form id="gmaps-form" class="gateway-form"><label class="form-field">API key<input name="google_maps_key" value="${escapeHtml(s?.google_maps_key || "")}" placeholder="AIza..." autocomplete="off" spellcheck="false" maxlength="39"/></label><button class="button button-primary" type="submit">${icon("check", 15)} Save key</button></form></section>` : "";
    return `${gatewayCard}${messagingCard}${mapsCard}<div class="integration-intro"><span class="settings-card-icon info-icon">${icon("layers", 17)}</span><div><h2>Connected services</h2><p>What AcciSense uses right now. Each one is changed where it lives: alert settings, camera settings or Supabase.</p></div></div><div class="integration-grid">${services.map(([name, text, glyph, type, [dot, status], button], index) => `<article class="panel integration-card"><div class="integration-card-top"><span class="integration-icon integration-${index % 4}">${icon(glyph, 20)}</span><span class="integration-type">${type}</span></div><h3>${name}</h3><p>${text}</p><div class="integration-card-footer"><span class="integration-state"><i class="status-dot ${dot}"></i>${escapeHtml(status)}</span>${button}</div></article>`).join("")}</div>`;
  }

  function dataSourceStatus() {
    const [dot, title, note] = state.dataMode === "live" ? ["online", "Live · Supabase", `Last loaded ${state.dataLoadedAt.toLocaleTimeString()}`]
      : state.dataMode === "error" ? ["offline", "Supabase unreachable", state.dataError] : ["maintenance", "Fixture mode", "No live service is connected."];
    return `<div class="system-info-status"><span class="status-dot ${dot}"></span><span><strong>${escapeHtml(title)}</strong><small>${escapeHtml(note)}</small></span></div>`;
  }
  // One row per video or stream sjroad_v2 processed (runs.jsonl -> detection_runs): why it did or did not alert.
  function detectionRunsPanel() {
    if (!state.runs.length) return "";
    const pct = (part, whole) => whole ? `${Math.round((part / whole) * 100)}%` : "0%";
    const rows = state.runs.slice(0, 8).map((run) => {
      const conditions = [run.shakeFrames && `shake ${pct(run.shakeFrames, run.frames)}`, run.lowLightFrames && `low light ${pct(run.lowLightFrames, run.frames)}`,
        run.lowVisibilityFrames && `low visibility ${pct(run.lowVisibilityFrames, run.frames)}`, run.sceneCuts && `${run.sceneCuts} scene cuts`].filter(Boolean).join(" · ") || "clear";
      const finished = run.finished ? new Date(run.finished).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
      return `<div class="run-row"><div class="run-main"><strong>${escapeHtml(run.source || "Unknown source")}</strong><small>${escapeHtml(finished)}${run.videoSeconds != null ? ` · ${run.videoSeconds < 60 ? `${Math.round(run.videoSeconds)} s` : `${Math.round(run.videoSeconds / 60)} min`} of video` : ""} · ${escapeHtml(conditions)}</small>${(run.hints || []).map((h) => `<small class="run-hint">${icon("spark", 12)} ${escapeHtml(h)}</small>`).join("")}</div>
        <dl class="run-stats"><div><dt>Alerts</dt><dd>${run.alerts ?? 0}</dd></div><div><dt>Candidates</dt><dd>${run.candidates ?? 0}</dd></div><div><dt>Rejected</dt><dd>${run.rejected ?? 0}</dd></div><div><dt>Vehicles / frame</dt><dd>${run.avgVehiclesPerFrame ?? "–"}</dd></div></dl></div>`;
    }).join("");
    return `<section class="panel settings-card runs-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("layers", 17)}</span><div><h2>Detection runs</h2><p>Each video or camera stream sjroad_v2 processed, newest first.</p></div></div>${rows}</section>`;
  }

  // ===== Staff accounts (admins only; the database and the alerts function check the role again) =====
  // Staff rows, plus each account's last sign-in (staff_overview) and the admin activity log: both admin-only.
  async function loadStaffList() {
    try {
      const [list, overview, audit] = await Promise.all([window.ACCISENSE_DATA.loadStaff(),
        window.ACCISENSE_DATA.rpc("staff_overview", {}).catch(() => []), window.ACCISENSE_DATA.loadAudit().catch(() => [])]);
      const seen = Object.fromEntries(overview.map((o) => [o.user_id, o]));
      state.staffList = list.map((row) => ({ ...row, ...(seen[row.user_id] ? { lastSignIn: seen[row.user_id].last_sign_in_at, confirmed: seen[row.user_id].confirmed } : {}) }));
      state.staffAudit = audit;
    } catch (error) { state.staffList = []; state.staffAudit = []; showToast("Could not load staff", error.message); }
    if (state.page === "settings") renderPage();
  }

  const ROLE_INFO = {
    viewer: ["Viewer", "Sees incidents, footage and maps. Cannot call or change anything."],
    operator: ["Operator", "Also calls responders, marks incidents checked and edits responders."],
    admin: ["Admin", "Also manages staff, alert settings, Twilio and cameras."]
  };
  const ago = (iso) => {
    if (!iso) return "Never";
    const min = Math.round((Date.now() - new Date(iso)) / 60000);
    if (min < 2) return "Just now";
    if (min < 60) return `${min} min ago`;
    if (min < 48 * 60) return `${Math.round(min / 60)} h ago`;
    return `${Math.round(min / 1440)} days ago`;
  };
  const activeAdmins = () => (state.staffList || []).filter((r) => r.active && r.role === "admin");

  function staffPanel() {
    if (!can("admin")) return `<div class="panel users-panel"><h2>Staff</h2><p class="muted">Only admins add staff or change roles. Ask an admin if you need a different role.</p></div>`;
    if (!state.staffList) { loadStaffList(); return `<div class="panel users-panel"><p class="muted">Loading staff…</p></div>`; }
    const me = state.staff?.user_id;
    const admins = activeAdmins();
    const status = (row) => !row.active ? ["off", "Deactivated"] : row.lastSignIn === undefined ? ["on", "Active"] : !row.lastSignIn ? ["invited", "Invite pending"]
      : Date.now() - new Date(row.lastSignIn) > 30 * 86400000 ? ["idle", "Inactive 30+ days"] : ["on", "Active"];
    const rows = [...state.staffList].sort((a, b) => Number(b.active) - Number(a.active) || a.full_name.localeCompare(b.full_name)).map((row) => {
      const self = row.user_id === me;
      const lastAdmin = row.role === "admin" && row.active && admins.length <= 1;
      const lock = self ? "You cannot change your own role or access. Ask another admin." : lastAdmin ? "Keep at least one active admin." : "";
      const [tone, label] = status(row);
      const initials = (row.full_name || row.email).split(/[\s@._-]+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("");
      return `<div class="staff-row ${row.active ? "" : "inactive"}">
        <span class="staff-ident"><span class="avatar avatar-small role-${escapeHtml(row.role)}">${escapeHtml(initials)}</span><span><strong>${escapeHtml(row.full_name)}${self ? ` <em class="you-tag">You</em>` : ""}</strong><small>${escapeHtml(row.email)}</small></span></span>
        <span class="staff-status status-${tone}">${label}</span>
        <span class="staff-seen" title="Last sign-in">${row.lastSignIn === undefined ? "—" : escapeHtml(ago(row.lastSignIn))}</span>
        <select data-staff-role="${escapeHtml(row.user_id)}" aria-label="Role of ${escapeHtml(row.full_name)}" ${lock ? `disabled title="${escapeHtml(lock)}"` : ""}>${Object.entries(ROLE_INFO).map(([r, [name]]) => `<option value="${r}" ${row.role === r ? "selected" : ""}>${name}</option>`).join("")}</select>
        <button class="switch ${row.active ? "on" : ""}" role="switch" aria-checked="${row.active}" data-action="staff-active" data-user="${escapeHtml(row.user_id)}" aria-label="${escapeHtml(row.full_name)} has access" ${lock ? `disabled title="${escapeHtml(lock)}"` : `title="${row.active ? "Remove access" : "Restore access"}"`}><span></span></button>
        <button class="button button-table" data-action="staff-reset" data-user="${escapeHtml(row.user_id)}" title="Email a one-time link to set a new password" ${row.active ? "" : "disabled"}>${icon("refresh", 13)} Password link</button></div>`;
    }).join("");
    const invite = state.staffInvite ? `<div class="invite-link"><span><strong>Link for ${escapeHtml(state.staffInvite.email)}</strong><small>${state.staffInvite.error ? `The email was not sent (${escapeHtml(state.staffInvite.error)}). ` : ""}Send it privately, for example in a direct message. It works once and expires in about an hour. They open it and choose their own password.</small></span><input readonly value="${escapeHtml(state.staffInvite.link)}" aria-label="One-time link" onfocus="this.select()"/><button class="button button-primary" data-action="copy-invite">${icon("download", 14)} Copy</button></div>` : "";
    const warn = admins.length < 2 ? `<div class="admin-warning">${icon("alert", 16)}<span><strong>Only ${admins.length} active admin</strong><small>Add a second admin so a lost password or a sick day never locks everyone out of staff and alert settings.</small></span></div>` : "";
    const counts = { active: state.staffList.filter((r) => r.active).length, pending: state.staffList.filter((r) => r.active && r.lastSignIn === null).length };
    return `<div class="settings-grid users-settings"><section class="panel settings-card runs-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("users", 17)}</span><div><h2>Staff accounts</h2><p>${counts.active} with access · ${admins.length} admin${admins.length === 1 ? "" : "s"}${counts.pending ? ` · ${counts.pending} invite${counts.pending === 1 ? "" : "s"} not yet accepted` : ""}</p></div></div>
      ${warn}
      <details class="form-details" ${state.staffInvite ? "" : ""}><summary><span>${icon("plus", 15)} Invite someone</span></summary>
        <form id="staff-invite-form" class="invite-form"><input name="full_name" placeholder="Full name" required aria-label="Full name" maxlength="80"/><input name="email" type="email" placeholder="Email" required aria-label="Email" maxlength="120"/><select name="role" aria-label="Role">${Object.entries(ROLE_INFO).map(([r, [name]]) => `<option value="${r}" ${r === "viewer" ? "selected" : ""}>${name}</option>`).join("")}</select><button class="button button-primary" type="submit">${icon("plus", 14)} Send invite</button></form>
        <p class="local-note">Start people as Viewer and raise the role when they need it. The invite link works once and expires in about an hour.</p></details>
      ${invite}
      <div class="staff-head" aria-hidden="true"><span>Person</span><span>Status</span><span>Last sign-in</span><span>Role</span><span>Access</span><span></span></div>
      <div class="staff-list">${rows}</div>
      <ul class="role-legend">${Object.values(ROLE_INFO).map(([name, text]) => `<li><strong>${name}</strong><small>${text}</small></li>`).join("")}</ul>
      <p class="local-note">Removing access takes effect at once and blocks sign-in. Accounts are never deleted, so incident history keeps who did what.</p></section>
      ${auditCard()}</div>`;
  }

  // Who changed staff, alert settings, cameras and responders, newest first.
  function auditCard() {
    const rows = state.staffAudit || [];
    const say = (entry) => {
      const d = entry.detail || {}, target = escapeHtml(entry.target || "");
      if (entry.action === "change role") return `changed ${target}'s role from ${escapeHtml(ROLE_INFO[d.role?.from]?.[0] || d.role?.from)} to <b>${escapeHtml(ROLE_INFO[d.role?.to]?.[0] || d.role?.to)}</b>`;
      if (entry.action === "remove access") return `removed access for <b>${target}</b>`;
      if (entry.action === "restore access") return `restored access for <b>${target}</b>`;
      if (entry.action === "invite staff") return `invited <b>${target}</b> as ${escapeHtml(ROLE_INFO[d.role]?.[0] || d.role || "")}`;
      if (entry.action === "password link") return `sent a password link to <b>${target}</b>`;
      const [op, table] = entry.action.split(" ");
      const what = { alert_settings: "alert settings", cameras: "camera", camera_sources: "camera RTSP address", responders: "responder" }[table] || table;
      const fields = Object.keys(d).map((k) => k.replace(/_/g, " ")).slice(0, 4).join(", ");
      return `${{ insert: "added", update: "changed", delete: "deleted" }[op] || op} ${what}${table === "alert_settings" ? "" : ` <b>${target}</b>`}${op === "update" && fields ? ` (${escapeHtml(fields)})` : ""}`;
    };
    return `<section class="panel settings-card audit-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("history", 17)}</span><div><h2>Admin activity</h2><p>Every staff, alert-setting, camera and responder change, with who made it. It cannot be edited or deleted.</p></div></div>
      ${rows.length ? `<ol class="audit-list">${rows.map((e) => `<li><span class="audit-when" title="${escapeHtml(new Date(e.at).toLocaleString())}">${escapeHtml(ago(e.at))}</span><span><strong>${escapeHtml(e.actor_name || "Someone")}</strong> ${say(e)}</span></li>`).join("")}</ol>` : `<p class="muted">Nothing recorded yet. Changes from now on show up here.</p>`}</section>`;
  }

  async function staffAction(payload, okTitle) {
    try {
      const result = await window.ACCISENSE_DATA.alerts(payload);
      const email = payload.email || state.staffList.find((r) => r.user_id === payload.user_id)?.email || "";
      state.staffInvite = result.link ? { email, link: result.link, error: result.email_error || "" } : null;
      showToast(result.emailed ? `${okTitle}: email sent` : okTitle, result.emailed ? `The link went to ${email}.` : result.link ? "Email not sent: copy the link below." : "");
    } catch (error) {
      showToast("Not changed", error.message);
    }
    await loadStaffList();
  }

  // ===== Sign-in gate: with Supabase connected, nothing loads until an active staff account signs in =====
  function gateMarkup() {
    const card = (title, text, body) => `<main class="gate"><div class="aurora" aria-hidden="true"></div><section class="gate-card"><img class="gate-logo" src="src/assets/accisense-logo-cropped.png" alt=""/><h1>${title}</h1><p>${text}</p>${state.gateError ? `<p class="gate-error" role="alert">${escapeHtml(state.gateError)}</p>` : ""}${body}</section></main>`;
    if (state.gate === "set-password") return card("Choose your password", `Signed in as ${escapeHtml(window.ACCISENSE_DATA.currentUser()?.email || "")}. Use at least 10 characters.`,
      `<form id="gate-password-form" class="ops-form"><label class="form-field">New password<input name="password" type="password" autocomplete="new-password" minlength="10" required/></label><label class="form-field">Repeat it<input name="confirm" type="password" autocomplete="new-password" minlength="10" required/></label><button class="button button-primary" type="submit">Save and continue</button></form>`);
    if (state.gate === "no-access") return card("No staff access", `${escapeHtml(window.ACCISENSE_DATA.currentUser()?.email || "This account")} is not an active AcciSense staff account. Ask an admin to add you or turn your access back on.`,
      `<button class="button button-secondary" data-action="sign-out">Sign out</button>`);
    return card("AcciSense", "Traffic incident operations. Staff sign in with the account an admin created for them.",
      `<form id="gate-login-form" class="ops-form"><label class="form-field">Email<input name="email" type="email" autocomplete="username" required/></label><label class="form-field">Password<input name="password" type="password" autocomplete="current-password" required/></label><button class="button button-primary" type="submit">Sign in</button></form><p class="gate-note">Forgot your password? Ask an admin for a new password link.</p>`);
  }

  function renderGate() {
    if (state.gate !== "login" || state.gateError) hideSplash();
    clearInterval(refreshTimer);
    clearInterval(presenceTimer);
    stopPings();
    stopStreams();
    stopWatchingLocation();
    if (leafletMap) { leafletMap.remove(); leafletMap = null; nearestLine = null; }
    document.body.dataset.theme = state.theme;
    $("#app").innerHTML = gateMarkup();
    $("#overlay-root").innerHTML = `<div id="toast-region" class="toast-region"></div>`;
    $("#app input")?.focus();
  }

  // ===== People online: each open dashboard checks in every 30 s (presence_ping counts the last 75 s) =====
  const onlineLabel = () => `${state.online} ${state.online === 1 ? "person" : "people"} using AcciSense now`;
  let presenceTimer = null;
  async function pingPresence() {
    if (!window.ACCISENSE_DATA?.enabled || !state.staff || document.hidden) return;
    try {
      const count = await window.ACCISENSE_DATA.rpc("presence_ping", {});
      if (!state.staff || typeof count !== "number") return;
      state.online = Math.max(1, count);
      const badge = $(".online-count");
      if (badge) { $("b", badge).textContent = state.online; badge.title = onlineLabel(); badge.setAttribute("aria-label", onlineLabel()); }
    } catch { /* offline for a moment: the next ping tries again */ }
  }
  function startPresence() {
    clearInterval(presenceTimer);
    pingPresence();
    presenceTimer = setInterval(pingPresence, 30000);
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden) pingPresence(); });

  // Each sign-in or sign-out starts a new epoch: a data load started under the old one is thrown away.
  let authEpoch = 0;
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, reducedMotion() ? 0 : ms));

  // The logo screen covers sign-in until incidents and cameras have loaded, and covers signing out.
  function showSplash(text) {
    let splash = $("#splash");
    if (!splash) {
      splash = document.createElement("div");
      splash.id = "splash";
      splash.className = "splash";
      splash.setAttribute("role", "status");
      splash.innerHTML = `<div class="aurora" aria-hidden="true"></div><div class="splash-mark"><svg class="splash-ring" viewBox="0 0 120 120" aria-hidden="true"><circle class="track" cx="60" cy="60" r="54"/><circle class="arc" cx="60" cy="60" r="54"/></svg><span class="splash-logo"><img src="src/assets/accisense-logo-cropped.png" alt=""/></span></div><strong class="splash-name">Acci<span>Sense</span></strong><p class="splash-text"></p>`;
      document.body.append(splash);
      requestAnimationFrame(() => requestAnimationFrame(() => splash.classList.add("in")));
    }
    splash.classList.remove("leaving");
    $(".splash-text", splash).textContent = text;
  }
  async function hideSplash() {
    const splash = $("#splash");
    if (!splash) return;
    splash.classList.add("leaving");   // the logo grows and fades, the page shows through
    await pause(560);
    splash.remove();
  }

  async function enterApp() {
    const epoch = ++authEpoch;
    state.auth = window.ACCISENSE_DATA.currentUser();
    let unreachable = false;
    state.staff = state.auth ? await window.ACCISENSE_DATA.loadMe().catch(() => { unreachable = true; return null; }) : null;
    if (epoch !== authEpoch) return;
    if (unreachable) { await hideSplash(); state.gate = "login"; state.gateError = "Could not reach AcciSense. Check the connection and sign in again."; renderGate(); return; }
    if (!state.auth || !state.staff) { await hideSplash(); state.gate = state.auth ? "no-access" : "login"; renderGate(); return; }
    const started = Date.now();
    showSplash(`Welcome, ${who().name.split(" ")[0]}. Loading incidents and cameras…`);
    $(".gate")?.classList.add("is-leaving");
    Object.assign(state, { gate: null, gateError: "", staffList: null, modal: null, drawerIncidentId: null });
    renderApp();                                       // drawn underneath the logo screen
    lastDataSignature = "";
    await Promise.race([loadLiveData(), pause(12000)]);   // a slow network still gets in after 12 s
    if (epoch !== authEpoch) return;
    await pause(Math.max(0, 1300 - (Date.now() - started)));   // the logo gets a moment even when loading is instant
    const shell = $(".app-shell");
    if (shell && !reducedMotion()) { shell.classList.add("is-entering"); setTimeout(() => shell.classList.remove("is-entering"), 1000); }
    hideSplash();
    scheduleLiveRefresh();
    startPresence();
  }

  async function signOutToGate(alreadySignedOut = false) {
    authEpoch += 1;
    clearInterval(refreshTimer);
    clearInterval(presenceTimer);
    showSplash("Signing out…");
    $(".app-shell")?.classList.add("is-leaving");
    if (!alreadySignedOut) await window.ACCISENSE_DATA.rpc("presence_leave", {}).catch(() => {});   // while the session still works
    await Promise.all([alreadySignedOut ? null : window.ACCISENSE_DATA.signOut(), pause(1000)]);
    // open menus and dialogs belong to the old session: left set, the next click would redraw the app
    Object.assign(state, { auth: null, staff: null, staffList: null, staffInvite: null, alertSettings: null, alertLog: [], notifications: [], incidents: [],
      cameras: [], cameraSources: {}, dataLoadedAt: null, responders: [], modal: null, drawerIncidentId: null, myLocation: null, gate: "login", gateError: "" });
    lastDataSignature = "";
    knownIncidentIds = null;
    document.title = APP_TITLE;
    stopPings();
    renderGate();
    hideSplash();
  }

  async function boot() {
    if (!window.ACCISENSE_DATA?.enabled) { renderApp(); return; }   // fixtures only: a local demo with no accounts
    const link = /[#&]auth=([^&]+)&type=(invite|recovery)/.exec(location.hash);
    if (link) {
      history.replaceState(null, "", location.pathname + location.search);   // the token must not stay in the address bar
      try { await window.ACCISENSE_DATA.verifyAuthLink(decodeURIComponent(link[1]), link[2]); state.gate = "set-password"; }
      catch (error) { state.gate = "login"; state.gateError = error.message; }
      renderGate();
      return;
    }
    // sign-in or sign-out in another tab of this browser
    window.ACCISENSE_DATA.onSessionChange?.(() => {
      const user = window.ACCISENSE_DATA.currentUser();
      if (!user && state.staff) signOutToGate(true);
      else if (user && (!state.staff || state.staff.user_id !== user.id) && state.gate !== "set-password") enterApp();
    });
    await enterApp();
  }

  let shownSettingsTab = null;
  // ===== Settings > Hackathon: test clips for demoing the dashboard (admins only) =====
  // Upload a camera clip (and, if you have it, the same clip with the detector's drawing), then play it as a camera's
  // feed and/or add it as a test incident. Test incidents are marked Test, send no SMS or call, and can be removed.
  async function loadDemoClips() {
    try { state.demoClips = await window.ACCISENSE_DATA.listDemo(); } catch (error) { state.demoClips = []; showToast("Could not list test clips", error.message); }
    try { state.demoRuns = await window.ACCISENSE_DATA.write("GET", "demo_runs", "?select=*&order=created_at.desc&limit=6"); } catch { state.demoRuns = []; }
    const demoCam = state.demoRuns[0]?.camera_id;   // the checker's ranking and what was sent, for the latest AI run
    try { state.demoRank = demoCam ? await window.ACCISENSE_DATA.nearestResponders(demoCam, 3) : []; } catch { state.demoRank = []; }
    try {
      state.demoSends = demoCam ? await window.ACCISENSE_DATA.write("GET", "notifications",
        `?select=channel,status,recipient_name,to_number,error,created_at,incidents!inner(camera_id)&incidents.camera_id=eq.${encodeURIComponent(demoCam)}&order=created_at.desc&limit=12`) : [];
    } catch { state.demoSends = []; }
    const onTab = state.page === "settings" && state.settingsTab === "Hackathon";
    if (onTab) renderPage();
    clearTimeout(demoRunTimer);
    if (onTab && state.demoRuns.some((r) => r.status === "queued" || r.status === "running")) {
      demoRunTimer = setTimeout(async () => {
        const sig = () => state.demoRuns.map((r) => `${r.status}:${r.message || ""}`).join();
        const was = sig();
        await loadDemoClips();
        if (sig() !== was) { lastDataSignature = ""; loadLiveData(); }   // camera live once the AI started, new incidents, camera off
      }, 5000);
    }
  }
  let demoRunTimer = null;
  // demo bucket files: "<base>.mp4", "<base>-ai.mp4", "<base>.jpg" -> one entry per base
  function demoGroups() {
    const byBase = new Map();
    for (const f of state.demoClips || []) {
      const m = /^(.*?)(-ai)?\.(mp4|webm|jpg)$/i.exec(f.name);
      if (!m || f.name.startsWith("run-")) continue;
      const g = byBase.get(m[1]) || { base: m[1], at: f.at };
      if (m[3].toLowerCase() === "jpg") g.poster = f.url; else if (m[2]) g.ai = f.url; else g.raw = f.url;
      byBase.set(m[1], g);
    }
    return [...byBase.values()].filter((g) => g.raw);
  }
  function hackathonPanel() {
    if (!state.demoClips) { loadDemoClips(); return `<div class="panel settings-card"><p class="muted">Loading test clips…</p></div>`; }
    const cams = state.cameras;
    const camOptions = cams.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.id)} · ${escapeHtml(c.name)}</option>`).join("");
    const sevOptions = ["High", "Moderate", "Low"].map((v) => `<option ${v === "Moderate" ? "selected" : ""}>${v}</option>`).join("");
    const groups = demoGroups();
    const tests = state.incidents.filter((i) => i.isTest);
    const feeds = cams.filter((c) => /\/storage\/v1\/object\/public\/demo\/|\/assets\/demo\//.test(c.streamUrl || ""));
    const busy = state.demoBusy ? "disabled" : "";
    const placeOptions = cams.filter((c) => !c.id.startsWith("DEMO-") && c.lat != null).map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)} · ${escapeHtml(c.location || c.id)}</option>`).join("");
    const runState = { queued: ["pill-warn", "Waiting for the laptop scanner"], running: ["pill-run", "AI scanning"], done: ["pill-ok", "Done"], failed: ["pill-bad", "Failed"], cancelled: ["", "Stopped"] };
    const runs = (state.demoRuns || []).map((r) => {
      const starting = r.status === "running" && /^Starting/.test(r.message || "");
      const [cls, label] = starting ? ["pill-warn", "Starting AI…"] : runState[r.status] || ["", r.status];
      return `<li class="demo-run"><div><strong>${escapeHtml(r.title)}</strong><small>${escapeHtml(r.camera_id)} · ${escapeHtml(new Date(r.created_at).toLocaleString())}${r.message ? ` · ${escapeHtml(r.message)}` : ""}</small></div><span class="pill ${cls}">${label}</span>${r.status === "queued" || r.status === "running" ? `<button type="button" class="text-button" data-action="demo-run-cancel" data-id="${escapeHtml(r.id)}" data-camera="${escapeHtml(r.camera_id)}" data-status="${r.status}" ${busy}>Stop</button>` : "<span></span>"}</li>`;
    }).join("");
    const aiRun = `<section class="panel settings-card hack-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("spark", 17)}</span><div><h2>Run the AI on a video</h2><p>For demos: upload a crash video. It plays as a temporary camera once the accident scanner on the laptop has started (about 10 seconds), so the video and the AI view start together. Crashes it finds become real incidents and send the alert texts and calls. When the video ends the camera switches itself off; the incidents stay.</p></div></div>
      <form id="demo-run-form" class="ops-form">
        <div class="form-columns">
          <label class="form-field"><span class="field-label">Video</span><input name="video" type="file" accept="video/mp4" required/><small class="field-hint">MP4, up to 100 MB. Short clips (under 2 minutes) demo best.</small></label>
          <label class="form-field"><span class="field-label">Name</span><input name="title" maxlength="60" placeholder="e.g. Intersection crash" required/></label>
          <label class="form-field"><span class="field-label">Place it at</span><select name="place" required>${placeOptions}</select><small class="field-hint">The demo camera copies this camera's location, so the nearest responders are found.</small></label>
        </div>
        <div class="save-bar hack-save"><span class="muted save-note">${state.demoBusy ? escapeHtml(state.demoBusy) : "Alerts from demo cameras always go to the test numbers (Settings › Emergency alerts), never to real responders. Needs the camera gateway running on the laptop."}</span><button class="button button-primary" type="submit" ${busy}>${icon("play", 15)} Start AI run</button></div>
      </form>
      ${runs ? `<ul class="demo-runs">${runs}</ul>` : ""}</section>`;
    const upload = `<section class="panel settings-card hack-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("play", 17)}</span><div><h2>Add a test clip</h2><p>For demos: upload a short crash video. Optionally add the same video with the detector's boxes (AI vision), then play it as a camera's feed or add it as a test incident.</p></div></div>
      <form id="demo-upload-form" class="ops-form">
        <div class="form-columns">
          <label class="form-field"><span class="field-label">Camera clip</span><input name="raw" type="file" accept="video/mp4,video/webm" required/><small class="field-hint">MP4 or WebM, up to 100 MB. Browsers play H.264 MP4 best.</small></label>
          <label class="form-field"><span class="field-label">AI vision clip <em>optional</em></span><input name="ai" type="file" accept="video/mp4,video/webm"/><small class="field-hint">The same clip as the detector draws it. Make one with <code>detect_accidents.py clip.mp4 --no-show --save out.mp4</code>.</small></label>
          <label class="form-field"><span class="field-label">Name</span><input name="title" maxlength="60" placeholder="e.g. Night collision" required/></label>
        </div>
        <div class="hack-options">
          <label class="toggle-field"><input type="checkbox" name="feed" checked/><span class="toggle" aria-hidden="true"></span><span class="toggle-text">Play it as the feed of</span></label>
          <select name="camera" aria-label="Camera">${camOptions}</select>
          <label class="toggle-field"><input type="checkbox" name="incident" checked/><span class="toggle" aria-hidden="true"></span><span class="toggle-text">Add a test incident, severity</span></label>
          <select name="severity" aria-label="Severity">${sevOptions}</select>
        </div>
        <div class="save-bar hack-save"><span class="muted save-note">${state.demoBusy ? escapeHtml(state.demoBusy) : "Test incidents are labelled Test and never send an SMS or call."}</span><button class="button button-primary" type="submit" ${busy}>${icon("plus", 15)} Upload test clip</button></div>
      </form></section>`;
    const library = `<section class="panel settings-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("layers", 17)}</span><div><h2>Test clips</h2><p>${groups.length} uploaded. Reuse one on any camera or as another incident.</p></div></div>
      ${groups.length ? `<div class="hack-library">${groups.map((g) => `<article class="hack-clip"><video src="${escapeHtml(g.raw)}" ${g.poster ? `poster="${escapeHtml(g.poster)}"` : ""} muted playsinline preload="metadata" loop onmouseenter="this.play().catch(()=>{})" onmouseleave="this.pause()"></video>
          <div class="hack-clip-body"><strong>${escapeHtml(g.base.replace(/-\d{8,}$/, "").replace(/-/g, " "))}</strong><small>${g.ai ? "Camera + AI vision" : "Camera only"}</small>
          <div class="hack-clip-actions"><select aria-label="Camera for ${escapeHtml(g.base)}" data-demo-camera="${escapeHtml(g.base)}">${camOptions}</select><button class="button button-table" data-action="demo-feed" data-base="${escapeHtml(g.base)}" ${busy}>Play on camera</button><button class="button button-table" data-action="demo-incident" data-base="${escapeHtml(g.base)}" ${busy}>Add incident</button><button class="icon-button" data-action="demo-delete" data-base="${escapeHtml(g.base)}" aria-label="Delete ${escapeHtml(g.base)}" title="Delete" ${busy}>${icon("trash", 15)}</button></div></div></article>`).join("")}</div>` : `<p class="muted">No test clips yet. Upload one above.</p>`}</section>`;
    const cleanup = `<section class="panel settings-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("refresh", 17)}</span><div><h2>Reset the demo</h2><p>Undo what this tab added.</p></div></div>
      <div class="hack-reset">
        <div><strong>${tests.length} test incident${tests.length === 1 ? "" : "s"}</strong><small>Shown in Incident logs with a Test label.</small></div><button class="button button-secondary" data-action="demo-clear-incidents" ${tests.length ? busy : "disabled"}>${icon("trash", 14)} Remove test incidents</button>
        <div><strong>${feeds.length} camera${feeds.length === 1 ? "" : "s"} playing a test clip</strong><small>${feeds.map((c) => escapeHtml(c.id)).join(", ") || "None"}</small></div><button class="button button-secondary" data-action="demo-clear-feeds" ${feeds.length ? busy : "disabled"}>${icon("close", 14)} Stop test feeds</button>
      </div></section>`;
    const s = state.alertSettings || {};
    const twilioCard = `<section class="panel settings-card hack-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("bell", 17)}</span><div><h2>Test the Twilio alerts</h2><p>For demos: send a sample alert text or a test call to a phone in the room, to show how responders are reached. ${s.twilio_from_number ? `Sent from ${escapeHtml(s.twilio_from_number)}.` : ""}</p></div></div>
      ${twilioTestRow(s)}</section>`;
    const phones = demoPhoneSlots();
    const lastRun = (state.demoRuns || [])[0];
    const radiusKm = Number(state.alertSettings?.responder_radius_km) || 15;   // the alert skips responders beyond this
    const rank = (state.demoRank || []).map((r, i) => `<li class="demo-run"><div><strong>${i + 1}. ${escapeHtml(r.name)}</strong><small>${escapeHtml(r.hotline || r.sms_number || "")} · ${r.straight_km.toFixed(1)} km away${r.by_road ? ` · ${r.distance_km.toFixed(1)} km by road, ${Math.round(r.duration_min)} min` : " · road distance not computed"}</small></div>${r.distance_km > radiusKm ? `<span class="pill pill-warn">Too far: ${radiusKm} km limit</span>` : i === 0 ? `<span class="pill pill-ok">Alerted first</span>` : "<span></span>"}<span></span></li>`).join("");
    const sends = (state.demoSends || []).map((n) => `<li class="demo-run"><div><strong>${n.channel === "sms" ? "SMS" : "Call"} to ${escapeHtml(n.recipient_name || "")}</strong><small>${escapeHtml(n.to_number || "no number")} · ${escapeHtml(new Date(n.created_at).toLocaleTimeString())}${n.error ? ` · ${escapeHtml(n.error)}` : ""}</small></div><span class="pill ${n.status === "failed" ? "pill-bad" : n.status === "skipped" ? "pill-warn" : "pill-ok"}">${escapeHtml(n.status)}</span><span></span></li>`).join("");
    const phoneCard = `<section class="panel settings-card hack-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("users", 17)}</span><div><h2>Demo phones (nearest responder test)</h2><p>Three phones in the room play responders. Each AI run places Phone 1, 2 and 3 at 1, 2 and 3 km from the demo camera, then the system's nearest-responder check ranks them. When the AI detects the crash, the nearest one (Phone 1) gets the alert text and an automated call. Demo phones are only ever reached by demo cameras, never by real ones.</p></div></div>
      <form id="demo-phones-form" class="ops-form">
        <div class="form-columns">${phones.map((p, i) => `<label class="form-field"><span class="field-label">Phone ${i + 1} · ${i + 1} km</span><input name="phone${i + 1}" type="tel" inputmode="tel" value="${escapeHtml(p?.active ? p.hotline || "" : "")}" placeholder="+639171234567"/></label>`).join("")}</div>
        <div class="save-bar hack-save"><span class="muted save-note">Leave a phone empty to switch it off. A Twilio trial account only reaches numbers verified in Twilio. Alerts must be on (Settings › Emergency alerts).</span><button class="button button-primary" type="submit" ${busy}>${icon("check", 15)} Save phones</button></div>
      </form>
      ${lastRun ? `<p class="muted">Latest run: <strong>${escapeHtml(lastRun.title)}</strong> on ${escapeHtml(lastRun.camera_id)}</p>${rank ? `<ul class="demo-runs">${rank}</ul>` : `<p class="muted">No demo phone in range of this run's camera.</p>`}${sends ? `<ul class="demo-runs">${sends}</ul>` : `<p class="muted">Nothing sent yet: the text and call go out when the AI detects the crash.</p>`}` : `<p class="muted">Start an AI run to rank the phones.</p>`}</section>`;
    const pitchCam = getCamera(PITCH.camera);
    const pitchCard = `<section class="panel settings-card hack-card pitch-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("play", 17)}</span><div><h2>Pitch day</h2><p>One button for the stage. Opens full screen with ${escapeHtml(PITCH.camera)} live and its AI view, then switches to a recorded crash: a car hits a motorcyclist. The crash shows at 0:25: the incident is filed, and the nearest demo phone gets the alert text and call. The feed stops at 0:35. The crash and its AI view were recorded from the real detector (rated Critical), so the result is the same every time.</p></div></div>
      <div class="save-bar hack-save"><span class="muted save-note">${!pitchCam ? `${escapeHtml(PITCH.camera)} is not in the camera list.` : demoPhoneSlots().some((p) => p?.active) ? "Uses the demo phones below. Press Esc to close." : "Save the demo phones below first, or the alert goes to the test numbers."}</span><button type="button" class="button button-primary" data-action="pitch-day" ${pitchCam && !state.demoBusy ? "" : "disabled"}>${icon("play", 15)} Start pitch day</button></div></section>`;
    return `<div class="settings-grid hack-settings">${pitchCard}${aiRun}${phoneCard}${twilioCard}${upload}${library}${cleanup}</div>`;
  }

  // The first frame worth showing, as a JPEG, for the incident's snapshot and the clip's poster.
  function posterFrom(file) {
    return new Promise((resolve) => {
      const video = Object.assign(document.createElement("video"), { muted: true, playsInline: true, preload: "auto", src: URL.createObjectURL(file) });
      const done = (blob) => { URL.revokeObjectURL(video.src); resolve(blob); };
      video.addEventListener("loadeddata", () => { video.currentTime = Math.min(1, (video.duration || 2) / 2); }, { once: true });
      video.addEventListener("seeked", () => {
        const canvas = Object.assign(document.createElement("canvas"), { width: video.videoWidth, height: video.videoHeight });
        canvas.getContext("2d").drawImage(video, 0, 0);
        canvas.toBlob((blob) => done(blob), "image/jpeg", 0.85);
      }, { once: true });
      video.addEventListener("error", () => done(null), { once: true });
      setTimeout(() => done(null), 8000);
    });
  }
  // Demo phones are responders named "Demo Phone 1..3" with source "demo" (see nearest_responders): slot i -> row or null
  function demoPhoneSlots() {
    return [1, 2, 3].map((n) => (state.demoPhones || []).find((r) => r.name === `Demo Phone ${n}`) || null);
  }
  // Phone n sits n km from the spot, the three spread around it (north-east, south-east, west) so the Pitch day map shows
  // them on all sides; the 1 / 2 / 3 km gaps keep the road ranking in that order on ordinary streets
  const KM_PER_DEG_LAT = 111.32, DEMO_BEARINGS = [40, 160, 280];
  async function placeDemoPhones(spot) {
    const kmPerDegLng = KM_PER_DEG_LAT * Math.cos(spot.lat * Math.PI / 180);
    for (const [i, p] of demoPhoneSlots().entries()) {
      const b = DEMO_BEARINGS[i] * Math.PI / 180, km = i + 1;
      if (p?.active) await window.ACCISENSE_DATA.write("PATCH", "responders", `?id=eq.${p.id}`, { lat: spot.lat + km * Math.cos(b) / KM_PER_DEG_LAT, lng: spot.lng + km * Math.sin(b) / kmPerDegLng, updated_at: new Date().toISOString() }, "return=minimal");
    }
  }
  // ===== Pitch day (Settings > Hackathon): a fixed 35 s demo for the stage =====
  // 0 s: PITCH.camera's live feed and live AI view. At alertAt - detectAt the recorded crash takes over (test_video_4: a car hits a
  // motorcyclist; its AI view recorded from the real detector, which flags the crash detectAt s in and rates it CRITICAL), so the crash
  // shows at alertAt. Then a test incident is filed on a temporary DEMO-PITCH camera at the same spot and the alert is
  // requested: the real nearest-responder check picks the nearest demo phone, which is texted and called. Stops at endAt.
  // Own players and its own element on <body>: page re-renders (stopStreams) never touch it.
  const PITCH = { camera: "CAM-010", raw: "src/assets/demo/pitch-cam.mp4", ai: "src/assets/demo/pitch-ai.mp4", poster: "src/assets/demo/pitch.jpg",
                  detectAt: 7.84, alertAt: 25, endAt: 35,
                  rec: { id: "CAM-IN-01", name: "Highway camera, India", note: "Recorded" } };   // the second feed: test_video_4, filmed in India
  let pitch = null;
  const pitchClock = (t) => `0:${String(Math.min(Math.floor(t), PITCH.endAt)).padStart(2, "0")}`;
  function pitchLog(text, tone = "") {
    if (!pitch) return;
    const li = Object.assign(document.createElement("li"), { className: tone });
    li.innerHTML = `<time>${pitchClock(pitch.now || 0)}</time><span>${escapeHtml(text)}</span>`;
    $(".pitch-log", pitch.el).append(li);
  }
  function pitchPlay(video, url) {
    if (streamKind(url) !== "hls") { video.src = url; video.play().catch(() => {}); return; }
    loadHls().then((Hls) => {
      if (!pitch || !video.isConnected) return;
      if (!Hls?.isSupported()) { video.src = url; video.play().catch(() => {}); return; }
      const player = new Hls({ lowLatencyMode: true, liveSyncDuration: 1, liveMaxLatencyDuration: 10, maxLiveSyncPlaybackRate: 1.5 });
      pitch.players.push(player);
      player.loadSource(url); player.attachMedia(video); video.play().catch(() => {});
    }).catch(() => {});
  }
  async function pitchSetup(cam) {
    // the temporary camera the incident belongs to: CAM-010's spot, never streamed (the scanner leaves it alone)
    await window.ACCISENSE_DATA.write("POST", "cameras", "", { id: pitch.cameraId, name: `Demo: Pitch day (${PITCH.rec.name})`, location: cam.location || null,
      location_description: cam.locationDescription || null, lat: cam.lat, lng: cam.lng, x: cam.x, y: cam.y, status: "maintenance", stream_url: null }, "return=minimal,resolution=ignore-duplicates");   // a retry after a lost response must not fail on the row the first try made
    if (!demoPhoneSlots().some((p) => p?.active)) { pitchLog("No demo phones saved: the alert goes to the test numbers", "warn"); return; }
    await placeDemoPhones(cam);
    await window.ACCISENSE_DATA.alerts({ action: "routes", camera_ids: [pitch.cameraId] }).catch(() => {});
    if (pitch) pitch.rank = await window.ACCISENSE_DATA.nearestResponders(pitch.cameraId, 3).catch(() => []);   // what the calling card shows
  }
  // Calling card over the panes: 1 accident detected, contacting; 2 the 3 nearest phones compared by distance (the same
  // nearest_responders ranking the alert uses); 3 "Calling" on the phone the alert function really picked, shown once its
  // Twilio call was placed, so the phone rings while the card says so.
  const pitchWait = (ms) => new Promise((ok) => setTimeout(ok, ms));
  // The card's map: crash spot with a radar sweep, a line out to each phone as it is compared, the triangle between the
  // phones, then the chosen line turns green. Positions are the real ones from the database. Shows nothing without Leaflet.
  function pitchMap(host, spot, rank) {
    const L = window.L, pts = rank.filter((r) => r.lat != null && r.lng != null);
    if (!L || spot?.lat == null || spot?.lng == null || !pts.length) return null;
    host.hidden = false;
    const map = L.map(host, { zoomControl: false, dragging: false, scrollWheelZoom: false, doubleClickZoom: false, boxZoom: false, keyboard: false, touchZoom: false });
    map.attributionControl.setPrefix(false);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>' }).addTo(map);
    const at = [spot.lat, spot.lng], ll = pts.map((r) => [r.lat, r.lng]);
    map.fitBounds(L.latLngBounds([at, ...ll]), { padding: [34, 34] });
    const far = ll.reduce((a, b) => (map.distance(at, b) > map.distance(at, a) ? b : a));
    const px = Math.round(map.latLngToLayerPoint(at).distanceTo(map.latLngToLayerPoint(far)) * 1.1);
    L.circle(at, { radius: map.distance(at, far) * 1.1, className: "pc-range", interactive: false }).addTo(map);
    L.marker(at, { icon: L.divIcon({ className: "", html: `<span class="pc-sweep" style="width:${2 * px}px;height:${2 * px}px"></span>`, iconSize: [2 * px, 2 * px], iconAnchor: [px, px] }), interactive: false, keyboard: false }).addTo(map);
    L.marker(at, { icon: L.divIcon({ className: "", html: '<span class="pc-crash"><i></i><i></i></span>', iconSize: [18, 18], iconAnchor: [9, 9] }), interactive: false, keyboard: false, zIndexOffset: 500 }).addTo(map);
    const dist = (r) => r.by_road ? `${r.distance_km.toFixed(1)} km` : `${r.straight_km.toFixed(1)} km`;
    const items = pts.map((r, i) => {
      const line = L.polyline([at, [r.lat, r.lng]], { className: "pc-line", interactive: false });
      const dot = L.marker([r.lat, r.lng], { icon: L.divIcon({ className: "", html: `<span class="pc-phone">${icon("phone", 12)}</span>`, iconSize: [26, 26], iconAnchor: [13, 13] }), interactive: false, keyboard: false })
        .bindTooltip(`${escapeHtml(r.name)} · ${dist(r)}`, { permanent: true, direction: "top", offset: [0, -14], className: "pc-tip" });
      setTimeout(() => { if (host.isConnected) { line.addTo(map); dot.addTo(map); } }, i * 450);
      return { name: r.name, line, dot };
    });
    if (ll.length > 2) setTimeout(() => { if (host.isConnected) L.polygon(ll, { className: "pc-tri", interactive: false }).addTo(map).bringToBack(); }, ll.length * 450);
    return {
      pick(name) {
        for (const it of items) {
          const cls = it.name === name ? "is-pick" : "is-out";
          [it.line.getElement(), it.dot.getElement(), it.dot.getTooltip()?.getElement()].forEach((el) => el?.classList.add(cls));
          if (it.name === name) it.line.bringToFront();
        }
      }
    };
  }
  function pitchCall(spot) {
    const card = Object.assign(document.createElement("div"), { className: "pitch-call" });
    card.dataset.stage = "detect";
    card.innerHTML = `<div class="pitch-call-box" role="status" aria-live="assertive"><span class="pitch-call-ring">${icon("phone", 28)}</span><div class="pitch-call-text"><strong class="pitch-call-title">Accident detected</strong><span class="pitch-call-sub">Contacting the nearest responder…</span></div><div class="pitch-call-map" hidden></div><ol class="pitch-call-phones"></ol></div>`;
    $(".pitch-panes", pitch.el).append(card);
    const set = (stage, title, sub) => { card.dataset.stage = stage; $(".pitch-call-title", card).textContent = title; $(".pitch-call-sub", card).textContent = sub; };
    const dist = (r) => r.by_road ? `${r.distance_km.toFixed(1)} km by road` : `${r.straight_km.toFixed(1)} km away`;
    let rank = [], map = null;
    const ranked = (async () => {
      await pitchWait(1500);
      rank = (pitch?.rank?.length ? pitch.rank : demoPhoneSlots().map((p, i) => p?.active && { ...p, straight_km: i + 1 }).filter(Boolean)).slice(0, 3);
      if (!rank.length) return;
      set("rank", "Finding the nearest phone", `Triangulating ${rank.length} responders by road distance`);
      $(".pitch-call-phones", card).innerHTML = rank.map((r, i) => `<li style="--i:${i}"><span class="pitch-call-phone">${icon("phone", 16)}</span><b>${escapeHtml(r.name)}</b><small>${escapeHtml(dist(r))}</small></li>`).join("");
      try { map = pitchMap($(".pitch-call-map", card), spot, rank); } catch { map = null; }   // a map problem must never stop the call card
      await pitchWait((map ? 1500 : 900) + rank.length * 450);
    })();
    const pick = (name) => { $$(".pitch-call-phones li", card).forEach((li, i) => li.classList.add(rank[i]?.name === name ? "is-pick" : "is-out")); map?.pick(name); };
    return {
      async done(r) {
        await ranked;
        if (!card.isConnected) return;
        pick(r.responder);
        const hit = rank.find((x) => x.name === r.responder), tail = String(hit?.hotline || "").slice(-4);
        if (!r.responder) set("failed", "No responder in range", "The alert went to the test numbers");
        else if (r.called?.ok) set("calling", `Calling ${r.responder}`, `${tail ? `•••• ${tail} · ` : ""}${hit ? `${dist(hit)} · ` : ""}ringing now`);
        else if (r.called) set("failed", `Call to ${r.responder} failed`, r.called.error || "Twilio did not place the call");
        else set("sent", `Alert sent to ${r.responder}`, (r.results || []).some((x) => x.ok) ? "Text message sent" : "No call for this alert");
      },
      async failed(message) { await ranked; if (card.isConnected) set("failed", "Alert not sent", message); }
    };
  }
  async function pitchFile() {
    const at = new Date(), pad = (n) => String(n).padStart(2, "0"), abs = (path) => new URL(path, location.href).href;
    const cam = getCamera(PITCH.camera) || {};
    pitchLog("Accident detected: car hits a motorcyclist, severity CRITICAL", "bad");
    const call = pitchCall(cam);
    try {
      if (!(await pitch.setup)) { pitchLog("Retrying setup"); await pitchSetup(cam); }   // a network blip at 0:00 must not cost the alert
      const id = `TEST-PITCH-${pitch.stamp}`;
      await window.ACCISENSE_DATA.write("POST", "incidents", "", {
        id, is_test: true, date: localDateKey(at), time: `${pad(at.getHours() % 12 || 12)}:${pad(at.getMinutes())} ${at.getHours() < 12 ? "AM" : "PM"}`,
        severity: "High", type: "collision with a motorcycle or bicycle", kind: "collision", vru: true, description: "Pitch day demo (Settings › Hackathon): recorded crash, recorded AI result.",
        camera_id: pitch.cameraId, location: PITCH.rec.name, location_description: `${PITCH.rec.id}, recorded footage (demo alert routed from ${cam.location || PITCH.camera})`,
        footage_ref: abs(PITCH.poster), clip_ref: abs(PITCH.raw), clip_ai_ref: abs(PITCH.ai), source: `hackathon:pitch:${pitch.stamp}`, t_event: PITCH.detectAt,
        confidence: 0.53, detector_severity: "CRITICAL", final_severity: "CRITICAL", impact_level: "CRITICAL", final_medical: "IMMEDIATE",
        final_medical_why: "motorcycle or bicycle rider involved (unprotected)", final_confidence: 0.53, vehicles_involved: 2, debris: false
      }, "return=minimal");
      pitchLog(`Incident ${id} filed`);
      const r = await window.ACCISENSE_DATA.alerts({ action: "auto", incident_id: id, request_key: crypto.randomUUID() });
      pitchLog(`Nearest responder: ${r.responder || "none in range"}`);
      for (const x of r.results || []) pitchLog(x.ok ? "Alert text sent" : `Text not sent: ${x.error || "failed"}`, x.ok ? "ok" : "bad");
      if (r.called) pitchLog(r.called.ok ? `Calling ${r.responder}` : `Call failed: ${r.called.error || "failed"}`, r.called.ok ? "ok" : "bad");
      call.done(r);
    } catch (error) {
      pitchLog(`Alert not sent: ${error.message}`, "bad");
      call.failed(error.message);
    }
  }
  function pitchStart() {
    if (pitch) return;
    const cam = getCamera(PITCH.camera);
    if (!cam) return showToast(`${PITCH.camera} is not in the camera list`);
    const now = new Date(), pad = (n) => String(n).padStart(2, "0");
    const stamp = `${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const el = Object.assign(document.createElement("div"), { className: "pitch" });
    el.setAttribute("role", "dialog"); el.setAttribute("aria-modal", "true"); el.setAttribute("aria-label", "Pitch day demo");
    const pane = (label, cls) => `<figure class="pitch-pane"><video class="${cls}-live" muted playsinline crossorigin="anonymous"></video><video class="${cls}-rec" muted playsinline preload="auto" hidden></video><figcaption><span class="pitch-cam-id">${escapeHtml(PITCH.camera)}</span> · ${label}</figcaption></figure>`;
    el.innerHTML = `<header class="pitch-head"><div><strong>AcciSense</strong><span class="pitch-cam-name">${escapeHtml(PITCH.camera)} · ${escapeHtml(cam.name)}</span></div><span class="pitch-live">Live</span><time class="pitch-clock">0:00</time><button type="button" class="pitch-close" aria-label="Close the pitch demo">${icon("close", 18)}</button></header>
      <div class="pitch-panes">${pane("Camera", "cam")}${pane("AI vision", "ai")}<div class="pitch-end" hidden><strong>Feed ended</strong><span>The incident and the alerts are in Incident logs.</span></div></div>
      <ol class="pitch-log" aria-live="polite"></ol>`;
    document.body.append(el);
    pitch = { el, stamp, cameraId: `DEMO-PITCH-${stamp}`, players: [], now: 0, switched: false, filed: false, ended: false };
    const [camLive, camRec, aiLive, aiRec] = ["cam-live", "cam-rec", "ai-live", "ai-rec"].map((c) => $(`.${c}`, el));
    camRec.src = PITCH.raw; aiRec.src = PITCH.ai;   // loaded now, so the switch is instant
    if (cam.streamUrl) pitchPlay(camLive, cam.streamUrl);
    if (cam.streamAiUrl) pitchPlay(aiLive, cam.streamAiUrl);
    pitchLog(`${PITCH.camera} live, AI scanning`);
    pitch.setup = pitchSetup(cam).then(() => true, (error) => { pitchLog(`Setup problem: ${error.message}`, "bad"); return false; });
    $(".pitch-close", el).addEventListener("click", pitchClose);
    const t0 = performance.now(), switchAt = PITCH.alertAt - PITCH.detectAt;
    const tick = () => {
      if (!pitch || pitch.el !== el) return;
      // after the switch the clip's own time drives the clock, so a slow network never moves the crash off 0:25
      pitch.now = pitch.switched ? switchAt + camRec.currentTime : (performance.now() - t0) / 1000;
      $(".pitch-clock", el).textContent = pitchClock(pitch.now);
      if (!pitch.switched && pitch.now >= switchAt) {
        pitch.switched = true;
        pitch.players.forEach((player) => player.destroy()); pitch.players = [];
        [camLive, aiLive].forEach((v) => { v.pause(); v.hidden = true; });
        [camRec, aiRec].forEach((v) => { v.hidden = false; v.currentTime = 0; v.play().catch(() => {}); });
        // show the camera change: new id, name and a Recorded badge, plus a short flash on both panes
        $(".pitch-cam-name", el).textContent = `${PITCH.rec.id} · ${PITCH.rec.name}`;
        $$(".pitch-cam-id", el).forEach((span) => { span.textContent = PITCH.rec.id; });
        Object.assign($(".pitch-live", el), { textContent: PITCH.rec.note }).classList.add("is-rec");
        $$(".pitch-pane", el).forEach((pane) => pane.classList.add("is-switch"));
        pitchLog(`Switched to ${PITCH.rec.id}: ${PITCH.rec.name}, AI scanning`);
      }
      if (pitch.switched && !pitch.filed && camRec.currentTime >= PITCH.detectAt) { pitch.filed = true; pitchFile(); }
      if (pitch.switched && camRec.currentTime >= PITCH.detectAt + PITCH.endAt - PITCH.alertAt) return pitchEnd();
      pitch.raf = requestAnimationFrame(tick);
    };
    pitch.raf = requestAnimationFrame(tick);
  }
  function pitchEnd() {
    if (!pitch || pitch.ended) return;
    pitch.ended = true;
    $$("video", pitch.el).forEach((v) => v.pause());
    $(".pitch-end", pitch.el).hidden = false;
    $(".pitch-live", pitch.el).textContent = "Ended";
    pitchLog("Camera stopped");
    window.ACCISENSE_DATA.write("PATCH", "cameras", `?id=eq.${encodeURIComponent(pitch.cameraId)}`, { status: "offline" }, "return=minimal").catch(() => {});
  }
  function pitchClose() {
    if (!pitch) return;
    cancelAnimationFrame(pitch.raf);
    if (!pitch.ended) window.ACCISENSE_DATA.write("PATCH", "cameras", `?id=eq.${encodeURIComponent(pitch.cameraId)}`, { status: "offline" }, "return=minimal").catch(() => {});
    pitch.players.forEach((player) => player.destroy());
    pitch.el.remove();
    pitch = null;
    lastDataSignature = ""; loadLiveData(); loadDemoClips();
  }
  document.addEventListener("keydown", (event) => { if (event.key === "Escape" && pitch) pitchClose(); });
  async function demoTask(label, work, okTitle) {
    state.demoBusy = label; renderPage();
    let failure = null;
    try { await work(); } catch (error) { failure = error; }
    state.demoBusy = null;
    lastDataSignature = "";
    await Promise.all([loadLiveData(), loadDemoClips()]);
    showToast(failure ? "Not done" : okTitle, failure?.message || "");
  }
  async function playDemoOnCamera(group, cameraId) {
    await window.ACCISENSE_DATA.write("PATCH", "cameras", `?id=eq.${encodeURIComponent(cameraId)}`, { stream_url: group.raw, stream_ai_url: group.ai || null, status: "live" });
  }
  async function addDemoIncident(group, cameraId, severity, title) {
    const camera = getCamera(cameraId) || {};
    const now = new Date(), pad = (n) => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    await window.ACCISENSE_DATA.write("POST", "incidents", "", {
      id: `TEST-${stamp}`, is_test: true, date: localDateKey(now), time: `${pad(now.getHours() % 12 || 12)}:${pad(now.getMinutes())} ${now.getHours() < 12 ? "AM" : "PM"}`,
      severity, type: title || "Test clip", description: "Test clip added in Settings › Hackathon for a demo.",
      camera_id: cameraId, location: camera.location || null, location_description: camera.locationDescription || null,
      footage_ref: group.poster || null, clip_ref: group.raw, clip_ai_ref: group.ai || null, source: `hackathon:${group.base}:${stamp}`, t_event: 0
    }, "return=minimal");
  }

  function settingsPage() {
    const tabs = ["General", "Emergency alerts", "Notifications", "Users", "Integrations", "Appearance", ...(isLive() && can("admin") ? ["Hackathon"] : [])];
    const glyphs = { General: "settings", "Emergency alerts": "alert", Notifications: "bell", Users: "users", Integrations: "layers", Appearance: "sun", Hackathon: "play" };
    const changed = shownSettingsTab !== state.settingsTab;
    shownSettingsTab = state.settingsTab;
    return `${pageHeading("Settings")}<div class="settings-tabs segmented pill-tabs" data-seg="settings-tab" role="tablist" aria-label="Settings sections"><span class="seg-indicator" aria-hidden="true"></span><span class="seg-hover" aria-hidden="true"></span>${tabs.map((tab) => `<button role="tab" aria-selected="${state.settingsTab === tab}" class="${state.settingsTab === tab ? "selected" : ""}" data-action="settings-tab" data-tab="${tab}">${icon(glyphs[tab], 15)}${tab}</button>`).join("")}</div><div class="settings-content ${changed ? "tab-in" : ""}">${settingsContent()}</div>`;
  }

  function renderPage() {
    const content = $("#page-content");
    if (!content) return;
    content.classList.remove("page-in");
    stopStreams();
    content.innerHTML = state.page === "dashboard" ? dashboardPage() : state.page === "footage" ? footagePage() : state.page === "maps" ? mapsPage() : state.page === "logs" ? logsPage() : state.page === "system" ? systemPage() : state.page === "training" ? trainingPage() : settingsPage();
    if (state.page === "logs") renderLogTable();
    if (state.page === "maps") initMap();
    else { if (leafletMap) { leafletMap.remove(); leafletMap = null; nearestLine = null; } stopWatchingLocation(); }
    if (state.page === "footage") {
      const video = $("#camera-video");
      video?.addEventListener("loadedmetadata", () => syncFootageControls());
      video?.addEventListener("timeupdate", () => syncFootageControls());
      video?.addEventListener("play", () => { state.footagePlaying = true; syncFootageControls(); });
      video?.addEventListener("pause", () => { state.footagePlaying = false; syncFootageControls(); });
      syncFootageControls();
      streamCommand("connect", { videoElement: video, mode: state.footageLive ? "live" : "recordings", range: state.footageRange });
    }
    if (isLive()) attachStreams();
    if (state.page === "footage") { applyZoom(); syncRecordButton(); }
    if (state.page === "footage") startPings(); else stopPings();
    if (state.page === "system" || state.page === "footage") startStats(); else stopStats();
    clearTimeout(aiStartTimer);   // a camera's AI vision is starting: look again in 5 s, so it shows as soon as it is up
    if (state.cameras.some(aiStarting)) aiStartTimer = setTimeout(pollAiStart, 5000);   // footage shows the camera's scanner usage
    if (state.page === "training") { if (!training.loaded && !training.loading) loadTrainingItems(); attachTrainingClip(); }
    if (state.page === "settings") applyResponderFilter();
    placeSegments();
    document.body.dataset.theme = state.theme;
    document.body.classList.toggle("compact-mode", state.settings.compactMode);
    applyBodyPrefs();
    window.AcciSenseSelects?.enhance(content);   // after the body classes: it only runs with the new interface on
  }

  // The selected pill slides from where it was (the tabs are redrawn, so the old place is remembered by group).
  const segPlaces = {};
  function placeSegments() {
    $$("#page-content .pill-tabs").forEach((group) => {
      const pill = $(".seg-indicator", group);
      const selected = $("button.selected", group);
      if (!pill || !selected) return;
      const to = { x: selected.offsetLeft, w: selected.offsetWidth, h: selected.offsetHeight, y: selected.offsetTop };
      Object.assign(pill.style, { width: `${to.w}px`, height: `${to.h}px`, transform: `translate(${to.x}px, ${to.y}px)`, opacity: "1" });
      const from = segPlaces[group.dataset.seg];
      segPlaces[group.dataset.seg] = to;
      if (from && (from.x !== to.x || from.w !== to.w) && !reducedMotion()) {
        pill.animate([{ transform: `translate(${from.x}px, ${from.y}px)`, width: `${from.w}px` }, { transform: `translate(${to.x}px, ${to.y}px)`, width: `${to.w}px` }], { duration: 380, easing: "cubic-bezier(.2, .7, .2, 1)" });
      }
    });
  }
  // A soft highlight follows the pointer from tab to tab.
  document.addEventListener("pointerover", (event) => {
    const button = event.target.closest?.(".pill-tabs button");
    if (!button) return;
    const hover = $(".seg-hover", button.parentElement);
    if (!hover) return;
    const first = hover.style.opacity !== "1";
    hover.classList.toggle("instant", first);
    Object.assign(hover.style, { width: `${button.offsetWidth}px`, height: `${button.offsetHeight}px`, transform: `translate(${button.offsetLeft}px, ${button.offsetTop}px)`, opacity: button.classList.contains("selected") ? "0" : "1" });
  });
  document.addEventListener("pointerout", (event) => {
    const group = event.target.closest?.(".pill-tabs");
    if (group && !group.contains(event.relatedTarget)) { const hover = $(".seg-hover", group); if (hover) hover.style.opacity = "0"; }
  });

  // The sidebar is built once and then only updated, so its indicator can slide between pages.
  function renderApp() {
    if (window.ACCISENSE_DATA?.enabled && !state.staff) { if (state.gate !== "set-password" && state.gate !== "no-access") state.gate = "login"; renderGate(); return; }
    const main = $("#app .main-area");
    const inner = `${topbar()}<main class="page-content" id="page-content" tabindex="-1"></main>`;
    if (main && $("#sidebar")) { main.innerHTML = inner; syncSidebar(); }
    else { $("#app").innerHTML = `<div class="app-shell">${sidebar()}<div class="main-area">${inner}</div></div>`; placeNavIndicator(false); }
    renderPage();
    renderOverlay();
  }

  function syncSidebar() {
    const bar = $("#sidebar");
    $$(".nav-link", bar).forEach((link) => {
      const on = link.dataset.page === state.page;
      link.classList.toggle("active", on);
      if (on) link.setAttribute("aria-current", "page"); else link.removeAttribute("aria-current");
    });
    const count = $(".nav-count", bar), logsLink = $('.nav-link[data-page="logs"]', bar);
    if (count) count.remove();
    if (logsLink) logsLink.insertAdjacentHTML("beforeend", navCount());
    syncThemeSwitch();
    bar.classList.remove("mobile-open");   // a full re-render used to close the mobile menu
    placeNavIndicator(!reducedMotion());
  }

  // One ink pill under the active link; it moves with a transform instead of each link swapping its own background.
  function placeNavIndicator(animate) {
    const pill = $("#sidebar .nav-indicator");
    const active = $("#sidebar .nav-link.active");
    if (!pill) return;
    pill.classList.toggle("instant", !animate);
    pill.style.opacity = active ? "1" : "0";
    if (!active) return;
    pill.style.transform = `translate(${active.offsetLeft}px, ${active.offsetTop}px)`;
    pill.style.width = `${active.offsetWidth}px`;
    pill.style.height = `${active.offsetHeight}px`;
  }
  addEventListener("resize", () => placeNavIndicator(false));

  const TOAST_MS = 2000;
  function showToast(title, message = "") {
    const host = $("#toast-region");
    if (!host) return;
    host.innerHTML = `<div class="toast" style="--toast-ms:${TOAST_MS}ms"><span class="toast-check">${icon("check", 16)}</span><span><strong>${escapeHtml(title)}</strong>${message ? `<small>${escapeHtml(message)}</small>` : ""}</span><button class="icon-button tiny" data-action="dismiss-toast" aria-label="Dismiss notification">${icon("close", 14)}</button><i class="toast-timer" aria-hidden="true"></i></div>`;
    clearTimeout(state.toastTimer);
    const toast = $(".toast", host), close = () => { if (toast.isConnected) toast.remove(); };
    // the bar's animation is the clock, so hovering (which pauses it) keeps the message up; reduced motion uses a timer
    if (reducedMotion()) state.toastTimer = setTimeout(close, TOAST_MS);
    else $(".toast-timer", toast).addEventListener("animationend", close, { once: true });
  }

  function holdPageScroll() {
    if (!lenis) return;
    if (state.drawerIncidentId || (state.modal && !["notifications", "profile", "map-filters"].includes(state.modal))) lenis.stop(); else lenis.start();
  }

  function renderOverlay() {
    const root = $("#overlay-root");
    if (!root) return;
    hlsPlayers = hlsPlayers.filter((player) => { if (player.media && root.contains(player.media)) { player.destroy(); return false; } return true; });
    root.innerHTML = `<div id="toast-region" class="toast-region"></div>${state.drawerIncidentId ? drawerMarkup(state.drawerIncidentId) : ""}${state.modal && state.modal !== "notifications" && state.modal !== "profile" && state.modal !== "map-filters" ? modalMarkup() : ""}`;
    if (isLive()) $$(".incident-drawer .stream-surface[data-stream]", root).forEach((surface) => playStream(surface, surface.dataset.stream));
    if ($("#cam-place-map", root)) initPlacePicker();
    holdPageScroll();
  }

  const MEDICAL_CLASS = { IMMEDIATE: "high", URGENT: "moderate", CHECK: "low" };
  const titleCase = (value) => String(value || "").toLowerCase().replace(/^./, (c) => c.toUpperCase());
  function detailRow(glyph, label, value, note = "") {
    if (value === null || value === undefined || value === "") return "";
    return `<div class="detail-row"><span>${icon(glyph, 15)} ${escapeHtml(label)}</span><strong>${escapeHtml(value)}${note ? ` <small>${escapeHtml(note)}</small>` : ""}</strong></div>`;
  }
  // Notes the detector wrote around this alert (same source, within 10 s): why it fired, what it rejected or merged nearby.
  function incidentEvents(d) {
    if (!d?.source || d.tEvent == null) return [];
    return state.events.filter((e) => e.source === d.source && e.t != null && Math.abs(e.t - d.tEvent) <= 10).sort((a, b) => a.t - b.t);
  }
  function snapshotFigure(incident) {
    return `<figure class="detection-snapshot"><a href="${escapeHtml(incident.snapshotUrl)}" target="_blank" rel="noopener"><img src="${escapeHtml(incident.snapshotUrl)}" alt="Detector snapshot of ${escapeHtml(incident.id)}, crash area boxed in red" loading="lazy"/></a><figcaption>Snapshot at the moment of the alert</figcaption></figure>`;
  }
  function medicalBox(incident) {
    const d = incident.detection;
    if (!d?.medical) return "";
    return `<div class="drawer-status-box medical-box"><span>Medical priority${d.medicalWhy ? `<small>${escapeHtml(d.medicalWhy)}</small>` : ""}</span><span class="severity-pill severity-${MEDICAL_CLASS[d.medical] || "low"}"><i></i>${escapeHtml(titleCase(d.medical))}</span></div>`;
  }
  // Crash clips come as the plain camera picture and, for newer alerts, as the AI saw it (boxes, labels, banner).
  const clipSrc = (incident) => (state.clipView === "ai" && incident.clipAiUrl ? incident.clipAiUrl : incident.clipUrl);
  const clipData = (incident) => `data-clip-raw="${escapeHtml(incident.clipUrl)}" data-clip-ai="${escapeHtml(incident.clipAiUrl || "")}"`;
  const clipViewSwitch = (incident) => viewSwitch(Boolean(incident.clipAiUrl));
  function viewSwitch(ai, starting = false) {
    const view = ai ? state.clipView : "raw";
    return `<div class="clip-view-switch" role="group" aria-label="Video view"><button type="button" class="${view === "raw" ? "on" : ""}" data-action="clip-view" data-view="raw" aria-pressed="${view === "raw"}">${icon("camera", 13)} Camera</button><button type="button" class="${view === "ai" ? "on" : ""}" data-action="clip-view" data-view="ai" aria-pressed="${view === "ai"}" ${ai ? "" : starting ? 'disabled title="The accident scanner is starting up: the AI view appears in a few seconds"' : 'disabled title="No AI-vision video for this alert: it was recorded before the detector saved one"'}>${icon("spark", 13)} ${starting ? "AI vision starting…" : "AI vision"}</button></div>`;
  }
  // Swap every clip on screen to the chosen view, at the same moment and play state.
  function applyClipView() {
    $$("video[data-clip-raw]").forEach((video) => {
      const next = state.clipView === "ai" && video.dataset.clipAi ? video.dataset.clipAi : video.dataset.clipRaw;
      if (!next || video.getAttribute("src") === next) return;
      const at = video.currentTime, playing = !video.paused;
      video.setAttribute("src", next);
      video.addEventListener("loadedmetadata", () => { try { video.currentTime = Math.min(at, video.duration || at); } catch {} if (playing) video.play().catch(() => {}); }, { once: true });
    });
    $$(".stream-surface[data-stream-ai]").forEach((surface) => {
      const next = state.clipView === "ai" ? surface.dataset.streamAi : surface.dataset.streamRaw;
      if (!next || surface.dataset.stream === next) return;
      const old = $("video.stream-video", surface), at = old?.currentTime || 0;
      hlsPlayers = hlsPlayers.filter((player) => { if (player.media === old) { player.destroy(); return false; } return true; });
      surface.dataset.stream = next;
      playStream(surface, next);
      const media = $("video.stream-video", surface);
      if (media && streamKind(next) === "file") media.addEventListener("loadedmetadata", () => { try { media.currentTime = Math.min(at, media.duration || at); } catch {} }, { once: true });
    });
    $$(".clip-view-switch").forEach((group) => {
      const shown = $('[data-view="ai"]', group)?.disabled ? "raw" : state.clipView;   // no AI clip: the camera clip stays
      $$("button", group).forEach((button) => { const on = button.dataset.view === shown; button.classList.toggle("on", on); button.setAttribute("aria-pressed", on); });
    });
  }

  // The clip if there is one, otherwise the snapshot: what the operator looks at first.
  function drawerMedia(incident) {
    if (incident.clipUrl) return `<div class="incident-clip"><div class="clip-frame"><video controls preload="metadata" playsinline src="${escapeHtml(clipSrc(incident))}" ${clipData(incident)}${incident.snapshotUrl ? ` poster="${escapeHtml(incident.snapshotUrl)}"` : ""}></video>${clipViewSwitch(incident)}</div><small>Up to 10 s before and 15 s after the crash · <a href="${escapeHtml(clipSrc(incident))}" target="_blank" rel="noopener">Open video</a></small></div>`;
    return incident.snapshotUrl ? snapshotFigure(incident) : "";
  }
  function detectionSection(incident) {
    if (!incident.detection) return "";
    const d = { vehicles: [], reasons: [], ...incident.detection };
    const yesNo = (v) => v === null || v === undefined ? "" : v ? "Yes" : "No";
    const confidence = d.confidence != null ? `${Math.round(d.confidence * 100)}%` : "";
    const confidenceNote = d.alertConfidence != null && d.alertConfidence !== d.confidence ? `${Math.round(d.alertConfidence * 100)}% at alert` : "";
    const events = incidentEvents(d);
    return `<div class="drawer-section"><h3>AI detection</h3>
      ${detailRow("spark", "Confidence", confidence, confidenceNote)}
      ${detailRow("alert", "Detector severity", d.detectorSeverity ? titleCase(d.detectorSeverity) : "", [d.visibleDamage && `damage ${d.visibleDamage.toLowerCase()}`, d.impactLevel && `impact ${d.impactLevel.toLowerCase()}`].filter(Boolean).join(" · "))}
      ${detailRow("layers", "Crash type", d.kind ? titleCase(d.kind) : "", d.vru ? "motorcycle or bicycle involved" : "")}
      ${detailRow("users", "Vehicles involved", d.vehiclesInvolved ?? (d.vehicles.length || ""), d.vehicles.length ? `tracks ${d.vehicles.map((v) => `#${v}`).join(", ")}` : "")}
      ${detailRow("arrow", "Impact speed", d.impact != null ? `${d.impact.toFixed(1)} vehicle-lengths/s` : "")}
      ${detailRow("alert", "Debris on road", yesNo(d.debris))}
      ${detailRow("volume", "Impact sound", d.soundDb != null ? `+${d.soundDb.toFixed(1)} dB` : "")}
      ${detailRow("eye", "Night / low visibility", yesNo(d.degraded), d.degraded ? "stricter thresholds were used" : "")}
      ${detailRow("camera", "Video source", d.source || "", d.tEvent != null ? `at ${d.tEvent.toFixed(1)} s` : "")}
      ${d.reasons.length ? `<div class="detection-reasons"><span>Why it was flagged</span><ul>${d.reasons.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul></div>` : ""}
      ${events.length ? `<div class="detection-reasons"><span>Detector notes around this alert</span><ul>${events.map((e) => `<li><b>${escapeHtml(e.event)}</b> ${e.t.toFixed(1)} s · ${escapeHtml(e.detail)}</li>`).join("")}</ul></div>` : ""}
    </div>`;
  }

  // ===== Emergency alerts (Twilio via the Supabase "alerts" Edge Function) =====
  const SEVERE_LEVELS = ["SEVERE", "CRITICAL"];
  // Same rule as the Edge Function: Severe/Critical are called automatically, Minor/Moderate wait for an operator.
  function isSevereIncident(incident) {
    const d = incident.detection || {};
    const level = String(d.detectorSeverity || "").toUpperCase();
    return level ? SEVERE_LEVELS.includes(level) : incident.severity === "High";
  }
  // "0917 123 4567", "+63 917…", "(043) 723-1234" -> "+639171234567" / "+63437231234"; null when it cannot be a PH/E.164 number
  function phoneE164(raw) {
    const text = String(raw || "").trim();
    if (!text) return null;
    if (text.startsWith("+")) { const d = text.replace(/\D/g, ""); return d.length >= 8 && d.length <= 15 ? `+${d}` : null; }
    let d = text.replace(/\D/g, "");
    if (d.startsWith("63")) d = d.slice(2); else if (d.startsWith("0")) d = d.slice(1);
    return d.length >= 8 && d.length <= 10 ? `+63${d}` : null;
  }
  const phoneList = (text) => String(text || "").split(/[\s,;]+/).filter(Boolean);
  const DEFAULT_ROUTER = "https://router.project-osrm.org";
  const routerUrl = () => String(state.alertSettings?.routing_url || DEFAULT_ROUTER).replace(/\/$/, "");
  function distanceLabel(r) {
    if (r.by_road) return `${Math.max(1, Math.round(r.duration_min))} min drive · ${r.distance_km.toFixed(1)} km by road`;
    return `${(r.straight_km ?? r.distance_km).toFixed(1)} km straight line`;
  }
  // Road distances are stored per camera in Supabase; recompute after camera or responder changes. Runs in the background.
  async function recomputeRoutes(cameraIds, quiet = false) {
    try {
      const result = await window.ACCISENSE_DATA.alerts({ action: "routes", camera_ids: cameraIds });
      const failed = (result.cameras || []).filter((c) => c.error);
      state.nearestCache = {};
      if (!quiet || failed.length) showToast(failed.length ? "Some road distances failed" : "Road distances updated", failed.length ? `${failed.map((c) => c.camera).join(", ")}: ${failed[0].error}` : `${(result.cameras || []).reduce((n, c) => n + (c.routed || 0), 0)} routes computed.`);
    } catch (error) {
      showToast("Road distances not updated", error.message);
    }
  }
  const RESPONDER_TYPES = ["hospital", "police", "clinic", "fire", "rescue", "other"];

  async function loadNearest(cameraId) {
    if (!cameraId || !window.ACCISENSE_DATA?.enabled || !isLive() || state.nearestCache[cameraId]) return;
    try { state.nearestCache[cameraId] = await window.ACCISENSE_DATA.nearestResponders(cameraId, 3); }
    catch (error) { state.nearestCache[cameraId] = []; console.warn("[accisense]", error.message); }
    if (state.drawerIncidentId) renderOverlay();
  }

  function notificationLog(incidentId) {
    const items = state.alertLog.filter((n) => n.incident_id === incidentId);
    if (!items.length) return "";
    return `<div class="detection-reasons"><span>Messages and calls</span><ul>${items.map((n) => `<li class="notice-${escapeHtml(n.status)}"><b>${escapeHtml(n.channel === "bridge" ? "connect call" : n.channel)}</b> ${escapeHtml(n.status)}${n.test_mode ? " · test" : ""} · ${escapeHtml(n.recipient_name || "")}${n.to_number ? ` (${escapeHtml(n.to_number)})` : ""}${n.error ? `<br><small>${escapeHtml(n.error)}</small>` : ""}<br><small>${escapeHtml(new Date(n.created_at).toLocaleString())}${n.purpose === "auto" ? " · automatic" : " · by operator"}</small></li>`).join("")}</ul></div>`;
  }

  function emergencySection(incident) {
    if (!window.ACCISENSE_DATA?.enabled || !isLive()) return "";
    const severe = isSevereIncident(incident);
    const nearest = state.nearestCache[incident.cameraId];
    const callable = (nearest || []).filter((r) => r.hotline);
    const selectedId = state.alertResponderId && callable.some((r) => r.id === state.alertResponderId) ? state.alertResponderId : callable[0]?.id;
    const list = !nearest ? `<p class="muted">Finding the nearest responders…</p>`
      : !nearest.length ? `<p class="muted">No responders with a phone number near ${escapeHtml(incident.cameraId)}. Add them in Settings → Emergency alerts.</p>`
      : `<div class="responder-choices">${nearest.map((r) => `<label class="responder-choice"><input type="radio" name="alert-responder" value="${r.id}" ${r.id === selectedId ? "checked" : ""} ${r.hotline ? "" : "disabled"} data-action="pick-responder"/><span><strong>${escapeHtml(r.name)}</strong><small>${escapeHtml(r.type)} · ${escapeHtml(distanceLabel(r))} · ${escapeHtml(r.hotline || "no hotline")}${r.sms_number ? ` · SMS ${escapeHtml(r.sms_number)}` : ""}</small></span>${r.hotline ? `<a class="tel-link" href="tel:${escapeHtml(r.hotline)}" title="Call from this device" aria-label="Call ${escapeHtml(r.name)} from this device">${icon("external", 14)}</a>` : ""}</label>`).join("")}</div>`;
    const signedIn = can("operator");
    const busy = state.alertBusy || state.pendingActions.has(incident.id) ? "disabled" : "";
    const noCallee = callable.length ? "" : "disabled";
    const autoSent = state.alertLog.some((n) => n.incident_id === incident.id && n.purpose === "auto" && n.status !== "skipped");
    const checkedButton = needsAction(incident) ? `<button class="button button-checked" data-action="log-done" data-ids="${escapeHtml(incident.id)}" ${busy}>${icon("check", 15)} Mark done…</button>` : "";
    const actions = !signedIn
      ? `<p class="drawer-note">${icon("shield", 15)} Your account can view incidents. Calling responders and marking incidents checked need the operator role.</p>`
      : severe
        ? `<p class="drawer-note">${icon("alert", 15)} ${autoSent ? "Severe: the nearest responder was called and texted automatically." : "Severe incidents are called automatically when they arrive. No automatic alert went out for this one."}</p>${autoSent && !checkedButton ? "" : `<div class="alert-actions">${autoSent && incident.dispatchStatus !== "Call failed" ? "" : `<button class="button button-primary" data-action="alert-auto" data-id="${escapeHtml(incident.id)}" ${busy}>${icon("alert", 15)} ${incident.dispatchStatus === "Call failed" ? "Retry alert" : "Send automatic alert now"}</button>`}${checkedButton}</div>`}`
        : `<div class="alert-actions"><button class="button button-primary" data-action="alert-bridge" data-id="${escapeHtml(incident.id)}" ${busy || noCallee}>${icon("users", 15)} Call hotline (connect me)</button><button class="button button-secondary" data-action="alert-voice" data-id="${escapeHtml(incident.id)}" ${busy || noCallee}>${icon("volume", 15)} Send automated voice call</button>${checkedButton}</div>`;
    const pending = state.pendingActions.get(incident.id);
    if (pending) return `<div class="drawer-section emergency-section"><h3>Emergency response</h3>${pendingPill(pending)}${notificationLog(incident.id)}</div>`;
    const testBanner = signedIn && state.alertSettings?.test_mode ? `<p class="test-banner">${icon("shield", 14)} Test mode: calls and texts go to the test numbers, not to responders.</p>` : "";
    return `<div class="drawer-section emergency-section"><h3>Emergency response</h3>${testBanner}${list}${actions}${notificationLog(incident.id)}</div>`;
  }

  // A random id for one dispatch request (crypto.randomUUID needs a secure context; fall back to random bytes).
  function newRequestKey() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  async function runAlertAction(action, incidentId) {
    const responderId = Number($('input[name="alert-responder"]:checked')?.value) || undefined;
    const responder = (state.nearestCache[getIncident(incidentId)?.cameraId] || []).find((r) => r.id === responderId);
    const testMode = state.alertSettings?.test_mode;
    const who = testMode ? "the test number" : responder?.name || "the nearest responder";
    const question = action === "bridge" ? `Ring your operator phone and connect it to ${who}?`
      : action === "voice" ? `Place an automated voice call to ${who} about ${incidentId}?`
      : action === "auto" ? `Send the automatic SMS${isSevereIncident(getIncident(incidentId) || {}) ? " and call" : ""} for ${incidentId} now?` : null;
    if (state.pendingActions.has(incidentId)) return;     // already running: a second click does nothing
    if (question && !window.confirm(question)) return;
    state.pendingActions.set(incidentId, action);
    state.alertBusy = true;
    renderOverlay();
    if (state.page === "logs") renderLogTable();
    let toast = null;
    try {
      // one key per confirmed click: the server sends once even if this request arrives twice
      const request_key = action === "checked" ? undefined : newRequestKey();
      const result = await window.ACCISENSE_DATA.alerts({ action, incident_id: incidentId, responder_id: responderId, request_key });
      const failed = result && result.ok === false;
      toast = [failed ? "Not sent" : action === "checked" ? `${incidentId} marked checked` : action === "auto" ? "Automatic alert sent" : "Call started",
        failed ? result.error : action === "checked" ? "Moved to Handled." : testMode ? "Test mode: sent to the test numbers." : ""];
    } catch (error) {
      toast = [error.status === 409 ? "Already done" : error.status === 429 ? "Not sent: too many calls" : "Could not complete the action", error.message];
    }
    // the lock holds until the reloaded records show the new status, so the row cannot be clicked twice
    lastDataSignature = "";
    await loadLiveData();
    state.pendingActions.delete(incidentId);
    state.alertBusy = state.pendingActions.size > 0;
    renderOverlay();
    if (state.page === "logs") renderLogTable();
    showToast(...toast);
  }

  const RESPONDER_LABEL = { hospital: "Hospital", clinic: "Clinic", police: "Police", fire: "Fire station", rescue: "Rescue", other: "Other" };
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });

  function emergencySettings() {
    if (!window.ACCISENSE_DATA?.enabled) return `<div class="panel settings-card"><h2>Emergency alerts</h2><p class="muted">Connect Supabase in src/data/supabase-config.js first.</p></div>`;
    if (!can("operator")) return `<div class="panel settings-card"><h2>Emergency alerts</h2><p class="muted">Alert settings and responders are managed by operators and admins.</p></div>`;
    return `<div class="settings-grid alerts-settings">${can("admin") ? alertModeCard() + cameraLocationsCard() : ""}${respondersCard()}</div>`;
  }

  // One Twilio text or call to a typed number (default: the first test number), to show the setup works.
  function twilioTestRow(s) {
    const ready = Boolean(s?.twilio_account_sid && s?.twilio_token_set && s?.twilio_from_number);
    return `<div class="twilio-test"><div class="msgkey-test"><input type="tel" inputmode="tel" value="${escapeHtml((s?.test_numbers || [])[0] || "")}" placeholder="+639171234567" aria-label="Number for a Twilio test"/>
      <button type="button" class="button button-secondary" data-action="test-twilio" ${ready ? "" : "disabled"}>${icon("broadcast", 15)} Send test SMS</button>
      <button type="button" class="button button-secondary" data-action="test-twilio" data-call="1" ${ready ? "" : "disabled"}>${icon("bell", 15)} Test call</button></div>
      <small class="field-hint">${ready ? "Sends a sample alert text, or a call that speaks a short test message, through Twilio to this number. Sent even while alerts are off; never to responders." : "Save the Account SID, Auth Token and sender number first."}</small></div>`;
  }
  // Off / Test / Live as one choice, a readiness checklist, then who gets what. Twilio keys and routing are tucked away.
  function alertModeCard() {
    const s = state.alertSettings || {};
    const mode = !s.enabled ? "off" : s.test_mode !== false ? "test" : "live";
    const tests = s.test_numbers || [], team = s.team_sms_numbers || [];
    const twilioReady = Boolean(s.twilio_account_sid && s.twilio_token_set && s.twilio_from_number);
    const reachable = state.responders.filter((r) => r.active && (r.hotline || r.sms_number)).length;
    const status = {
      off: ["Alerts are off", "Nothing is sent. Each attempt is logged as skipped, so you can see what would have gone out."],
      test: ["Test mode", `Every SMS and call goes to your ${tests.length || "—"} test number${tests.length === 1 ? "" : "s"}, never to responders.`],
      live: ["Live", "Real responders are texted and called. Use this only when the numbers below are checked."]
    }[mode];
    const checks = [
      [twilioReady, "Twilio connected", twilioReady ? s.twilio_from_number : "Add the Account SID, Auth Token and sender number"],
      [mode !== "test" || tests.length > 0, "Test numbers", tests.length ? `${tests.length} set` : "Needed while in test mode"],
      [team.length > 0, "Team SMS", team.length ? `${team.length} number${team.length === 1 ? "" : "s"} get every alert` : "Nobody on the team gets alert texts"],
      [Boolean(s.operator_phone), "Operator phone", s.operator_phone || "Needed for “Call hotline”"],
      [reachable > 0, "Responders reachable", `${reachable} in use with a phone number`]
    ];
    const ready = checks.filter(([ok]) => ok).length;
    const modeOption = (value, title, text, glyph) => `<label class="mode-option mode-${value}"><input type="radio" name="mode" value="${value}" ${mode === value ? "checked" : ""}/><span class="mode-icon">${icon(glyph, 16)}</span><span><strong>${title}</strong><small>${text}</small></span></label>`;
    const numbers = (name, label, hint, list, rows = 2) => `<label class="form-field"><span class="field-label">${label}<em>${list.length ? `${list.length} saved` : "none"}</em></span><textarea name="${name}" rows="${rows}" placeholder="+639171234567" spellcheck="false">${escapeHtml(list.join("\n"))}</textarea><small class="field-hint">${hint}</small></label>`;
    return `<section class="panel settings-card alert-card">
      <form id="alert-settings-form" class="ops-form alert-form">
        <div class="alert-status status-${mode}"><span class="alert-status-dot" aria-hidden="true"></span><div><span class="eyebrow">Emergency alerts</span><h2>${status[0]}</h2><p>${status[1]}</p></div><span class="alert-ready" title="Setup checks passed">${ready}/${checks.length} ready</span></div>
        <fieldset class="mode-picker"><legend>Sending mode</legend>
          ${modeOption("off", "Off", "Send nothing", "pause")}${modeOption("test", "Test", "Only to test numbers", "shield")}${modeOption("live", "Live", "Real responders", "broadcast")}
        </fieldset>
        <ul class="readiness">${checks.map(([ok, title, note]) => `<li class="${ok ? "ok" : "todo"}"><span class="readiness-icon">${icon(ok ? "check" : "alert", 13)}</span><span><strong>${title}</strong><small>${escapeHtml(note)}</small></span></li>`).join("")}</ul>
        <div class="alert-flow"><div><span class="flow-tag tag-moderate">Minor · Moderate</span><p>SMS with the video link to the team and the nearest responder's mobile. An operator decides whether to call.</p></div><div><span class="flow-tag tag-severe">Severe · Critical</span><p>Automatic voice call to the nearest hotline, plus the same SMS.</p></div></div>
        <h3 class="form-section-title">Who gets alerted</h3>
        <div class="form-columns">
          ${numbers("team_sms_numbers", "Team SMS numbers", "One per line. They get every alert.", team)}
          ${numbers("test_numbers", "Test numbers", "One per line. In test mode every SMS and call goes here instead.", tests)}
          <label class="form-field"><span class="field-label">Operator phone</span><input name="operator_phone" value="${escapeHtml(s.operator_phone || "")}" placeholder="+639171234567" inputmode="tel"/><small class="field-hint">Rung first when someone presses “Call hotline”, then connected to the responder.</small></label>
        </div>
        <details class="form-details" ${twilioReady ? "" : "open"}><summary><span>${icon("settings", 15)} Twilio connection</span><span class="pill ${twilioReady ? "pill-ok" : "pill-warn"}">${twilioReady ? "Connected" : "Not set up"}</span></summary>
          <div class="form-columns">
            <label class="form-field"><span class="field-label">Account SID</span><input name="twilio_account_sid" value="${escapeHtml(s.twilio_account_sid || "")}" placeholder="AC…" autocomplete="off" spellcheck="false"/></label>
            <label class="form-field"><span class="field-label">Auth Token</span><input name="twilio_auth_token" type="password" autocomplete="new-password" placeholder="${s.twilio_token_set ? "Saved · type a new one to replace it" : "Not set"}"/><small class="field-hint">Stored on the server, never sent back to the browser.</small></label>
            <label class="form-field"><span class="field-label">Sender number</span><input name="twilio_from_number" value="${escapeHtml(s.twilio_from_number || "")}" placeholder="+1…" inputmode="tel"/></label>
          </div>
          <h3 class="form-section-title">Test Twilio</h3>${twilioTestRow(s)}</details>
        <details class="form-details"><summary><span>${icon("layers", 15)} Advanced</span><span class="muted">${escapeHtml(s.responder_radius_km ?? 15)} km radius</span></summary>
          <div class="form-columns">
            <label class="form-field"><span class="field-label">Responder search radius (km by road)</span><input name="responder_radius_km" type="number" min="1" max="100" step="1" value="${escapeHtml(s.responder_radius_km ?? 15)}"/></label>
            <label class="form-field"><span class="field-label">Road routing server (OSRM)</span><input name="routing_url" value="${escapeHtml(s.routing_url || DEFAULT_ROUTER)}" placeholder="${DEFAULT_ROUTER}" spellcheck="false"/></label>
          </div><p class="local-note">Philippine numbers cannot receive MMS, so the video goes as a link.</p></details>
        <div class="save-bar"><span class="muted save-note">Changes apply as soon as you save.</span><button class="button button-primary" type="submit">${icon("check", 15)} Save alert settings</button></div>
      </form></section>`;
  }

  function cameraLocationsCard() {
    return `<section class="panel settings-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("camera", 17)}</span><div><h2>Camera locations</h2><p>Used to find the nearest responder. In Google Maps, right-click a spot to copy its latitude and longitude.</p></div></div>
      <form id="camera-locations-form" class="ops-form">${[...state.cameras].sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true })).map((c) => `<div class="camera-coords"><span><strong>${escapeHtml(c.id)}</strong><small>${escapeHtml(c.name)}</small></span><input name="lat-${escapeHtml(c.id)}" type="number" step="any" min="-90" max="90" value="${c.lat ?? ""}" placeholder="lat" aria-label="${escapeHtml(c.id)} latitude"/><input name="lng-${escapeHtml(c.id)}" type="number" step="any" min="-180" max="180" value="${c.lng ?? ""}" placeholder="lng" aria-label="${escapeHtml(c.id)} longitude"/></div>`).join("") || `<p class="muted">No cameras yet.</p>`}
      <div class="ops-actions"><button class="button button-primary" type="submit">${icon("check", 15)} Save camera locations</button><button class="button button-secondary" type="button" data-action="recompute-routes">${icon("refresh", 15)} Recompute road distances</button></div></form><p class="local-note">Nearest responders are ranked by road distance from the routing server (OSRM), recomputed after you save camera locations or responders.</p></section>`;
  }

  // A–Z list with a search box and type chips. Filtering only hides rows, so typing never redraws the page.
  function respondersCard() {
    const f = state.responderFilter;
    const typeOptions = (value) => RESPONDER_TYPES.map((t) => `<option value="${t}" ${t === value ? "selected" : ""}>${RESPONDER_LABEL[t]}</option>`).join("");
    const counts = Object.fromEntries(RESPONDER_TYPES.map((t) => [t, state.responders.filter((r) => r.type === t).length]));
    const chipTypes = RESPONDER_TYPES.filter((t) => ["hospital", "police", "clinic"].includes(t) || counts[t]);
    const chip = (type, label, n) => `<button type="button" class="filter-chip ${f.type === type ? "on" : ""}" data-action="responder-type" data-type="${type}" aria-pressed="${f.type === type}">${label}<span>${n}</span></button>`;
    const inUse = state.responders.filter((r) => r.active).length;
    const reachable = state.responders.filter((r) => r.active && (r.hotline || r.sms_number)).length;
    const rows = [...state.responders].sort(byName).map((r) => `<form class="responder-row ${r.active ? "" : "inactive"}" data-responder-id="${r.id}" data-type="${escapeHtml(r.type)}" data-active="${r.active}" data-search="${escapeHtml(`${r.name} ${r.address || ""} ${RESPONDER_LABEL[r.type] || r.type} ${r.hotline || ""} ${r.sms_number || ""}`.toLowerCase())}">
        <span class="responder-name"><span class="responder-badge type-${escapeHtml(r.type)}" aria-hidden="true">${icon(RESPONDER_GLYPH[r.type] || "pin", 14)}</span><span><strong>${escapeHtml(r.name)}</strong><small>${r.address ? escapeHtml(r.address) : r.source === "osm" ? "From OpenStreetMap" : "Added by hand"}${r.active && !r.hotline && !r.sms_number ? ` · <b class="warn-text">no phone number</b>` : ""}</small></span></span>
        <select name="type" aria-label="${escapeHtml(r.name)} type">${typeOptions(r.type)}</select>
        <input name="hotline" value="${escapeHtml(r.hotline || "")}" placeholder="Hotline" inputmode="tel" aria-label="${escapeHtml(r.name)} hotline"/><input name="sms_number" value="${escapeHtml(r.sms_number || "")}" placeholder="SMS mobile" inputmode="tel" aria-label="${escapeHtml(r.name)} SMS mobile"/>
        <label class="toggle-field" title="Use this responder for alerts"><input type="checkbox" name="active" ${r.active ? "checked" : ""}/><span class="toggle" aria-hidden="true"></span><span class="toggle-text">In use</span></label>
        <span class="row-buttons"><button class="button button-table" type="submit">Save</button><button class="icon-button" type="button" data-action="responder-delete" data-responder-id="${r.id}" aria-label="Delete ${escapeHtml(r.name)}" title="Delete">${icon("trash", 15)}</button></span></form>`).join("");
    return `<section class="panel settings-card runs-card responders-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("users", 17)}</span><div><h2>Emergency responders</h2><p>${inUse} in use of ${state.responders.length} · ${reachable} reachable by phone. Only responders that are in use and have a number are called or texted.</p></div>
        <div class="heading-actions"><button class="button button-secondary" type="button" data-action="osm-import">${icon("download", 15)} Import from OpenStreetMap</button></div></div>
      <details class="form-details add-responder"><summary><span>${icon("plus", 15)} Add a responder</span></summary>
        <form id="responder-add-form" class="add-responder-form"><input name="name" placeholder="Name" required aria-label="New responder name"/><select name="type" aria-label="New responder type">${typeOptions("hospital")}</select><input name="hotline" placeholder="Hotline" inputmode="tel" aria-label="New responder hotline"/><input name="sms_number" placeholder="SMS mobile" inputmode="tel" aria-label="New responder SMS mobile"/><input name="lat" type="number" step="any" placeholder="Latitude" required aria-label="New responder latitude"/><input name="lng" type="number" step="any" placeholder="Longitude" required aria-label="New responder longitude"/><button class="button button-primary" type="submit">${icon("plus", 14)} Add</button></form></details>
      <div class="responder-toolbar"><label class="search-field">${icon("search", 15)}<input id="responder-filter" type="search" placeholder="Search name, address or number" value="${escapeHtml(f.q)}" aria-label="Search responders"/></label>
        <div class="chip-row" role="group" aria-label="Responder type">${chip("all", "All", state.responders.length)}${chipTypes.map((t) => chip(t, RESPONDER_LABEL[t], counts[t])).join("")}</div>
        <label class="toggle-field"><input type="checkbox" id="responder-in-use" ${f.inUse ? "checked" : ""}/><span class="toggle" aria-hidden="true"></span><span class="toggle-text">In use only</span></label></div>
      <div class="responder-head" aria-hidden="true"><span>Name</span><span>Type</span><span>Hotline</span><span>SMS mobile</span><span></span><span></span></div>
      <div class="responder-list">${rows}<p class="responder-empty muted" hidden>No responders match.</p></div></section>`;
  }

  function applyResponderFilter() {
    const f = state.responderFilter, q = f.q.trim().toLowerCase();
    let shown = 0;
    $$(".responders-card form[data-responder-id]").forEach((row) => {
      const visible = (f.type === "all" || row.dataset.type === f.type) && (!f.inUse || row.dataset.active === "true") && (!q || row.dataset.search.includes(q));
      row.hidden = !visible;
      if (visible) shown += 1;
    });
    const empty = $(".responder-empty");
    if (empty) empty.hidden = shown > 0;
    $$(".responders-card [data-action='responder-type']").forEach((b) => { b.classList.toggle("on", b.dataset.type === f.type); b.setAttribute("aria-pressed", b.dataset.type === f.type); });
  }

  async function opsWrite(work, okTitle) {
    let failure = null;
    try { await work(); } catch (error) { failure = error; }
    document.activeElement?.blur?.();   // the save is done: redraw with what was saved, even if focus is still in the form
    lastDataSignature = "";
    await loadLiveData();
    showToast(failure ? "Could not save" : okTitle, failure?.message || "");
    return !failure;
  }

  // Returns the E.164 list, or throws naming the first number it cannot read.
  function phonesOrThrow(text, label) {
    return phoneList(text).map((raw) => { const n = phoneE164(raw); if (!n) throw new Error(`${label}: "${raw}" is not a phone number`); return n; });
  }

  async function handleOpsSubmit(form) {
    const f = form.elements;
    if (form.id === "signin-form") {
      try { await window.ACCISENSE_DATA.signIn(f.email.value.trim(), f.password.value); state.auth = window.ACCISENSE_DATA.currentUser(); showToast("Signed in", state.auth.email); }
      catch (error) { showToast("Sign-in failed", error.message); return; }
      lastDataSignature = "";
      await loadLiveData();
      return;
    }
    if (form.id === "demo-run-form") {
      const video = f.video.files[0], title = f.title.value.trim(), place = getCamera(f.place.value);
      if (!video) return showToast("Choose a video first");
      if (video.size > 100 * 1024 * 1024) return showToast("Video too large", "Keep it under 100 MB.");
      if (!place) return showToast("Choose where to place the demo camera");
      const now = new Date(), pad = (n) => String(n).padStart(2, "0");
      const cameraId = `DEMO-${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      return demoTask("Uploading the video…", async () => {
        const clipUrl = await window.ACCISENSE_DATA.uploadDemo(video, `run-${cameraId.toLowerCase()}.mp4`);
        await window.ACCISENSE_DATA.write("POST", "cameras", "", { id: cameraId, name: `Demo: ${title}`, location: place.location || null, location_description: place.locationDescription || null,
          lat: place.lat, lng: place.lng, x: place.x, y: place.y, status: "maintenance", stream_url: null }, "return=minimal");   // the scanner switches it live once its AI view is running
        if (demoPhoneSlots().some((p) => p?.active)) {
          state.demoBusy = "Placing the demo phones…"; renderPage();
          await placeDemoPhones(place);
          await window.ACCISENSE_DATA.alerts({ action: "routes", camera_ids: [cameraId] }).catch(() => {});   // road distances; straight-line ranking if routing fails
        }
        await window.ACCISENSE_DATA.write("POST", "demo_runs", "", { camera_id: cameraId, clip_url: clipUrl, title }, "return=minimal");
        form.reset();
      }, `AI run queued on ${cameraId}`);
    }
    if (form.id === "demo-phones-form") {
      const typed = [1, 2, 3].map((n) => f[`phone${n}`].value.trim());
      // placed 1 / 2 / 3 km from the latest AI run's camera, so the ranking shown is right at once (each new run moves them again)
      const runCam = state.cameras.find((c) => c.id === state.demoRuns?.[0]?.camera_id && c.lat != null);
      const spot = runCam || state.cameras.find((c) => !c.id.startsWith("DEMO-") && c.lat != null);
      return demoTask("Saving the demo phones…", async () => {
        const numbers = typed.map((v, i) => (v ? phonesOrThrow(v, `Phone ${i + 1}`)[0] : null));   // all checked before anything is written
        if (!spot && numbers.some((n, i) => n && !demoPhoneSlots()[i])) throw new Error("Add a camera with a map location first: new demo phones are placed near it");   // responders.lat/lng are not null
        for (const [i, p] of demoPhoneSlots().entries()) {
          const n = numbers[i];
          if (!n) { if (p?.active) await window.ACCISENSE_DATA.write("PATCH", "responders", `?id=eq.${p.id}`, { active: false }, "return=minimal"); continue; }
          const row = { hotline: n, sms_number: n, active: true, updated_at: new Date().toISOString(),
                        ...(spot ? { lat: spot.lat + (i + 1) / KM_PER_DEG_LAT, lng: spot.lng } : {}) };
          if (p) await window.ACCISENSE_DATA.write("PATCH", "responders", `?id=eq.${p.id}`, row, "return=minimal");
          else await window.ACCISENSE_DATA.write("POST", "responders", "", { ...row, name: `Demo Phone ${i + 1}`, type: "other", source: "demo", address: "Hackathon demo phone" }, "return=minimal");
        }
        if (runCam) await window.ACCISENSE_DATA.alerts({ action: "routes", camera_ids: [runCam.id] }).catch(() => {});
      }, "Demo phones saved");
    }
    if (form.id === "demo-upload-form") {
      const raw = f.raw.files[0], ai = f.ai.files[0], title = f.title.value.trim();
      if (!raw) return showToast("Choose a camera clip first");
      if ([raw, ai].some((file) => file && file.size > 100 * 1024 * 1024)) return showToast("Clip too large", "Keep each clip under 100 MB.");
      const base = `${title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "clip"}-${Date.now()}`;
      const ext = (file) => (/webm/.test(file.type) ? "webm" : "mp4");
      return demoTask("Uploading…", async () => {
        const group = { base, raw: await window.ACCISENSE_DATA.uploadDemo(raw, `${base}.${ext(raw)}`) };
        if (ai) group.ai = await window.ACCISENSE_DATA.uploadDemo(ai, `${base}-ai.${ext(ai)}`);
        const poster = await posterFrom(raw);
        if (poster) group.poster = await window.ACCISENSE_DATA.uploadDemo(new File([poster], `${base}.jpg`, { type: "image/jpeg" }), `${base}.jpg`);
        if (f.feed.checked) await playDemoOnCamera(group, f.camera.value);
        if (f.incident.checked) await addDemoIncident(group, f.camera.value, f.severity.value, title);
      }, "Test clip uploaded");
    }
    if (form.id === "alert-settings-form") {
      return opsWrite(async () => {
        const values = {
          enabled: f.mode.value !== "off", test_mode: f.mode.value !== "live",
          test_numbers: phonesOrThrow(f.test_numbers.value, "Test numbers"), team_sms_numbers: phonesOrThrow(f.team_sms_numbers.value, "Team SMS numbers"),
          operator_phone: f.operator_phone.value.trim() ? phonesOrThrow(f.operator_phone.value, "Operator phone")[0] : null,
          twilio_account_sid: f.twilio_account_sid.value.trim() || null, twilio_from_number: f.twilio_from_number.value.trim() ? phonesOrThrow(f.twilio_from_number.value, "Twilio number")[0] : null,
          responder_radius_km: Number(f.responder_radius_km.value) || 15, routing_url: f.routing_url.value.trim() || DEFAULT_ROUTER, updated_at: new Date().toISOString()
        };
        if (values.twilio_account_sid && !/^AC[0-9a-f]{32}$/i.test(values.twilio_account_sid)) throw new Error("A Twilio Account SID starts with AC and has 34 characters");
        if (values.enabled && !values.test_mode && !window.confirm("Alerts will call and text real emergency responders. Continue?")) throw new Error("Not saved");
        await window.ACCISENSE_DATA.write("PATCH", "alert_settings", "?id=eq.1", values);
        if (f.twilio_auth_token.value.trim()) await window.ACCISENSE_DATA.alerts({ action: "save-token", token: f.twilio_auth_token.value.trim() });
      }, "Alert settings saved");
    }
    if (form.id === "messaging-form") {
      const payload = { action: "save-secrets" };
      for (const name of ["brevo_api_key", "gmail_app_password", "smsgate_user", "smsgate_password"]) {
        const v = f[name].value.trim();
        if (v) payload[name] = v;
      }
      payload.mail_from = f.mail_from.value.trim();
      payload.gmail_user = f.gmail_user.value.trim();
      // a saved key never stays on screen: the fields empty again (the page redraws only when the data changed)
      return opsWrite(() => window.ACCISENSE_DATA.alerts(payload), "Messaging keys saved").then((ok) => {
        if (ok) for (const name of ["brevo_api_key", "gmail_app_password", "smsgate_user", "smsgate_password"]) if (form.isConnected && f[name]) f[name].value = "";
      });
    }
    if (form.id === "camera-locations-form") {
      const moved = [];
      return opsWrite(async () => {
        for (const camera of state.cameras) {
          const lat = f[`lat-${camera.id}`].value, lng = f[`lng-${camera.id}`].value;
          const next = { lat: lat === "" ? null : Number(lat), lng: lng === "" ? null : Number(lng) };
          if (next.lat !== camera.lat || next.lng !== camera.lng) await window.ACCISENSE_DATA.write("PATCH", "cameras", `?id=eq.${encodeURIComponent(camera.id)}`, next);
          if (next.lat != null && next.lng != null && (next.lat !== camera.lat || next.lng !== camera.lng)) moved.push({ id: camera.id, ...next });
        }
        state.nearestCache = {};
        recomputeRoutes(undefined, true);
      }, "Camera locations saved").then((ok) => { if (ok && moved.length) importOsmResponders(moved); return ok; });   // nearby responders
                                    // (and their numbers) of the cameras that got (new) coordinates
    }
    if (form.id === "responder-add-form") {
      return opsWrite(async () => {
        await window.ACCISENSE_DATA.write("POST", "responders", "", {
          name: f.name.value.trim(), type: f.type.value, lat: Number(f.lat.value), lng: Number(f.lng.value), source: "manual",
          hotline: f.hotline.value.trim() ? phonesOrThrow(f.hotline.value, "Hotline")[0] : null,
          sms_number: f.sms_number.value.trim() ? phonesOrThrow(f.sms_number.value, "SMS mobile")[0] : null
        });
        state.nearestCache = {};
        recomputeRoutes(undefined, true);
      }, "Responder added");
    }
    if (form.dataset.responderId) {
      return opsWrite(async () => {
        await window.ACCISENSE_DATA.write("PATCH", "responders", `?id=eq.${Number(form.dataset.responderId)}`, {
          hotline: f.hotline.value.trim() ? phonesOrThrow(f.hotline.value, "Hotline")[0] : null,
          sms_number: f.sms_number.value.trim() ? phonesOrThrow(f.sms_number.value, "SMS mobile")[0] : null,
          type: RESPONDER_TYPES.includes(f.type.value) ? f.type.value : "other",
          active: f.active.checked, updated_at: new Date().toISOString()
        });
        state.nearestCache = {};
        recomputeRoutes(undefined, true);
      }, "Responder saved");
    }
  }

  // Hospitals, police, fire and ambulance stations around every camera, from OpenStreetMap (Overpass API).
  // New places are added; places already in the list keep the operator's edits. Clinics come in switched off.
  // Hospitals, clinics, police, fire stations and ambulance stations within the responder radius (Settings › Advanced)
  // of the given cameras, from OpenStreetMap, with the phone numbers mapped there. Runs by itself when a camera is added
  // or moved (only around that camera) and from the "Import from OpenStreetMap" button (around every camera).
  // osm_id -> phone (E.164) from Google Places for the given rows, or an empty map without a Google Maps key / Places API.
  async function googlePhones(rows) {
    const key = state.alertSettings?.google_maps_key, found = new Map();
    if (!key || !rows.length) return found;
    try {
      await loadGoogleMaps(key);
      const { Place } = await google.maps.importLibrary("places");
      for (const r of rows.slice(0, 60)) {          // one lookup per place, at most 60 per import (Google bills per lookup)
        try {
          const { places } = await Place.searchByText({ textQuery: r.name, fields: ["location", "nationalPhoneNumber", "internationalPhoneNumber"],
            locationBias: { center: { lat: r.lat, lng: r.lng }, radius: 300 }, maxResultCount: 1 });
          const g = places?.[0];
          const phone = g && phoneE164(g.internationalPhoneNumber || g.nationalPhoneNumber || "");
          const far = g?.location ? haversineM(r.lat, r.lng, g.location.lat(), g.location.lng()) : Infinity;
          if (phone && far <= 300) found.set(r.osm_id, phone);
        } catch { /* one place failing does not stop the rest */ }
      }
    } catch (error) {
      showToast("Phone numbers from Google skipped", `${error.message || error}. Turn on "Places API (New)" for the Google Maps key to fill in missing numbers.`);
    }
    return found;
  }
  const haversineM = (la1, lo1, la2, lo2) => {
    const R = 6371000, r = Math.PI / 180, a = Math.sin((la2 - la1) * r / 2) ** 2 + Math.cos(la1 * r) * Math.cos(la2 * r) * Math.sin((lo2 - lo1) * r / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  };
  const OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"];
  async function importOsmResponders(only = null) {
    const cams = (only || state.cameras).filter((c) => c.lat != null && c.lng != null);
    if (!cams.length) { showToast("No camera locations", "Set camera latitude and longitude first."); return; }
    const km = Number(state.alertSettings?.responder_radius_km || 15), radius = Math.round(km * 1000);
    const where = only ? cams.map((c) => c.id).join(", ") : "every camera";
    const around = cams.map((c) => `nwr["amenity"~"^(hospital|clinic|police|fire_station)$"](around:${radius},${c.lat},${c.lng});nwr["emergency"="ambulance_station"](around:${radius},${c.lat},${c.lng});`).join("");
    showToast(`Finding responders near ${where}…`, `Hospitals, clinics, police and fire stations within ${km} km, from OpenStreetMap. This can take up to a minute.`);
    try {
      let response = null, lastError = "";
      for (const url of OVERPASS) {      // the main server is often busy: try the mirror before giving up
        try {
          response = await fetch(url, { method: "POST", body: new URLSearchParams({ data: `[out:json][timeout:90];(${around});out center tags;` }) });
          if (response.ok) break;
          lastError = `HTTP ${response.status}`;
        } catch (error) { lastError = error.message; }
        response = null;
      }
      if (!response) throw new Error(`OpenStreetMap is busy (${lastError}). Try again in a minute with Settings › Responders › Import.`);
      const TYPE = { hospital: "hospital", clinic: "clinic", police: "police", fire_station: "fire" };
      const rows = (await response.json()).elements.map((el) => {
        const t = el.tags || {}; const lat = el.lat ?? el.center?.lat; const lng = el.lon ?? el.center?.lon;
        if (!(t.name || t.official_name) || lat == null) return null;
        const type = t.emergency === "ambulance_station" ? "rescue" : TYPE[t.amenity] || "other";
        const phones = ["phone", "contact:phone", "contact:mobile", "emergency:phone"].map((k) => phoneE164(String(t[k] || "").split(/[;,/]| or /)[0])).filter(Boolean);
        return { osm_id: `${el.type}/${el.id}`, name: t.name || t.official_name, type, hotline: phones[0] || null, sms_number: phones.find((p) => /^\+639\d{9}$/.test(p)) || null,
                 lat, lng, address: [t["addr:street"], t["addr:city"]].filter(Boolean).join(", ") || null, source: "osm", active: type !== "clinic" };
      }).filter(Boolean);
      // Most places on OpenStreetMap here have no phone number (89 within 15 km of Batangas City, 17 with one). With a
      // Google Maps key, the missing ones are looked up on Google by name and place, kept only when Google's place lies
      // within 300 m of the mapped one. Numbers an operator typed in are never replaced.
      const known = new Map(state.responders.filter((r) => r.osm_id).map((r) => [r.osm_id, r]));
      const fromGoogle = await googlePhones(rows.filter((r) => !r.hotline && !known.get(r.osm_id)?.hotline));
      for (const r of rows) {
        const g = fromGoogle.get(r.osm_id);
        if (g) Object.assign(r, { hotline: g, sms_number: r.sms_number || (/^\+639\d{9}$/.test(g) ? g : null) });
        const had = known.get(r.osm_id);
        if (g && had && !had.hotline) await window.ACCISENSE_DATA.write("PATCH", "responders", `?id=eq.${had.id}`, { hotline: r.hotline, sms_number: had.sms_number || r.sms_number, updated_at: new Date().toISOString() }, "return=minimal");
      }
      const added = await window.ACCISENSE_DATA.write("POST", "responders", "?on_conflict=osm_id", rows, "resolution=ignore-duplicates,return=representation");
      const LABEL = { hospital: "hospital", clinic: "clinic", police: "police station", fire: "fire station", rescue: "ambulance station", other: "other" };
      const byType = Object.entries(rows.reduce((n, r) => ({ ...n, [r.type]: (n[r.type] || 0) + 1 }), {}))
        .map(([t, n]) => `${n} ${LABEL[t] || t}${n === 1 ? "" : "s"}`).join(", ");
      const noPhone = rows.filter((r) => !r.hotline && !known.get(r.osm_id)?.hotline).length;
      const googleNote = fromGoogle.size ? ` ${fromGoogle.size} phone number${fromGoogle.size === 1 ? "" : "s"} from Google.` : "";
      showToast(rows.length ? `${rows.length} responders within ${km} km of ${where}` : `No responders mapped within ${km} km of ${where}`,
        rows.length ? `${byType}. ${added.length} new.${googleNote}${noPhone ? ` ${noPhone} have no phone number on the map: add them in Settings › Responders.` : " All have a phone number."}`
          : "Add them by hand in Settings › Responders, or raise the radius in Settings › Emergency alerts › Advanced.");
      if (added.length) window.ACCISENSE_DATA.alerts({ action: "routes", camera_ids: cams.map((c) => c.id) }).catch(() => {});   // road distances to the new ones
    } catch (error) {
      showToast("Import failed", error.message);
    }
    state.nearestCache = {};
    lastDataSignature = "";
    await loadLiveData();
  }

  function drawerMarkup(id) {
    const incident = getIncident(id);
    if (!incident) return "";
    const camera = getCamera(incident.cameraId);
    return `<div class="drawer-backdrop" data-action="close-drawer"></div>
      <aside class="incident-drawer" role="dialog" aria-modal="true" aria-labelledby="drawer-title">
        <div class="drawer-header"><span class="drawer-label">Incident details</span><button class="icon-button" data-action="close-drawer" aria-label="Close details">${icon("close", 18)}</button></div>
        <div class="drawer-content">
          <div class="drawer-id-row"><span class="drawer-id">${escapeHtml(incident.id)}</span>${severityPill(incident.severity)}</div>
          <h2 id="drawer-title">${escapeHtml(incident.type)}</h2>
          <p class="drawer-when">${escapeHtml(relativeTime(incident))} · ${escapeHtml([incident.cameraId, camera?.name, incident.location].filter(Boolean).join(" · "))}</p>
          <div class="drawer-status-box"><span>Status</span>${statusPill(incident.dispatchStatus)}</div>
          ${drawerMedia(incident)}
          ${verdictBox(incident)}
          ${medicalBox(incident)}
          ${emergencySection(incident)}
          <details class="drawer-more"><summary>${icon("chevronRight", 14)} Details</summary>
          <p class="drawer-description">${escapeHtml(incident.description)}</p>
          <div class="drawer-section"><h3>Incident information</h3>
            <div class="detail-row"><span>${icon("clock", 15)} Detected at</span><strong>${escapeHtml(incident.time)} <small>${escapeHtml(incident.date)}</small></strong></div>
            <div class="detail-row"><span>${icon("pin", 15)} Location</span><strong>${escapeHtml(incident.location)}${incident.locationDescription ? `<small>${escapeHtml(incident.locationDescription)}</small>` : ""}</strong></div>
            <div class="detail-row"><span>${icon("camera", 15)} Source camera</span><strong>${escapeHtml(incident.cameraId)} <small>${escapeHtml(camera?.name || "")}</small></strong></div>
          </div>
          ${detectionSection(incident)}
          <div class="drawer-section"><h3>Emergency routing</h3>
            <div class="detail-row"><span>${icon("location", 15)} Recipient</span><strong>${escapeHtml(incident.responderDestination)}</strong></div>
            <div class="detail-row"><span>${icon("spark", 15)} Trigger</span><strong>${escapeHtml(incident.routingMode)}</strong></div>
          </div>
          ${incident.clipUrl ? "" : `<div class="footage-reference"><span>${incident.snapshotUrl ? "Snapshot file" : "Footage reference · demo metadata"}</span><strong>${escapeHtml(incident.footageRef || "Clip storage pending integration")}</strong><small>${incident.snapshotUrl ? "No video clip was uploaded for this alert." : "No video file is attached in this demo."}</small></div>`}
          <div class="drawer-footage-card"><div class="drawer-footage-image">${camera ? streamSurface(camera, true) : icon("camera", 20)}</div><div><strong>Source camera</strong><small>${escapeHtml(incident.cameraId)} · Stream not configured</small></div><button class="button button-secondary" data-action="drawer-camera" data-camera="${escapeHtml(incident.cameraId)}">Open</button></div>
          <div class="drawer-note">${icon("spark", 15)} ${isLive() ? "Detected by sjroad_v2 and loaded from Supabase." : "AI detection and nearest-responder routing are fixture data."} No responder is contacted by this dashboard.</div>
          </details>
        </div>
        <div class="drawer-actions"><button class="button button-secondary" data-action="drawer-camera" data-camera="${escapeHtml(incident.cameraId)}">${icon("camera", 15)} View camera</button><button class="button button-primary" data-action="close-drawer">Done</button></div>
      </aside>`;
  }

  function modalMarkup() {
    if (state.modal === "camera-edit") return cameraEditModal();
    if (state.modal === "camera-delete") { const c = getCamera(state.cameraDeleteId); if (!c) return ""; return `<div class="modal-backdrop" data-action="close-modal"><section class="modal-card confirm-modal" role="alertdialog" aria-modal="true" aria-labelledby="modal-title" aria-describedby="modal-text"><span class="confirm-icon">${icon("trash", 20)}</span><h2 id="modal-title">Delete ${escapeHtml(c.id)}?</h2><p id="modal-text"><strong>${escapeHtml(c.name)}</strong> disappears from Footage, the map and the camera list${isLive() ? ", and the stream gateway stops pulling it" : ""}. Its past incidents and clips stay in Incident logs.${isLive() ? " The detector's new alerts for this camera ID will have no camera attached." : ""}</p><div class="modal-actions"><button class="button button-secondary" data-action="close-modal">Cancel</button><button class="button button-danger" data-action="confirm-delete-camera">${icon("trash", 15)} Delete camera</button></div></section></div>`; }
    if (state.modal === "new-camera") return `<div class="modal-backdrop" data-action="close-modal">
      <section class="modal-card camera-setup-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <div class="modal-header"><div><span class="modal-kicker">Local camera fixture</span><h2 id="modal-title">Set up a camera</h2></div><button class="icon-button" data-action="close-modal" aria-label="Close dialog">${icon("close", 18)}</button></div>
        <form id="camera-form" novalidate>
          <label class="form-field">Camera name<input name="name" type="text" maxlength="80" placeholder="e.g. Central Avenue · Northbound" required/><small class="field-error" data-error="name" role="alert"></small></label>
          <label class="form-field">Location / area<input name="location" list="cam-area-list" maxlength="120" placeholder="Type any place, e.g. Makati, EDSA" required autocomplete="off"/><datalist id="cam-area-list">${state.locations.map((l) => `<option value="${escapeHtml(l.name)}"></option>`).join("")}</datalist><small class="field-error" data-error="location" role="alert"></small></label>
          <label class="form-field">IP address or RTSP address<input name="endpointAddress" type="text" maxlength="240" placeholder="192.168.1.25 or rtsp://camera.local/stream" required autocomplete="off"/><small class="field-error" data-error="endpointAddress" role="alert"></small></label>
          <div class="camera-setup-note">This adds an offline fixture to this session. The address stays in local page state; no connection is attempted.</div>
          <div class="modal-actions"><button type="button" class="button button-secondary" data-action="close-modal">Cancel</button><button type="submit" class="button button-primary">Add camera ${icon("arrow", 14)}</button></div>
        </form>
      </section>
    </div>`;
    if (state.modal === "invite-user") return `<div class="modal-backdrop" data-action="close-modal"><section class="modal-card" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-header"><div><span class="modal-kicker">TEAM ACCESS</span><h2 id="modal-title">Invite a teammate</h2></div><button class="icon-button" data-action="close-modal" aria-label="Close dialog">${icon("close", 18)}</button></div><form id="invite-form" novalidate><label class="form-field">Full name<input name="name" type="text" placeholder="e.g. Sam Rivera" required minlength="2" autocomplete="name"/><small class="field-error" data-error="name"></small></label><label class="form-field">Work email<input name="email" type="email" placeholder="name@organization.com" required autocomplete="email"/><small class="field-error" data-error="email"></small></label><label class="form-field">Workspace role<select name="role"><option>Operator</option><option>Analyst</option><option>Administrator</option></select>${icon("chevron", 13)}</label><div class="modal-actions"><button type="button" class="button button-secondary" data-action="close-modal">Cancel</button><button type="submit" class="button button-primary">Add teammate ${icon("arrow", 14)}</button></div><p class="modal-demo-note">This creates a local demo entry. No invitation is sent.</p></form></section></div>`;
    if (state.modal === "about") return `<div class="modal-backdrop" data-action="close-modal"><section class="modal-card about-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-header"><div><span class="modal-kicker">Traffic intelligence</span><h2 id="modal-title">AcciSense</h2></div><button class="icon-button" data-action="close-modal">${icon("close", 18)}</button></div><div class="about-mark"><img class="brand-logo about-logo" src="src/assets/accisense-logo-cropped.png" alt=""/><span>AcciSense</span></div><p>AI-powered traffic monitoring, automatic responder routing, and incident records.</p><div class="about-version"><span>Current data</span><strong>${escapeHtml(datasetLabel())}</strong></div><button class="button button-primary full-button" data-action="close-modal">Continue</button></section></div>`;
    if (state.modal === "report-ready") return reportMarkup();
    if (state.modal === "close-incidents") return closeIncidentsModal();
    if (state.modal === "remove-incidents") return removeIncidentsModal();
    if (state.modal === "activity") return activityModal();
    return "";
  }

  // ===== Incident report: the records in the current Incident logs view (tab, search, chips and filters) =====
  function reportMarkup() {
    const records = filteredIncidents();
    const total = records.length;
    const share = (n) => (total ? Math.round((n / total) * 100) : 0);
    const tally = (key) => [...records.reduce((map, i) => map.set(key(i), (map.get(key(i)) || 0) + 1), new Map())].sort((a, b) => b[1] - a[1]);
    const severities = ["High", "Moderate", "Low"].map((sev) => [sev, records.filter((i) => i.severity === sev).length]);
    const open = records.filter((i) => inView(i, "action")).length;
    const falseAlerts = records.filter(isFalseAlert).length;
    const confirmed = records.filter((i) => inView(i, "verified")).length;
    const crashes = groupIncidents(records).length;
    const places = tally((i) => i.location || "Unknown location").slice(0, 5);
    const statuses = tally((i) => i.dispatchStatus || "Unknown");
    // one bar per calendar day, up to the last 30 days that have records
    const dates = records.map((i) => i.date).filter(Boolean).sort();
    const days = [];
    if (dates.length) {
      const end = new Date(`${dates[dates.length - 1]}T00:00`);
      const first = new Date(`${dates[0]}T00:00`);
      const start = new Date(Math.max(first, end - 29 * 86400000));
      for (const d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) { const key = localDateKey(d); days.push([key, records.filter((i) => i.date === key).length]); }
    }
    const peak = Math.max(1, ...days.map(([, n]) => n));
    const dayLabel = (key) => new Date(`${key}T00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    const view = { action: "Needs Action", handled: "Handled", verified: "Verified", false: "False Alerts", all: "All incidents" }[state.logView];
    const filters = [state.logChipToday && "today", state.logSeverities.length && state.logSeverities.map((level) => level.toLowerCase()).join(" + "), state.logStatus !== "All statuses" && state.logStatus.toLowerCase(), state.logSearch && `“${state.logSearch}”`].filter(Boolean);
    const prepared = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date());
    const kpi = (label, value, note, tone = "") => `<div class="report-kpi ${tone}"><span>${label}</span><strong>${value}</strong><small>${note}</small></div>`;
    const body = total ? `
      <div class="report-kpis">
        ${kpi("Incidents", total, `${crashes} ${crashes === 1 ? "crash" : "crashes"} after merging repeat alerts`)}
        ${kpi("High severity", severities[0][1], `${share(severities[0][1])}% of incidents`, "tone-high")}
        ${kpi("Needs Action", open, "Awaiting review or call failed", open ? "tone-open" : "")}
        ${kpi("Handled", total - open - falseAlerts, `${share(total - open - falseAlerts)}% of incidents`)}
        ${kpi("Verified", confirmed, "Confirmed real by an operator")}
        ${kpi("False Alerts", falseAlerts, `${share(falseAlerts)}% of incidents`)}
      </div>
      <section class="report-block"><h3>Severity mix</h3>
        <div class="severity-bar" role="img" aria-label="${severities.map(([sev, n]) => `${sev} ${n}`).join(", ")}">${severities.filter(([, n]) => n).map(([sev, n]) => `<span class="sev-${sev.toLowerCase()}" style="flex-grow:${n}" title="${sev}: ${n}"></span>`).join("")}</div>
        <div class="severity-legend">${severities.map(([sev, n]) => `<span><i class="severity-dot ${sev.toLowerCase()}"></i>${sev}<b>${n}</b><small>${share(n)}%</small></span>`).join("")}</div>
      </section>
      <div class="report-columns">
        <section class="report-block"><h3>Incidents per day</h3>
          ${days.length ? `<div class="report-trend" role="img" aria-label="Incidents per day from ${dayLabel(days[0][0])} to ${dayLabel(days[days.length - 1][0])}">${days.map(([key, n]) => `<span title="${dayLabel(key)}: ${n}" style="--h:${(n / peak) * 100}%"${n ? "" : ' class="zero"'}></span>`).join("")}</div>
          <div class="report-axis"><span>${dayLabel(days[0][0])}</span><span>${dayLabel(days[days.length - 1][0])}</span></div>` : `<p class="report-empty">No dated records in this range.</p>`}
        </section>
        <section class="report-block"><h3>Top locations</h3>
          <ol class="report-places">${places.map(([name, n]) => `<li><span>${escapeHtml(name)}</span><b>${n}</b><i style="--w:${(n / places[0][1]) * 100}%"></i></li>`).join("")}</ol>
        </section>
      </div>
      <section class="report-block"><h3>Status</h3><div class="report-statuses">${statuses.map(([st, n]) => `<span>${statusPill(st)}<b>${n}</b></span>`).join("")}</div></section>`
      : `<div class="empty-state report-empty"><span class="empty-icon">${icon("search", 19)}</span><strong>No incidents in this view</strong><small>Change the tab or filters on Incident logs, then create the report again.</small></div>`;
    return `<div class="modal-backdrop" data-action="close-modal"><section class="modal-card report-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
      <header class="report-head"><div><span class="modal-kicker">Incident report · ${escapeHtml(datasetLabel())}</span><h2 id="modal-title">${escapeHtml(state.logDate ? dayLabel(state.logDate) : state.logRange)}</h2><p>${escapeHtml(view)}${filters.length ? ` · ${escapeHtml(filters.join(", "))}` : ""} · prepared by ${escapeHtml(who().name)}, ${escapeHtml(prepared)}</p></div><button class="icon-button" data-action="close-modal" aria-label="Close dialog">${icon("close", 18)}</button></header>
      <div class="report-body">${body}</div>
      <footer class="report-actions"><span>The CSV has every detector field for each record.</span><button class="button button-secondary" data-action="print-report" ${total ? "" : "disabled"}>${icon("external", 15)} Print or save PDF</button><button class="button button-primary" data-action="download-report" ${total ? "" : "disabled"}>${icon("download", 15)} Download CSV</button></footer>
    </section></div>`;
  }

  function cameraEditModal() {
    const camera = state.cameraEditId ? getCamera(state.cameraEditId) : null;
    const places = [...new Set([...state.locations.map((l) => l.name), camera?.location].filter(Boolean))];
    const status = camera?.status || "live";
    return `<div class="modal-backdrop" data-action="close-modal"><section class="modal-card camera-setup-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
      <div class="modal-header"><div><span class="modal-kicker">${camera ? escapeHtml(camera.id) : "New camera"}</span><h2 id="modal-title">${camera ? "Camera settings" : "Set up a camera"}</h2></div><button class="icon-button" data-action="close-modal" aria-label="Close dialog">${icon("close", 18)}</button></div>
      <form id="camera-edit-form" novalidate>
        ${camera ? "" : `<label class="form-field">Camera ID<input name="camera_id" maxlength="32" placeholder="CAM-009" required autocomplete="off"/><small class="field-hint">Use the same ID as the detector, so its alerts land on this camera.</small><small class="field-error" data-error="camera_id" role="alert"></small></label>`}
        <label class="form-field">Camera name<input name="name" maxlength="80" value="${escapeHtml(camera?.name || "")}" placeholder="e.g. Rizal Avenue · northbound" required/><small class="field-error" data-error="name" role="alert"></small></label>
        <div class="form-pair"><label class="form-field">Area<input name="location" list="cam-area-list" maxlength="120" value="${escapeHtml(camera?.location || "")}" placeholder="Type any place, e.g. Makati, EDSA" autocomplete="off"/><datalist id="cam-area-list">${places.map((name) => `<option value="${escapeHtml(name)}"></option>`).join("")}</datalist><small class="field-hint">Pick a saved area or type a new one.</small></label>
        <label class="form-field">Status<select name="status">${["live", "maintenance", "offline"].map((v) => `<option value="${v}" ${v === status ? "selected" : ""}>${titleCase(v)}</option>`).join("")}</select>${icon("chevron", 13)}</label></div>
        <label class="form-field">Camera RTSP address or YouTube live link<input name="rtsp_url" maxlength="500" value="${escapeHtml(state.cameraSources[camera?.id]?.rtsp_url || "")}" placeholder="rtsp://user:password@192.168.1.64:554/Streaming/Channels/101 or https://www.youtube.com/watch?v=…" autocomplete="off" spellcheck="false"/><small class="field-hint">${state.alertSettings?.stream_gateway_url || state.gateways.length ? "The camera gateway picks it up within about 10 seconds and fills in the stream address below. A YouTube link must be a live stream: public traffic cameras work." : "Needs the camera gateway running next to the cameras: see Settings › Integrations › Camera gateway."} Only admins can see this address.</small><small class="field-error" data-error="rtsp_url" role="alert"></small></label>
        ${state.gateways.length > 1 || camera?.gatewayId ? `<label class="form-field">Gateway<select name="gateway_id"><option value="">Automatic: the primary gateway${primaryGateway() ? ` (${escapeHtml(primaryGateway().name)})` : ""}</option>${state.gateways.map((g) => `<option value="${escapeHtml(g.id)}" ${g.id === camera?.gatewayId ? "selected" : ""}>${escapeHtml(g.name)}${g.platform ? ` · ${OS_NAME[g.platform] || g.platform}` : ""}${g.is_primary ? " · primary" : ""}</option>`).join("")}</select>${icon("chevron", 13)}<small class="field-hint">The PC that relays this camera and runs the accident AI on it. Pick the one on the camera's network (an RTSP camera) or with spare capacity (a YouTube stream).</small></label>` : ""}
        ${state.cameras.some((c) => c.pedestriansReady) ? `<div class="form-field ped-setting"><label class="toggle-field"><input type="checkbox" name="detect_pedestrians" ${camera?.detectPedestrians ? "checked" : ""}/><span class="toggle" aria-hidden="true"></span><span class="toggle-text">Also watch for vehicles hitting pedestrians</span></label><small class="field-hint">Off by default. Alerts when a vehicle reaches a person on foot and they go down or are thrown. Leave it off on very crowded sidewalks until you have checked it there. The scanner restarts (about 10 s) when you change it.</small></div>` : ""}
        <details class="form-more" ${camera?.streamUrl && !state.cameraSources[camera?.id] ? "open" : ""}><summary>Stream address (filled in by the gateway)</summary>
        <label class="form-field">Stream address<input name="stream_url" type="url" maxlength="500" value="${escapeHtml(camera?.streamUrl || "")}" placeholder="https://cams.example.org/cam9/index.m3u8" autocomplete="off"/><small class="field-hint">Only for cameras that already have an HTTPS address of their own (HLS .m3u8, MP4/WebM or MJPEG). With an RTSP address above, leave this to the gateway.</small><small class="field-error" data-error="stream_url" role="alert"></small></label>
        <label class="form-field">AI vision address <span class="muted">(optional)</span><input name="stream_ai_url" type="url" maxlength="500" value="${escapeHtml(camera?.streamAiUrl || "")}" placeholder="https://cams.example.org/cam9-ai/index.m3u8" autocomplete="off"/><small class="field-hint">The same feed with the detector's boxes drawn on it. When set, Footage shows a Camera / AI vision switch.</small><small class="field-error" data-error="stream_ai_url" role="alert"></small></label></details>
        <fieldset class="cam-place"><legend>Map position</legend>
          <div class="cam-place-tools"><button type="button" class="button button-secondary" data-action="cam-my-location">${PERSON_SVG} Use my location</button><small id="cam-place-note" class="field-hint">Click the map or drag the pin. A relay address with a location fills this in by itself.</small></div>
          <div id="cam-place-map" class="cam-place-map" aria-label="Click to place the camera"></div>
          <div class="form-pair"><label class="form-field">Latitude<input name="lat" type="number" step="any" min="-90" max="90" value="${camera?.lat ?? ""}" placeholder="13.7565"/><small class="field-error" data-error="lat" role="alert"></small></label><label class="form-field">Longitude<input name="lng" type="number" step="any" min="-180" max="180" value="${camera?.lng ?? ""}" placeholder="121.0583"/></label></div>
        </fieldset>
        <div class="modal-actions">${camera ? `<button type="button" class="button button-danger-quiet" data-action="ask-delete-camera" data-camera="${escapeHtml(camera.id)}">${icon("trash", 15)} Delete</button><span class="modal-actions-gap"></span>` : ""}<button type="button" class="button button-secondary" data-action="close-modal">Cancel</button><button type="submit" class="button button-primary">${camera ? "Save camera" : `Add camera ${icon("arrow", 14)}`}</button></div>
      </form></section></div>`;
  }

  async function deleteCamera(id) {
    const camera = getCamera(id);
    if (!camera) return;
    state.modal = null;
    if (state.selectedCamera === id) state.selectedCamera = state.cameras.find((c) => c.id !== id)?.id || "";
    if (!window.ACCISENSE_DATA?.enabled) {   // fixtures: this browser session only
      state.cameras = state.cameras.filter((c) => c.id !== id);
      renderApp();
      showToast("Camera deleted", `${id} was removed from this demo session.`);
      return;
    }
    await opsWrite(() => window.ACCISENSE_DATA.write("PATCH", "cameras", `?id=eq.${encodeURIComponent(id)}`, { removed_at: new Date().toISOString(), status: "offline" }), `${id} deleted`);
  }

  const YOUTUBE_LINK = /^https:\/\/(www\.|m\.)?(youtube\.com\/(watch\?v=|live\/|@)|youtu\.be\/)\S+$/i;   // same rule as the database
  async function saveCamera(form) {
    const f = form.elements;
    const editing = state.cameraEditId;
    const row = { name: f.name.value.trim(), location: f.location.value.trim() || null, status: f.status.value, stream_url: f.stream_url.value.trim() || null,
      ...(f.stream_ai_url ? { stream_ai_url: f.stream_ai_url.value.trim() || null } : {}),
      ...(f.detect_pedestrians ? { detect_pedestrians: f.detect_pedestrians.checked } : {}),
      ...(f.gateway_id ? { gateway_id: f.gateway_id.value || null } : {}) };
    const rtsp = f.rtsp_url.value.trim();
    const hadRtsp = Boolean(editing && state.cameraSources[editing]);
    const errors = {
      name: row.name ? "" : "Enter a camera name.",
      rtsp_url: !rtsp || /^rtsps?:\/\/\S+$/i.test(rtsp) || YOUTUBE_LINK.test(rtsp) ? "" : "Use an RTSP address (rtsp://user:password@192.168.1.64:554/stream1) or a YouTube live link (https://www.youtube.com/watch?v=…).",
      stream_url: !row.stream_url ? "" : /^rtsps?:/i.test(row.stream_url) ? "Browsers cannot play RTSP. Put a gateway (MediaMTX or go2rtc) in front and use its HTTPS HLS address."
        : /^https:\/\/\S+$/i.test(row.stream_url) ? "" : "Use an https:// address: the dashboard is served over HTTPS, so browsers block plain http video.",
      stream_ai_url: !row.stream_ai_url ? "" : /^https:\/\/\S+$/i.test(row.stream_ai_url) ? "" : "Use an https:// address, like the stream address."
    };
    // the area's description and map position travel with it (also when an existing camera moves to another area)
    const area = state.locations.find((l) => l.name === row.location);
    // a typed new area has no saved description: drop the old area's, the map position comes from lat/lng
    if (!editing || getCamera(editing)?.location !== row.location) Object.assign(row, { location_description: area?.description || null, x: area?.x ?? null, y: area?.y ?? null });
    if (!editing) {
      row.id = f.camera_id.value.trim();   // not "id": a field named id would shadow form.id
      errors.camera_id = !/^[A-Za-z0-9_-]{2,32}$/.test(row.id) ? "Use 2 to 32 letters, digits, - or _." : getCamera(row.id) ? "A camera with this ID already exists." : "";
    }
    const lat = f.lat.value.trim(), lng = f.lng.value.trim();
    errors.lat = !lat && !lng ? "" : !(Math.abs(Number(lat)) <= 90 && Math.abs(Number(lng)) <= 180 && lat && lng) ? "Enter both, or place the pin on the map." : "";
    if (lat && lng && !errors.lat) Object.assign(row, { lat: Number(lat), lng: Number(lng) });
    const old = editing && getCamera(editing);
    const moved = row.lat != null && (!old || old.lat !== row.lat || old.lng !== row.lng);
    Object.entries(errors).forEach(([field, message]) => {
      const box = $(`[data-error="${field}"]`, form);
      if (box) box.textContent = message;
      f[field]?.classList.toggle("invalid", Boolean(message));
      f[field]?.setAttribute("aria-invalid", String(Boolean(message)));
    });
    if (Object.values(errors).some(Boolean)) return;
    form.querySelector("button[type=submit]").disabled = true;
    state.modal = null;
    if (!editing) { state.selectedCamera = row.id; state.footageLive = true; state.page = "footage"; }   // the reload after saving shows it
    if (!rtsp && hadRtsp && row.stream_url === state.cameras.find((c) => c.id === editing)?.streamUrl) row.stream_url = null;   // the gateway's address goes with the RTSP address
    const saved = await opsWrite(async () => {
      const id = editing || row.id;
      if (editing) await window.ACCISENSE_DATA.write("PATCH", "cameras", `?id=eq.${encodeURIComponent(editing)}`, row);
      else await window.ACCISENSE_DATA.write("POST", "cameras", "", row);
      if (rtsp) await window.ACCISENSE_DATA.write("POST", "camera_sources", "?on_conflict=camera_id", { camera_id: id, rtsp_url: rtsp, updated_at: new Date().toISOString() }, "resolution=merge-duplicates,return=minimal");
      else if (hadRtsp) await window.ACCISENSE_DATA.write("DELETE", "camera_sources", `?camera_id=eq.${encodeURIComponent(id)}`);
      if (moved) window.ACCISENSE_DATA.alerts({ action: "routes", camera_ids: [id] }).catch(() => {});   // road distances to responders from the new spot
    }, editing ? "Camera saved" : "Camera added");
    if (saved && moved && isLive()) importOsmResponders([{ id: editing || row.id, lat: row.lat, lng: row.lng }]);   // its nearby responders and their numbers
  }

  // ===== Training page: short A-or-B questions; every answer teaches the system. The primary gateway asks the vehicle
  // questions (training_sync.py, from the 15 s camera samples) and collects all answers every 10 minutes. =====
  // The types operators can give a vehicle: the street as it is here, not only the detector's four COCO types. Keys 1-9, 0.
  // tricycle includes e-trikes; multicab = the small Suzuki-type utility vans and pickups; pedicab = a bicycle with a sidecar.
  const VEHICLE_TYPES = ["car", "motorcycle", "tricycle", "jeepney", "multicab", "van", "bus", "truck", "bicycle", "pedicab"];
  const typeKey = (i) => (i === 9 ? "0" : String(i + 1));
  const training = { tab: "vehicles", items: [], answered: 0, loaded: false, loading: false, error: "", kind: null, last: null, done: 0, guide: false };
  async function loadTrainingItems() {
    if (!isLive()) return;
    training.loading = true;
    try {
      const data = await window.ACCISENSE_DATA.loadTraining();
      Object.assign(training, { items: data.items, answered: data.answered, loaded: true, error: "" });
    } catch (error) { training.error = String(error?.message || error); }
    training.loading = false;
    if (state.page === "training") renderPage();
  }
  const openIncidents = () => state.incidents.filter((i) => !i.verdict && !i.isTest && i.clipUrl && !skippedIncidents.has(i.id)).sort((x, y) => incidentTime(y) - incidentTime(x));
  function trainingPage() {
    const vehicles = training.items, incidents = openIncidents();
    const tabs = `<div class="segmented pill-tabs training-tabs" data-seg="training-tab"><span class="seg-indicator" aria-hidden="true"></span><span class="seg-hover" aria-hidden="true"></span>${[["vehicles", "Is it a vehicle?", vehicles.length], ["incidents", "Was it an accident?", incidents.length]].map(([key, label, n]) => `<button class="${training.tab === key ? "selected" : ""}" data-action="training-tab" data-tab="${key}">${label} <span>${n}</span></button>`).join("")}</div>`;
    const head = `${pageHeading("Training", tabs)}<p class="page-lead">Answer what the system was unsure about: each answer goes into its training and test sets (collected every 10 minutes). Keys: <kbd>A</kbd> / <kbd>B</kbd> to answer, <kbd>S</kbd> to skip${training.tab === "vehicles" ? ", <kbd>1</kbd>–<kbd>0</kbd> to give the vehicle type (tricycle, jeepney, multicab…)" : ""}.${training.answered || training.done ? ` <strong>${training.answered + training.done}</strong> answered so far.` : ""}</p>`;
    if (!isLive()) return `${head}<div class="panel empty-state"><span class="empty-icon">${icon("training", 19)}</span><strong>Sign in to the live workspace</strong><small>Questions come from the live cameras.</small></div>`;
    const edit = can("operator");
    const card = training.tab === "vehicles" ? vehicleCard(vehicles[0], edit) : incidentCard(incidents[0], edit);
    return `${head}${training.error ? `<div class="panel empty-state"><strong>Could not load the questions</strong><small>${escapeHtml(training.error)}</small></div>` : card}`;
  }
  const undoButton = () => (training.last ? `<button class="text-button" data-action="training-undo">${icon("refresh", 14)} Undo last answer</button>` : "");
  function vehicleCard(item, edit) {
    if (training.loading && !training.loaded) return `<div class="panel empty-state"><strong>Loading questions…</strong></div>`;
    if (!item) return `<div class="panel empty-state"><span class="empty-icon">${icon("check", 19)}</span><strong>No vehicle questions right now</strong><small>The gateway asks new ones from the camera samples every 10 minutes.</small>${undoButton()}</div>`;
    const type = training.kind && training.kind.id === item.id ? training.kind.value : item.guess;
    const camera = getCamera(item.camera_id);
    return `<section class="panel training-card" data-item="${escapeHtml(item.id)}">
      <div class="training-picture"><img src="${escapeHtml(item.imageUrl)}" alt="The spot the detector was unsure about, boxed in yellow"/>${item.frameUrl ? `<a class="training-frame-link" href="${escapeHtml(item.frameUrl)}" target="_blank" rel="noopener">${icon("fullscreen", 13)} Whole frame</a>` : ""}</div>
      <div class="training-body">
        <span class="modal-kicker">${escapeHtml(item.camera_id || "")}${camera ? ` · ${escapeHtml(camera.name)}` : ""}${item.note ? ` · ${escapeHtml(item.note)}` : ""}</span>
        <h2>Is the thing in the yellow box a vehicle?</h2>
        <p class="muted">The detector thought: <strong>${escapeHtml(item.guess || "vehicle")}</strong> (${Math.round((item.confidence || 0) * 100)}% sure).</p>
        <div class="training-answers"><button class="button button-primary training-a" data-action="training-answer" data-answer="yes" ${edit ? "" : "disabled"}><kbd>A</kbd> Yes, a vehicle</button><button class="button button-secondary training-b" data-action="training-answer" data-answer="no" ${edit ? "" : "disabled"}><kbd>B</kbd> No</button><button class="button button-quiet" data-action="training-answer" data-answer="skip" ${edit ? "" : "disabled"}><kbd>S</kbd> Not sure</button></div>
        <div class="training-types" role="radiogroup" aria-label="Vehicle type, if yes">${VEHICLE_TYPES.map((v, i) => `<button role="radio" aria-checked="${v === type}" class="${v === type ? "selected" : ""}" data-action="training-type" data-type="${v}"><kbd>${typeKey(i)}</kbd> ${v}</button>`).join("")}<button type="button" class="training-guide-button ${training.guide ? "open" : ""}" data-action="training-guide" aria-expanded="${training.guide}" aria-controls="vehicle-guide" aria-label="Examples of each vehicle type" title="What each type looks like">${icon("info", 16)}</button></div>
        ${training.guide ? vehicleGuide() : ""}
        <div class="training-foot"><small class="muted">${training.items.length - 1} more waiting${edit ? "" : " · operators and admins answer"}</small>${undoButton()}</div>
      </div></section>`;
  }
  // The "i" next to the types: what each answer should look like, with real examples from these cameras, so every
  // operator answers the same way (most mix-ups: jeepney vs multicab vs van, and a tricycle called a motorcycle).
  const VEHICLE_GUIDE = {
    car: "Sedan, hatchback, SUV or pickup used as a private car.",
    motorcycle: "Two wheels and an engine, with or without riders. Nothing attached at the side.",
    tricycle: "Motorcycle with a sidecar or cab for passengers or cargo. E-trikes count as tricycles too.",
    jeepney: "Passenger jeep (PUJ): long body, open at the back, passengers on side benches.",
    multicab: "Small boxy Suzuki-type mini pickup or mini van, shorter than a car.",
    van: "Closed van: Hiace, Urvan, L300 FB, panel van.",
    bus: "Large passenger bus.",
    truck: "Cargo truck: box, flatbed or tanker, bigger than a pickup.",
    bicycle: "Pedal bicycle without a sidecar.",
    pedicab: "Pedal bicycle with a sidecar (padyak).",
    not_vehicle: "Answer No for these: stalls, tarps, umbrellas, signs, fences, piles of goods.",
  };
  const GUIDE_PICS = { car: 2, motorcycle: 2, tricycle: 2, jeepney: 2, multicab: 2, van: 2, bus: 0, truck: 2, bicycle: 2, pedicab: 2, not_vehicle: 2 };
  function vehicleGuide() {
    const card = (type) => `<figure class="guide-item"><figcaption><strong>${type === "not_vehicle" ? "Not a vehicle" : escapeHtml(type)}</strong><span>${escapeHtml(VEHICLE_GUIDE[type])}</span></figcaption>${GUIDE_PICS[type] ? `<div class="guide-pics">${Array.from({ length: GUIDE_PICS[type] }, (_, n) => `<img src="src/assets/vehicle-types/${type.replace("_", "-")}-${n + 1}.jpg" alt="Example: ${type === "not_vehicle" ? "not a vehicle" : escapeHtml(type)}" loading="lazy" width="200" height="150"/>`).join("")}</div>` : `<div class="guide-pics guide-none">No example from these cameras yet</div>`}</figure>`;
    return `<div class="vehicle-guide" id="vehicle-guide" role="region" aria-label="What each vehicle type looks like"><div class="guide-head"><strong>What each type looks like</strong><button type="button" class="icon-button tiny" data-action="training-guide" aria-label="Close the examples">${icon("close", 14)}</button></div><div class="guide-grid">${[...VEHICLE_TYPES, "not_vehicle"].map(card).join("")}</div></div>`;
  }
  function incidentCard(incident, edit) {
    if (!incident) return `<div class="panel empty-state"><span class="empty-icon">${icon("check", 19)}</span><strong>Every incident with a clip is answered</strong><small>New alerts appear here.</small>${undoButton()}</div>`;
    return `<section class="panel training-card" data-incident="${escapeHtml(incident.id)}">
      <div class="training-picture"><video id="training-clip" controls muted autoplay loop playsinline preload="metadata" src="${escapeHtml(clipSrc(incident))}" ${clipData(incident)}${incident.snapshotUrl ? ` poster="${escapeHtml(incident.snapshotUrl)}"` : ""}></video></div>
      <div class="training-body">
        <span class="modal-kicker">${escapeHtml(incident.id)} · ${escapeHtml(incident.cameraId)} · ${escapeHtml(relativeTime(incident))}</span>
        <h2>Was this a real accident?</h2>
        <p class="muted">The system reported: <strong>${escapeHtml(incident.type)}</strong>, ${escapeHtml(incident.severity.toLowerCase())} severity. The crash should be about 10 s into the clip.</p>
        <div class="training-answers"><button class="button button-primary training-a" data-action="training-verdict" data-verdict="real" ${edit ? "" : "disabled"}><kbd>A</kbd> Real accident</button><button class="button button-secondary training-b" data-action="training-verdict" data-verdict="false_alarm" ${edit ? "" : "disabled"}><kbd>B</kbd> False alarm</button><button class="button button-quiet" data-action="training-verdict" data-verdict="skip" ${edit ? "" : "disabled"}><kbd>S</kbd> Skip</button></div>
        <div class="training-foot"><small class="muted">${openIncidents().length - 1} more waiting</small>${undoButton()}</div>
      </div></section>`;
  }
  function attachTrainingClip() { $("#training-clip")?.play?.().catch(() => {}); }
  const skippedIncidents = new Set();
  async function answerVehicle(value) {
    const item = training.items[0];
    if (!item || !can("operator")) return;
    const cls = value === "yes" ? (training.kind?.id === item.id ? training.kind.value : item.guess) : null;
    training.items.shift();
    training.kind = null;
    renderPage();
    try {
      await window.ACCISENSE_DATA.answerTraining(item.id, value, cls);
      training.last = { kind: "vehicle", item };
      if (value !== "skip") training.done += 1;
      renderPage();
    } catch (error) { training.items.unshift(item); renderPage(); showToast("Could not save", String(error?.message || error)); }
  }
  async function answerIncident(value) {
    const incident = openIncidents().find((i) => !skippedIncidents.has(i.id));
    if (!incident || !can("operator")) return;
    if (value === "skip") { skippedIncidents.add(incident.id); training.last = { kind: "skip", id: incident.id }; renderPage(); return; }
    try {
      await window.ACCISENSE_DATA.rpc("set_incident_verdict", { p_id: incident.id, p_verdict: value });
      incident.verdict = value;
      training.last = { kind: "incident", id: incident.id };
      training.done += 1;
      renderPage();
    } catch (error) { showToast("Could not save", String(error?.message || error)); }
  }
  async function undoTraining() {
    const last = training.last;
    training.last = null;
    if (!last) return;
    try {
      if (last.kind === "vehicle") { await window.ACCISENSE_DATA.answerTraining(last.item.id, null); training.items.unshift(last.item); training.done = Math.max(0, training.done - 1); }
      else if (last.kind === "incident") { await window.ACCISENSE_DATA.rpc("set_incident_verdict", { p_id: last.id, p_verdict: null }); const i = getIncident(last.id); if (i) i.verdict = ""; training.done = Math.max(0, training.done - 1); }
      else skippedIncidents.delete(last.id);
      renderPage();
    } catch (error) { showToast("Could not undo", String(error?.message || error)); }
  }
  document.addEventListener("keydown", (event) => {
    if (state.page !== "training" || event.ctrlKey || event.metaKey || event.altKey || event.target.closest?.("input, textarea, select, [contenteditable]")) return;
    const key = event.key.toLowerCase();
    if (training.tab === "vehicles" && /^[0-9]$/.test(key) && training.items[0]) { const v = VEHICLE_TYPES[key === "0" ? 9 : Number(key) - 1]; if (v) { training.kind = { id: training.items[0].id, value: v }; renderPage(); } return; }
    const value = { a: training.tab === "vehicles" ? "yes" : "real", b: training.tab === "vehicles" ? "no" : "false_alarm", s: "skip" }[key];
    if (!value) return;
    event.preventDefault();
    if (training.tab === "vehicles") answerVehicle(value); else answerIncident(value);
  });

  // ===== Was it a real accident? The answer trains the system: the primary gateway collects answered incidents' clips
  // every 10 minutes into its test sets (training_sync.py). Operators and admins answer; a second click clears it. =====
  function verdictBox(incident) {
    if (!isLive() || incident.isTest) return "";
    const v = incident.verdict, edit = can("operator");
    const button = (value, label, glyph) => `<button class="button ${v === value ? "button-primary" : "button-secondary"} verdict-${value}" data-action="set-verdict" data-id="${escapeHtml(incident.id)}" data-verdict="${value}" aria-pressed="${v === value}" ${edit ? "" : "disabled"}>${icon(glyph, 15)} ${label}</button>`;
    const note = v === "real" ? "Marked as a real accident: its clip joins the crash examples." : v === "false_alarm" ? "Marked as a false alarm: its clip joins the no-accident examples."
      : edit ? "Your answer teaches the system. Click again to undo." : "An operator answers this.";
    return `<div class="drawer-section verdict-box"><h3>Was this a real accident?</h3><div class="verdict-buttons">${button("real", "Real accident", "alert")}${button("false_alarm", "False alarm", "close")}</div><small class="muted">${note}</small></div>`;
  }
  async function setVerdict(id, value) {
    const incident = getIncident(id);
    if (!incident) return;
    const next = incident.verdict === value ? null : value;
    try {
      await window.ACCISENSE_DATA.rpc("set_incident_verdict", { p_id: id, p_verdict: next });
      incident.verdict = next || "";
      renderApp();
      showToast(next ? "Answer saved" : "Answer removed", next ? `${id} is marked as ${next === "real" ? "a real accident" : "a false alarm: it moves to False Alerts"}.` : `${id} has no answer now.`);
    } catch (error) { showToast("Could not save", String(error?.message || error)); }
  }

  function openIncident(id) {
    rememberVisit({ kind: "incident", id });
    state.drawerIncidentId = id;
    state.alertResponderId = null;
    loadNearest(getIncident(id)?.cameraId);
    state.modal = null;
    renderOverlay();
  }
  function openModal(name) {
    state.modal = name;
    renderApp();
  }
  // The new theme spreads out in a circle from the button that was pressed (View Transitions where supported).
  // Only the theme button and the Appearance cards depend on the theme, so the page (and a loaded map) stays as it is.
  function toggleTheme(theme, origin = $(".theme-switch .selected")) {
    const pref = theme || (state.theme === "dark" ? "light" : "dark");
    const next = pref === "system" ? (DARK_QUERY.matches ? "dark" : "light") : pref;
    const changed = pref !== state.themePref;
    state.themePref = pref;
    safeStore.set("themeMode", pref);
    if (next === state.theme) { syncThemeSwitch(); if (changed && state.page === "settings" && !state.gate) renderPage(); return; }
    const apply = () => {
      state.theme = next;
      document.body.dataset.theme = next;
      syncThemeSwitch();
      if (state.page === "settings" && !state.gate) renderPage();
    };
    const done = () => { if (!state.gate && origin) showToast(pref === "system" ? `Following the system: ${next}` : `${next === "dark" ? "Dark" : "Light"} theme enabled`); };
    if (!document.startViewTransition || reducedMotion()) { apply(); done(); return; }
    const box = origin?.getBoundingClientRect();
    const x = box ? box.left + box.width / 2 : innerWidth - 60;
    const y = box ? box.top + box.height / 2 : 34;
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    document.documentElement.classList.add("theme-switching");
    const transition = document.startViewTransition(apply);
    transition.ready.then(() => document.documentElement.animate(
      { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
      { duration: 560, easing: "cubic-bezier(.2, .7, .2, 1)", pseudoElement: "::view-transition-new(root)" }
    )).catch(() => {});
    transition.finished.finally(() => { document.documentElement.classList.remove("theme-switching"); done(); });
  }
  let lastDataSignature = "";
  async function loadLiveData() {
    if (!window.ACCISENSE_DATA?.enabled || !state.staff) return false;
    const epoch = authEpoch;
    let fresh = [];
    let camerasChanged = true;
    try {
      const [data, ops] = await Promise.all([window.ACCISENSE_DATA.load(), window.ACCISENSE_DATA.loadOps()]);
      if (epoch !== authEpoch) return false;
      if (!window.ACCISENSE_DATA.currentUser()) { signOutToGate(true); return false; }   // the session ended (expired or signed out elsewhere)
      data.ops = ops;
      const recovered = state.dataMode === "error";
      state.dataMode = "live";
      state.dataError = "";
      state.dataLoadedAt = new Date();
      const signature = JSON.stringify(data, (key, value) => (["linkStats", "stats", "seen_at", "public_check"].includes(key) ? undefined : value));   // gateway load changes every 10 s: System status redraws it alone
      data.cameras.forEach((fresh) => { const current = getCamera(fresh.id); if (current) current.linkStats = fresh.linkStats; });
      state.gateways = data.ops.gateways || [];
      drawSystem();
      if (signature === lastDataSignature && !recovered) { refreshSignals(); return true; }    // nothing new: keep the page (and any typing) as it is
      lastDataSignature = signature;
      camerasChanged = JSON.stringify(data.cameras) !== JSON.stringify(state.cameras);
      state.incidents = data.incidents;
      state.cameras = data.cameras;   // live: an empty camera table means no cameras, never the demo fixtures
      state.runs = data.runs;
      state.events = data.events;
      state.responders = (data.ops.responders || []).filter((r) => r.source !== "demo");   // hackathon demo phones live on the Hackathon tab only
      state.demoPhones = (data.ops.responders || []).filter((r) => r.source === "demo").sort((a, b) => a.name.localeCompare(b.name));
      state.alertSettings = data.ops.settings;
      drawSystem();
      state.cameraSources = Object.fromEntries((data.ops.sources || []).map((row) => [row.camera_id, row]));
      state.gateways = data.ops.gateways || [];
      state.alertLog = data.ops.notifications;
      fresh = syncIncidentFeed();
      state.auth = window.ACCISENSE_DATA.currentUser();
      if (!getCamera(state.selectedCamera)) state.selectedCamera = state.cameras[0]?.id || "";
    } catch (error) {
      if (epoch !== authEpoch) return false;
      if (/HTTP 40[13]|JWT|permission denied/i.test(error.message) && window.ACCISENSE_DATA.enabled) {
        state.staff = await window.ACCISENSE_DATA.loadMe().catch(() => state.staff);   // unreachable: keep the session, the next refresh retries
        if (!state.staff) { state.gate = window.ACCISENSE_DATA.currentUser() ? "no-access" : "login"; renderGate(); return true; }
      }
      console.error("[accisense] Supabase load failed:", error);
      state.dataMode = "error";
      state.dataError = error.message;
    }
    // On Footage a stream or clip may be playing: refresh only the bars around it unless the cameras changed.
    const typing = document.activeElement?.matches?.("input:not([type=radio], [type=checkbox]), textarea, select") && document.activeElement.closest("form, #page-content, #overlay-root");
    if (typing) { lastDataSignature = ""; refreshChrome(); }
    else if (state.page === "footage" && !camerasChanged && state.dataMode === "live" && !state.modal && $("#page-content")) refreshChrome();
    else renderApp();
    if (fresh.length) announceIncidents(fresh);
    return true;
  }

  function refreshChrome() {
    const bar = $(".topbar");
    if (bar && !bar.contains(document.activeElement)) bar.outerHTML = topbar();
    syncSidebar();
    if (!$("#overlay-root")?.contains(document.activeElement)) renderOverlay();
  }

  // ===== Live alerts in the browser: the bell lists the newest incidents; new ones raise a pop-up and, if
  // turned on, a tone for high severity. SMS and calls are separate (the alerts Edge Function). =====
  const APP_TITLE = document.title;
  let knownIncidentIds = null;   // null until the first load, so signing in does not alert for old records
  // Removed notifications stay removed (by id) in this browser; new incidents still arrive.
  function dismissNotices(ids) {
    const gone = new Set([...safeStore.get("dismissedNotices", []), ...ids]);
    safeStore.set("dismissedNotices", [...gone].slice(-500));
    markSeen(ids);
    state.notifications = state.notifications.filter((item) => !gone.has(item.id));
    syncTitle();
  }
  function markSeen(ids) {
    const seen = new Set(safeStore.get("seenIncidents", []));
    ids.forEach((id) => seen.add(id));
    safeStore.set("seenIncidents", [...seen].filter((id) => getIncident(id)));   // only ids still loaded: the list stays small
    syncTitle();
  }
  const syncTitle = () => { const unread = state.notifications.filter((n) => n.unread).length; document.title = unread ? `(${unread}) ${APP_TITLE}` : APP_TITLE; };
  // when the record reached the database (to the millisecond); the minute-level detection time for older records
  const noticeTime = (i) => { const t = Date.parse(i.createdAt || ""); return Number.isFinite(t) ? t : incidentTime(i); };
  function syncIncidentFeed() {
    if (!safeStore.get("seenIncidents", null)) safeStore.set("seenIncidents", state.incidents.map((i) => i.id));   // first visit: nothing is new yet
    const seen = new Set(safeStore.get("seenIncidents", []));
    const newest = [...state.incidents].sort((a, b) => incidentTime(b) - incidentTime(a));
    const dismissed = new Set(safeStore.get("dismissedNotices", []));
    // "Clear all" / "Mark all read" cover EVERY incident up to that moment, not only the 40 the bell lists: with 300+
    // incidents, clearing the 40 shown used to pull the next 40 older (unread) ones in, and the count came back.
    const clearedTo = Number(safeStore.get("noticesClearedTo", 0)), readTo = Math.max(clearedTo, Number(safeStore.get("noticesReadTo", 0)));
    state.notifications = newest.filter((i) => !dismissed.has(i.id) && noticeTime(i) > clearedTo).slice(0, 40).map((i) => ({
      id: i.id, incidentId: i.id, icon: i.severity === "Low" ? "check" : "alert", unread: !seen.has(i.id) && noticeTime(i) > readTo, time: relativeTime(i),
      title: `${i.severity} severity · ${i.location || i.cameraId}`, text: `${i.id} · ${i.dispatchStatus}`
    }));
    const fresh = knownIncidentIds ? newest.filter((i) => !knownIncidentIds.has(i.id)) : [];
    knownIncidentIds = new Set(state.incidents.map((i) => i.id));
    syncTitle();
    return fresh;
  }
  function inQuietHours() {
    if (!state.settings.quietHours) return false;
    const minutes = (hhmm) => { const [h, m] = String(hhmm).split(":").map(Number); return h * 60 + (m || 0); };
    const now = new Date(), at = now.getHours() * 60 + now.getMinutes();
    const from = minutes(state.settings.quietHoursStart || "22:00"), to = minutes(state.settings.quietHoursEnd || "07:00");
    return from <= to ? at >= from && at < to : at >= from || at < to;
  }
  function announceIncidents(fresh) {
    const worst = fresh.find((i) => i.severity === "High") || fresh[0];
    const critical = worst.severity === "High";   // high severity still alerts during quiet hours
    if (!state.settings.realTimeAlerts || (!critical && inQuietHours())) return;
    showToast(fresh.length > 1 ? `${fresh.length} new incidents` : `New ${worst.severity.toLowerCase()} severity incident`, `${worst.location || worst.cameraId} · ${worst.id}`);
    if (state.settings.alertSound) playAlertTone(critical);
  }
  // Browsers only let a page play sound after the person has tapped, clicked or typed in it. That gesture opens the one
  // audio context, which later alerts reuse (also while the tab is in the background). On phones and tablets a touch's
  // pointerdown does NOT count as such a gesture (pointerup / touchend / click do), so listening to pointerdown alone
  // left the sound locked on every touch device. iOS Safari also wants a sound started inside the gesture itself, and
  // suspends the context again when the tab is hidden or a call comes in, so every later gesture re-unlocks it.
  let alertAudio = null, pendingTone = null, soundHintShown = false;
  const audioReady = () => alertAudio && alertAudio.state === "running";
  const unlockAudio = () => {
    try {
      alertAudio ??= new (window.AudioContext || window.webkitAudioContext)();
      if (alertAudio.state !== "running") {
        alertAudio.resume().then(() => { if (pendingTone !== null) { const c = pendingTone; pendingTone = null; scheduleTone(c); } }).catch(() => {});
        const silent = alertAudio.createBufferSource();      // iOS: a (silent) sound inside the gesture unlocks output
        silent.buffer = alertAudio.createBuffer(1, 1, 22050);
        silent.connect(alertAudio.destination);
        silent.start(0);
      }
    } catch { /* no audio */ }
  };
  ["pointerdown", "pointerup", "touchend", "click", "keydown"].forEach((type) => document.addEventListener(type, unlockAudio, { passive: true, capture: true }));
  function playAlertTone(critical = false) {
    try {
      unlockAudio();
      if (audioReady()) { scheduleTone(critical); return; }
      // Not allowed to sound yet (nobody has touched this page since it opened): play it at the first tap instead,
      // and say so once, because a silent alarm looks like a broken one.
      pendingTone = pendingTone === null ? critical : pendingTone || critical;
      clearTimeout(playAlertTone.expire);   // a tap minutes later should not sound an old alarm
      playAlertTone.expire = setTimeout(() => { pendingTone = null; }, 60000);
      alertAudio?.resume().then(() => { if (audioReady() && pendingTone !== null) { const c = pendingTone; pendingTone = null; scheduleTone(c); } }).catch(() => {});
      if (!soundHintShown) { soundHintShown = true; showToast("Alert sound is off until you tap", "Tap or click anywhere on the page once to turn on the alert sound."); }
    } catch { /* no audio device or blocked: the pop-up still shows */ }
  }
  function scheduleTone(critical) {
    try {
      const audio = alertAudio;
      if (!audio) return;
      // high severity: three rising beeps, twice; otherwise two soft beeps
      const notes = critical ? [[0, 880], [0.16, 1175], [0.32, 1568], [0.75, 880], [0.91, 1175], [1.07, 1568]] : [[0, 784], [0.22, 988]];
      for (const [at, freq] of notes) {
        const tone = audio.createOscillator(), gain = audio.createGain();
        tone.type = critical ? "square" : "sine";
        tone.frequency.value = freq;
        const t = audio.currentTime + at;
        gain.gain.setValueAtTime(0.0001, t);
        gain.gain.exponentialRampToValueAtTime(critical ? 0.16 : 0.2, t + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.14);
        tone.connect(gain).connect(audio.destination);
        tone.start(t);
        tone.stop(t + 0.16);
      }
    } catch { /* no audio device or blocked: the pop-up still shows */ }
  }

  const REFRESH_MS = { "30 seconds": 30000, "1 minute": 60000, "5 minutes": 300000 };
  let refreshTimer = null;
  function scheduleLiveRefresh() {
    clearInterval(refreshTimer);
    if (window.ACCISENSE_DATA?.enabled && state.settings.refreshInterval !== "Manual") refreshTimer = setInterval(loadLiveData, REFRESH_MS[state.settings.refreshInterval] || 60000);
  }

  function refreshDashboard() {
    if (state.refreshInProgress) return;
    state.refreshInProgress = true;
    const button = $('[data-action="refresh-dashboard"]');
    if (button) { button.classList.add("is-loading"); button.innerHTML = `${icon("refresh", 15, "spin-icon")} Refreshing…`; }
    const done = (live) => { state.refreshInProgress = false; renderPage(); showToast("Dashboard refreshed", live ? (state.dataMode === "live" ? "Latest detector records loaded." : "Supabase could not be reached.") : "Demo data is up to date."); };
    if (window.ACCISENSE_DATA?.enabled) loadLiveData().then(() => done(true));
    else setTimeout(() => done(false), 680);
  }

  function globalSearchResults(query) {
    const host = $("#search-results");
    if (!host) return;
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) { searchSuggestions(host); return; }
    const hit = (text) => { const t = text.toLowerCase(); return words.every((w) => t.includes(w)); };
    const result = (attrs, glyph, tone, title, note) => `<button data-action="search-result" ${attrs}><span class="search-result-icon ${tone}">${icon(glyph, 14)}</span><span><strong>${escapeHtml(title)}</strong><small>${escapeHtml(note)}</small></span>${icon("chevronRight", 14, "result-go")}</button>`;
    // one group per place in the app, named after where the result opens
    const groups = [];
    const incidents = state.incidents.filter((i) => hit(`${i.id} ${i.location} ${i.locationDescription || ""} ${i.cameraId} ${i.type} ${i.severity} ${i.dispatchStatus}`)).slice(0, 4);
    if (incidents.length) groups.push(["Incident logs", incidents.map((i) => result(`data-kind="incident" data-id="${escapeHtml(i.id)}"`, "alert", "result-alert", i.id, `${i.severity} · ${i.location} · ${i.time}`))]);
    const cameras = state.cameras.filter((c) => hit(`${c.id} ${c.name} ${c.location} ${c.locationDescription || ""}`)).slice(0, 3);
    if (cameras.length) groups.push(["Footage · Cameras", cameras.map((c) => result(`data-kind="camera" data-camera="${escapeHtml(c.id)}"`, "camera", "result-camera", `${c.id} · ${c.name}`, `${c.location}${c.status !== "live" ? ` · ${c.status}` : ""}`))]);
    const responders = (state.responders || []).filter((r) => hit(`${r.name} ${r.type} ${r.address || ""} responder`)).slice(0, 3);
    if (responders.length && can("operator")) groups.push(["Settings › Emergency alerts", responders.map((r) => result(`data-kind="setting" data-tab="Emergency alerts" data-label="${escapeHtml(r.name)}"`, "plus", "result-setting", r.name, `Responder · ${r.type}${r.hotline ? ` · ${r.hotline}` : ""}`))]);
    const byTab = new Map();
    settingsIndex().filter(([tab, label, keys]) => hit(`${label} ${tab} ${keys}`)).forEach(([tab, label, , glyph, note]) => {
      if (!byTab.has(tab)) byTab.set(tab, []);
      byTab.get(tab).push(result(`data-kind="setting" data-tab="${escapeHtml(tab)}" data-label="${escapeHtml(label)}"`, glyph, "result-setting", label, note));
    });
    byTab.forEach((rows, tab) => groups.push([`Settings › ${tab}`, rows.slice(0, 4)]));
    const pages = PAGES.filter(([, label, keys]) => hit(`${label} ${keys}`));
    if (pages.length) groups.push(["Go to", pages.map(([page, label, , glyph]) => result(`data-kind="page" data-page="${page}"`, glyph, "result-page", label, "Page"))]);
    host.innerHTML = groups.length
      ? groups.map(([where, rows]) => `<div class="search-group"><div class="search-result-label">${escapeHtml(where)}</div>${rows.join("")}</div>`).join("")
      : `<div class="search-empty">Nothing found for “${escapeHtml(query)}”</div>`;
    host.hidden = false;
  }

  // Empty search box: where you were recently, and the areas with the most incidents.
  function rememberVisit(entry) {
    const key = `${entry.kind}:${entry.id}`;
    const list = safeStore.get("recentVisits", []).filter((item) => `${item.kind}:${item.id}` !== key);
    safeStore.set("recentVisits", [{ ...entry, at: Date.now() }, ...list].slice(0, 8));
  }
  function searchSuggestions(host) {
    const result = (attrs, glyph, tone, title, note) => `<button data-action="search-result" ${attrs}><span class="search-result-icon ${tone}">${icon(glyph, 14)}</span><span><strong>${escapeHtml(title)}</strong><small>${escapeHtml(note)}</small></span>${icon("chevronRight", 14, "result-go")}</button>`;
    const recent = safeStore.get("recentVisits", []).filter((item) => item.kind !== "incident" || getIncident(item.id)).filter((item) => item.kind !== "camera" || getCamera(item.id)).slice(0, 5).map((item) => {
      if (item.kind === "incident") { const i = getIncident(item.id); return result(`data-kind="incident" data-id="${escapeHtml(i.id)}"`, "alert", "result-alert", i.id, `${i.severity} · ${i.location}`); }
      if (item.kind === "camera") { const c = getCamera(item.id); return result(`data-kind="camera" data-camera="${escapeHtml(c.id)}"`, "camera", "result-camera", `${c.id} · ${c.name}`, c.location); }
      if (item.kind === "setting") return result(`data-kind="setting" data-tab="${escapeHtml(item.id)}" data-label=""`, "settings", "result-setting", item.id, "Settings");
      if (item.kind === "area") return result(`data-kind="area" data-area="${escapeHtml(item.id)}"`, "location", "result-page", item.id, "Area · incident logs");
      const page = PAGES.find(([key]) => key === item.id);
      return page ? result(`data-kind="page" data-page="${page[0]}"`, page[3], "result-page", page[1], "Page") : "";
    }).filter(Boolean);
    const counts = new Map();
    state.incidents.forEach((i) => { if (i.location) counts.set(i.location, (counts.get(i.location) || 0) + 1); });
    const areas = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 4)
      .map(([area, n]) => result(`data-kind="area" data-area="${escapeHtml(area)}"`, "location", "result-page", area, `${n} ${n === 1 ? "incident" : "incidents"}`));
    const groups = [
      recent.length && `<div class="search-group"><div class="search-result-label">Recently visited <button class="search-clear" data-action="clear-recent">Clear</button></div>${recent.join("")}</div>`,
      areas.length && `<div class="search-group"><div class="search-result-label">Suggested areas</div>${areas.join("")}</div>`
    ].filter(Boolean);
    host.innerHTML = groups.length ? groups.join("") : `<div class="search-empty">Type to search incidents, cameras and settings</div>`;
    host.hidden = false;
  }
  // on focus, and on a click into a box that already has focus (after Escape closed the list)
  ["focusin", "click"].forEach((type) => document.addEventListener(type, (event) => { if (event.target.id === "global-search" && !event.target.value.trim()) searchSuggestions($("#search-results")); }));

  const PAGES = [["dashboard", "Dashboard", "home overview metrics summary", "grid"], ["footage", "Footage", "video stream camera recordings clips live", "camera"],
    ["maps", "Incident map", "map location area responders", "pin"], ["logs", "Incident logs", "records history queue reports csv", "list"], ["system", "System status", "servers server cpu ram memory gpu vram usage health gateway pc", "monitor"], ["training", "Training", "train label answer teach vehicle false alarm real accident", "training"], ["settings", "Settings", "preferences options configuration", "settings"]];
  // [tab, the heading or label as shown on the page, extra words people might type, icon, short note]
  function settingsIndex() {
    const live = window.ACCISENSE_DATA?.enabled;
    return [
      ["General", "Dashboard refresh interval", "refresh update reload polling seconds minute", "refresh", "How often new records load"],
      ["General", "Default map layer", "map traffic density layer", "pin", "Layer shown when Maps opens"],
      ["General", "Incident alerts", "popup toast new incident alert", "bell", "Pop-up when a new incident arrives"],
      ["General", "Data source", "supabase backend connection database status", "shield", "Where records come from"],
      ["General", "Detection runs", "detector sjroad runs video processed", "layers", "Videos the detector processed"],
      ...(live ? [
        ["Emergency alerts", "Twilio alerts", "sms text call phone twilio test mode numbers token", "bell", "SMS and calls to responders"],
        ["Emergency alerts", "Camera locations", "latitude longitude coordinates gps position camera", "location", "Where each camera is"],
        ["Emergency alerts", "Emergency responders", "hospital police fire ambulance hotline responder openstreetmap", "plus", "Who gets called"]
      ] : []),
      ["Notifications", "Critical incident alerts", "notification high severity alert", "alert", "Alerts for high severity incidents"],
      ["Notifications", "Sound alerts", "sound tone beep audio", "volume", "Tone for high severity incidents"],
      ["Notifications", "Quiet hours", "night pause mute schedule", "clock", "Pause routine alerts overnight"],
      ["Users", live ? "Staff accounts" : "Team members", "users staff team invite role admin operator viewer password access account", "users", "Who can sign in"],
      ["Integrations", "Connected services", "integrations twilio supabase email gmail map services", "layers", "Status of linked services"],
      ["Appearance", "Appearance", "theme dark mode light mode colors", "sun", "Light or dark theme"],
      ["Appearance", "Compact tables", "density rows spacing compact", "list", "Tighter incident rows"],
      ["Appearance", "Glass interface", "glass blur transparent frosted beta", "spark", "Beta: frosted sidebar and top bar"],
      ["Appearance", "Reduce motion", "animation motion performance slow lag reduce", "spark", "Turn animations off"],
      ["Appearance", "3D depth", "3d depth shadow raised performance flat", "layers", "Raised, shadowed interface"]
    ];
  }

  // After a search jump: bring the matching card or row into view and pulse it once.
  function highlightSearchTarget(label) {
    const wanted = String(label || "").trim().toLowerCase();
    const node = $$("#page-content :is(h2, strong)").find((el) => el.textContent.trim().toLowerCase() === wanted);
    const box = node?.closest(".setting-line, .responder-row, .theme-option, .check-field, .settings-card, .panel");
    if (!box) return;
    if (lenis) lenis.scrollTo(box, { offset: -140, duration: .8 }); else box.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "center" });
    box.classList.remove("search-hit");
    void box.offsetWidth;   // restart the pulse when the same result is opened twice
    box.classList.add("search-hit");
    setTimeout(() => box.classList.remove("search-hit"), 2400);
  }

  function downloadCsv() {
    const det = (item, key) => { const v = item.detection?.[key]; return Array.isArray(v) ? v.join(" ") : v ?? ""; };
    const detKeys = ["confidence", "alertConfidence", "detectorSeverity", "medical", "medicalWhy", "visibleDamage", "impactLevel", "vehiclesInvolved", "debris", "kind", "vru", "evidence", "impact", "vehicles", "box", "soundDb", "degraded", "source", "tEvent", "reasons"];
    const rows = [["Incident ID", "Date", "Time", "Location", "Severity", "Dispatch status", "Responder destination", "Camera", "Type", "Snapshot", ...detKeys], ...filteredIncidents().map((item) => [item.id, item.date, item.time, item.location, item.severity, item.dispatchStatus, item.responderDestination, item.cameraId, item.type, item.footageRef || "", ...detKeys.map((key) => det(item, key))])];
    // a cell starting with = + - @ would run as a formula in Excel or Sheets: prefix it with a quote (plain numbers stay)
    const cellText = (cell) => { const text = String(cell); return /^[=+\-@\t\r]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text) ? `'${text}` : text; };
    const csv = rows.map((row) => row.map((cell) => `"${cellText(cell).replace(/"/g, '""')}"`).join(",")).join("\r\n");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const downloadUrl = link.href;
    link.download = `accisense-incidents-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(downloadUrl), 3000);
    showToast("Incident report exported", `${rows.length - 1} ${isLive() ? "detector" : "demo"} records downloaded as CSV.`);
  }

  function streamCommand(action, details = {}) {
    // BACKEND INTEGRATION: A separate stream adapter can listen for this event and attach playback to videoElement; keep RTSP/network handling out of rendering and event handlers.
    document.dispatchEvent(new CustomEvent("accisense:stream-command", {
      detail: { action, cameraId: state.selectedCamera, camera: getCamera(state.selectedCamera), videoElement: $("#camera-video"), ...details }
    }));
  }

  function formatVideoTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "--:--";
    const minutes = Math.floor(seconds / 60);
    const remainder = Math.floor(seconds % 60);
    return `${minutes}:${String(remainder).padStart(2, "0")}`;
  }

  function syncFootageControls() {
    const video = $("#camera-video");
    const playButton = $('[data-action="toggle-play"]');
    const seekInput = $("#footage-seek");
    const videoPosition = $("[data-video-position]");
    const videoDuration = $("[data-video-duration]");
    const isVideo = video?.tagName === "VIDEO";
    const videoHasSource = Boolean(isVideo && (video.currentSrc || video.srcObject || video.hasAttribute("src")));
    if (isVideo) video.muted = !state.footageVolume;
    // a live stream has no fixed length: the scrubber spans the minutes the gateway keeps, and the time shows how far
    // behind live the picture is
    const finite = isVideo && Number.isFinite(video.duration) && video.duration > 0;
    const win = !finite && videoHasSource ? liveWindow(video) : null;
    const behind = win ? Math.max(0, win.end - video.currentTime) : 0;
    if (videoPosition) videoPosition.textContent = win ? (behind > 4 ? `−${formatVideoTime(behind)}` : "Live") : isVideo ? formatVideoTime(video.currentTime) : "--:--";
    if (videoDuration) videoDuration.textContent = finite ? formatVideoTime(video.duration) : win ? `${formatVideoTime(win.end - win.start)} kept` : videoHasSource && state.footageLive ? "Live" : "--:--";
    $(".go-live")?.classList.toggle("is-behind", behind > 4);
    if (seekInput && !seekInput.matches(":active")) {
      const progress = finite ? (video.currentTime / video.duration) * 100 : win ? ((video.currentTime - win.start) / (win.end - win.start)) * 100 : 0;
      state.footageProgress = progress;
      seekInput.value = String(Math.round(progress));
      seekInput.disabled = !videoHasSource || (!finite && !win);
    }
    if (isVideo) state.footagePlaying = videoHasSource && !video.paused;
    if (playButton) {
      playButton.innerHTML = icon(state.footagePlaying ? "pause" : "play", 17);
      playButton.setAttribute("aria-label", state.footagePlaying ? "Pause" : "Play");
    }
  }

  // ===== Live rewind. The gateway keeps the last minutes of each stream (MediaMTX hlsSegmentCount); hls.js can play
  // anywhere in that window. While behind, it must not race back to live (catch-up speed, max latency). =====
  function liveWindow(video) {
    const ranges = video?.seekable;
    if (!state.footageLive || !ranges?.length) return null;
    const start = ranges.start(0), end = ranges.end(ranges.length - 1);
    return end - start > 8 ? { start, end } : null;   // only a few seconds kept: nothing to rewind
  }
  function seekLive(video, time) {
    const player = video.hls, live = time == null;
    if (player) {
      player.config.maxLiveSyncPlaybackRate = live ? 1.5 : 1;
      player.config.liveMaxLatencyDuration = live ? 10 : 1e9;
    }
    const win = liveWindow(video);
    video.currentTime = live ? (player?.liveSyncPosition ?? (win ? win.end - 1 : video.currentTime)) : time;
    if (video.paused) video.play().catch(() => {});
    syncFootageControls();
  }

  // ===== Zoom: buttons, the mouse wheel over the video, drag to move around. Kept per camera until it changes. =====
  const footageZoom = { camera: "", scale: 1, x: 0, y: 0 };
  function applyZoom() {
    const frame = $(".video-frame"), media = frame && $(".stream-video", frame);
    if (!frame || !media) return;
    if (footageZoom.camera !== frame.dataset.cameraId) Object.assign(footageZoom, { camera: frame.dataset.cameraId, scale: 1, x: 0, y: 0 });
    const { scale } = footageZoom;
    // keep the picture covering the frame: it cannot be dragged past its own edges
    const maxX = (frame.clientWidth * (scale - 1)) / 2, maxY = (frame.clientHeight * (scale - 1)) / 2;
    footageZoom.x = Math.max(-maxX, Math.min(maxX, footageZoom.x));
    footageZoom.y = Math.max(-maxY, Math.min(maxY, footageZoom.y));
    media.style.transform = scale > 1 ? `translate(${footageZoom.x}px, ${footageZoom.y}px) scale(${scale})` : "";
    frame.classList.toggle("is-zoomed", scale > 1);
    const level = $(".video-zoom-level");
    if (level) level.textContent = `${Math.round(scale * 10) / 10}×`;
    const rail = $("#zoom-rail-input");
    if (rail && document.activeElement !== rail) rail.value = String(scale);
    $(".zoom-rail")?.classList.toggle("is-zoomed", scale > 1);
  }
  function zoomFootage(step, around = null) { if (step === 0) zoomBy(0); else zoomBy(step > 0 ? 1.25 : 0.8, around); showZoomRail(); }
  function zoomBy(factor, around = null) {
    const before = footageZoom.scale;
    const scale = factor === 0 ? 1 : Math.max(1, Math.min(6, before * factor));
    if (around && scale !== before) {   // zoom toward the mouse pointer
      const k = scale / before;
      footageZoom.x = around.x - (around.x - footageZoom.x) * k;
      footageZoom.y = around.y - (around.y - footageZoom.y) * k;
    }
    if (scale === 1) Object.assign(footageZoom, { x: 0, y: 0 });
    footageZoom.scale = scale;
    applyZoom();
  }
  // plain scrolling scrolls the page; Ctrl + scroll (Windows) or Cmd + scroll (Mac), and a trackpad pinch, zoom
  document.addEventListener("wheel", (event) => {
    const frame = event.target.closest?.(".video-frame");
    if (!frame || state.page !== "footage" || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();   // also keeps the browser's own page zoom out of it
    const box = frame.getBoundingClientRect();
    const steps = Math.max(-1, Math.min(1, -event.deltaY / 100));   // a pinch sends small deltas: zoom smoothly
    zoomBy(Math.pow(1.25, steps), { x: event.clientX - box.left - box.width / 2, y: event.clientY - box.top - box.height / 2 });
    showZoomRail();
  }, { passive: false });
  let railTimer = null;
  function showZoomRail() {
    const rail = $(".zoom-rail");
    if (!rail) return;
    rail.classList.add("is-shown");
    clearTimeout(railTimer);
    railTimer = setTimeout(() => rail.classList.remove("is-shown"), 1600);
  }
  document.addEventListener("input", (event) => {
    if (event.target.id !== "zoom-rail-input") return;
    zoomBy(Number(event.target.value) / footageZoom.scale);
    showZoomRail();
  });
  let zoomDrag = null;
  document.addEventListener("pointerdown", (event) => {
    const frame = event.target.closest?.(".video-frame.is-zoomed");
    if (!frame || event.target.closest("button, .zoom-rail")) return;
    zoomDrag = { x: event.clientX - footageZoom.x, y: event.clientY - footageZoom.y };
    frame.setPointerCapture?.(event.pointerId);
    frame.classList.add("is-dragging");
  });
  document.addEventListener("pointermove", (event) => {
    if (!zoomDrag) return;
    footageZoom.x = event.clientX - zoomDrag.x;
    footageZoom.y = event.clientY - zoomDrag.y;
    applyZoom();
  });
  document.addEventListener("pointerup", () => { zoomDrag = null; $(".video-frame")?.classList.remove("is-dragging"); });

  // ===== Record: what the video shows (live or a clip), saved to this computer when stopped. Leaving the camera or the
  // page ends the recording and saves what there is. =====
  let recorder = null, recTimer = null;
  function syncRecordButton() {
    const button = $(".record-control");
    if (!button) return;
    const on = Boolean(recorder);
    button.classList.toggle("is-recording", on);
    button.setAttribute("aria-label", on ? "Stop recording" : "Record");
    button.innerHTML = `${icon(on ? "recordStop" : "record", 15)}<span class="rec-time">${on ? formatVideoTime((Date.now() - recorder.startedAt) / 1000) : ""}</span>`;
  }
  function toggleRecording() {
    if (recorder) { recorder.stop(); return; }
    const video = $("#camera-video"), camera = getCamera(state.selectedCamera);
    if (!video || video.tagName !== "VIDEO" || video.readyState < 2) { showToast("Nothing to record", `${camera?.id || "This camera"} has no playing video.`); return; }
    const capture = video.captureStream?.() || video.mozCaptureStream?.();
    if (!capture || !window.MediaRecorder) { showToast("Recording not supported", "This browser cannot record video (use Chrome, Edge or Firefox)."); return; }
    const type = ["video/mp4;codecs=avc1", "video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"].find((t) => MediaRecorder.isTypeSupported(t)) || "";
    let rec;
    try { rec = new MediaRecorder(capture, { ...(type ? { mimeType: type } : {}), videoBitsPerSecond: 4_000_000 }); }
    catch { showToast("Recording blocked", "The video address does not allow recording (CORS)."); return; }
    const chunks = [];
    rec.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
    rec.onstop = () => {
      clearInterval(recTimer);
      recorder = null;
      syncRecordButton();
      if (!chunks.length) { showToast("Recording empty", "No video arrived while recording."); return; }
      const blob = new Blob(chunks, { type: rec.mimeType || "video/webm" });
      const stamp = new Date(rec.startedAt).toISOString().slice(0, 19).replace(/[:T]/g, "-");
      const link = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `${camera?.id || "camera"}_${stamp}.${/mp4/.test(blob.type) ? "mp4" : "webm"}` });
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 10000);
      showToast("Recording saved", `${formatVideoTime((Date.now() - rec.startedAt) / 1000)} of ${camera?.id || "video"} saved to your downloads.`);
    };
    capture.getVideoTracks()[0]?.addEventListener("ended", () => rec.state !== "inactive" && rec.stop());
    rec.startedAt = Date.now();
    rec.start(1000);
    recorder = rec;
    recTimer = setInterval(syncRecordButton, 1000);
    syncRecordButton();
  }

  function exportFrame() {
    const video = $(".video-frame .stream-video");
    const camera = getCamera(state.selectedCamera);
    const width = video?.videoWidth || video?.naturalWidth;
    const height = video?.videoHeight || video?.naturalHeight;
    if (!video || !width || (video.tagName === "VIDEO" && video.readyState < 2)) {
      showToast("No frame available", `${camera?.id || "Camera"} has no connected video source.`);
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
    try { canvas.toBlob(saveFrame, "image/png"); } catch { showToast("Frame export blocked", "The video address does not allow copying frames (CORS)."); }
    function saveFrame(blob) {
      if (!blob) { showToast("Frame export failed", "The attached stream did not provide an exportable frame."); return; }
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${camera.id}-frame.png`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 3000);
      showToast("Frame exported", `${camera.id} frame saved as PNG.`);
    }
  }

  function handleClick(event) {
    const pageTarget = event.target.closest("[data-page]");
    if (pageTarget) { event.preventDefault(); setPage(pageTarget.dataset.page); return; }
    const target = event.target.closest("[data-action]");
    if (!target || target.disabled) return;
    const action = target.dataset.action;
    if (action === "close-modal" && target.classList?.contains("modal-backdrop") && event.target !== target) return;
    switch (action) {
      case "sign-out": signOutToGate(); break;
      case "set-verdict": setVerdict(target.dataset.id, target.dataset.verdict); break;
      case "training-tab": training.tab = target.dataset.tab; renderPage(); break;
      case "training-answer": answerVehicle(target.dataset.answer); break;
      case "training-verdict": answerIncident(target.dataset.verdict); break;
      case "training-guide": training.guide = !training.guide; renderPage(); break;
      case "training-type": if (training.items[0]) { training.kind = { id: training.items[0].id, value: target.dataset.type }; renderPage(); } break;
      case "training-undo": undoTraining(); break;
      case "osm-import": importOsmResponders(); break;
      case "staff-active": { const row = state.staffList?.find((r) => r.user_id === target.dataset.user); if (row && (row.active ? window.confirm(`Remove ${row.full_name}'s access now?\n\nThey are signed out of the data at once and cannot sign in again until an admin restores access.`) : true)) staffAction({ action: "update-staff", user_id: row.user_id, active: !row.active }, row.active ? "Access removed" : "Access restored"); break; }
      case "staff-reset": { const row = state.staffList?.find((r) => r.user_id === target.dataset.user); if (row && window.confirm(`Send ${row.full_name || row.email} a link to set a new password?

Their current password keeps working until they use the link.`)) staffAction({ action: "reset-link", user_id: row.user_id, origin: location.origin }, "Password link created"); break; }
      case "copy-invite": navigator.clipboard?.writeText(state.staffInvite?.link || "").then(() => showToast("Link copied"), () => showToast("Copy it from the box")); break;
      case "recompute-routes": showToast("Computing road distances…", "About 1 second per camera."); recomputeRoutes().then(() => { lastDataSignature = ""; loadLiveData(); }); break;
      case "responder-delete": { const r = state.responders.find((x) => x.id === Number(target.dataset.responderId)); if (r && window.confirm(`Delete ${r.name} from the responder list?`)) opsWrite(() => window.ACCISENSE_DATA.write("DELETE", "responders", `?id=eq.${r.id}`), "Responder deleted"); break; }
      case "alert-bridge": runAlertAction("bridge", target.dataset.id); break;
      case "alert-voice": runAlertAction("voice", target.dataset.id); break;
      case "alert-checked": runAlertAction("checked", target.dataset.id); break;
      case "log-done": markIncidentsDone((target.dataset.ids || "").split(",")); break;
      case "close-outcome": applyOutcome(target.dataset.outcome); break;
      case "log-select": {
        const ids = (target.dataset.ids || "").split(",").filter(Boolean);
        const on = ids.every((id) => state.logSelected.has(id));
        ids.forEach((id) => (on ? state.logSelected.delete(id) : state.logSelected.add(id)));
        renderLogTable(); break;
      }
      case "log-select-all": filteredIncidents().forEach((i) => state.logSelected.add(i.id)); renderLogTable(); break;
      case "log-select-clear": state.logSelected.clear(); renderLogTable(); break;
      case "bulk-done": markIncidentsDone([...state.logSelected]); break;
      case "bulk-remove": askRemove([...state.logSelected]); break;
      case "confirm-remove-incidents": removeIncidents(state.removeIds || []); break;
      case "undo-remove": if (state.undoRemoved) removeIncidents(state.undoRemoved.ids, true); break;
      case "alert-auto": runAlertAction("auto", target.dataset.id); break;
      case "pick-responder": state.alertResponderId = Number(target.value); return;
      case "toggle-theme": toggleTheme(null, target); break;
      case "set-theme": toggleTheme(target.dataset.theme, target); break;
      case "toggle-notifications": state.modal = state.modal === "notifications" ? null : "notifications"; state.noticePage = 1; menuOpening = true; renderTopbar(); break;
      case "notice-page": state.noticePage += Number(target.dataset.step) || 0; renderTopbar(); break;
      case "remove-notification": dismissNotices([target.dataset.id]); renderTopbar(); break;
      case "clear-notifications": safeStore.set("noticesClearedTo", Math.max(0, ...state.incidents.map(noticeTime).filter(Number.isFinite))); dismissNotices(state.notifications.map((item) => item.id)); renderTopbar(); showToast("Notifications cleared", "New incidents will show up again."); break;
      case "toggle-profile": state.modal = state.modal === "profile" ? null : "profile"; menuOpening = true; renderTopbar(); break;
      case "mark-all-read": safeStore.set("noticesReadTo", Math.max(0, ...state.incidents.map(noticeTime).filter(Number.isFinite))); markSeen(state.notifications.map((item) => item.id)); state.notifications.forEach((item) => item.unread = false); state.modal = "notifications"; renderTopbar(); showToast("You're all caught up", "All notifications have been marked as read."); break;
      case "open-notification": { const notice = state.notifications.find((item) => item.id === target.dataset.id); if (notice) { notice.unread = false; markSeen([notice.id]); } state.modal = null; const match = notice && (notice.incidentId || notice.text.match(/INC-\d{8}-\d{3}/)?.[0]); if (match && getIncident(match)) { state.logView = "all"; setPage("logs"); openIncident(match); } else { renderApp(); showToast(notice?.title || "Notification", notice?.text || ""); } break; }
      case "open-logs": setPage("logs"); break;
      case "open-account": state.settingsTab = "Users"; setPage("settings"); break;
      case "about": openModal("about"); break;
      case "workspace-menu": showToast("AcciSense workspace", "You are viewing the city monitoring workspace."); break;
      case "refresh-dashboard": refreshDashboard(); break;
      case "refresh-system": refreshSystem(); break;
      case "open-camera": state.selectedCamera = target.dataset.camera; state.footageLive = true; setPage("footage"); break;
      case "select-camera": rememberVisit({ kind: "camera", id: target.dataset.camera }); state.selectedCamera = target.dataset.camera; state.footagePlaying = false; state.recordingClipId = null; renderPage(); break;
      case "camera-filter-status": state.cameraStatus = target.dataset.status; renderPage(); break;
      case "footage-mode": { state.footageLive = target.dataset.mode === "live"; state.footagePlaying = false; state.recordingClipId = null; streamCommand("mode", { mode: state.footageLive ? "live" : "recordings", range: state.footageRange }); renderPage(); break; }
      case "retry-camera": { const camera = getCamera(state.selectedCamera); if (!camera) break; streamCommand("retry"); if (isLive() && camera.streamUrl) { attachStreams(); showToast("Reconnecting", `${camera.id} stream is starting again.`); } else showToast("Nothing to reconnect", isLive() ? `${camera.id} has no stream address yet.` : `${camera.id} is still marked ${camera.status} in the local fixtures.`); break; }
      case "toggle-play": { const video = $("#camera-video"); streamCommand(state.footagePlaying ? "pause" : "play"); if (video?.tagName !== "VIDEO" || !(video.currentSrc || video.srcObject || video.hasAttribute("src"))) { showToast("No video to play", state.footageLive ? "This camera has no playable stream right now." : "Pick a crash clip from the list."); break; } if (video.paused) video.play().catch(() => showToast("Playback unavailable", "The video could not be played.")); else video.pause(); break; }
      case "toggle-volume": { state.footageVolume = !state.footageVolume; streamCommand(state.footageVolume ? "unmute" : "mute"); syncFootageControls(); showToast(state.footageVolume ? "Audio enabled" : "Audio muted"); break; }

      case "go-live": { const video = $("#camera-video"); const win = video && liveWindow(video); if (win) seekLive(video, null); break; }
      case "zoom": zoomFootage(Number(target.dataset.step)); break;
      case "record-footage": toggleRecording(); break;
      case "fullscreen": { const frame = $(".video-frame"); if (frame && document.fullscreenElement) document.exitFullscreen?.(); else if (frame?.requestFullscreen) frame.requestFullscreen().catch(() => { frame.classList.toggle("is-expanded"); }); else frame?.classList.toggle("is-expanded"); break; }
      case "open-camera-map": state.mapCameraId = state.selectedCamera; state.mapView = null; setPage("maps"); break;
      case "refresh-cameras": if (isLive()) { lastDataSignature = ""; loadLiveData().then(() => showToast("Cameras refreshed", `${state.cameras.length} cameras loaded from Supabase.`)); } else { renderPage(); showToast("Camera fixtures reloaded", "Displayed camera states come from the local fixture set."); } break;
      case "export-footage": exportFrame(); break;
      case "ask-delete-camera": if (!can("admin")) break; state.cameraDeleteId = target.dataset.camera; state.modal = "camera-delete"; renderApp(); break;
      case "confirm-delete-camera": deleteCamera(state.cameraDeleteId); break;
      case "add-camera": if (window.ACCISENSE_DATA?.enabled) { if (!can("admin")) break; state.cameraEditId = null; state.modal = "camera-edit"; } else state.modal = "new-camera"; renderApp(); break;
      case "clip-view": state.clipView = target.dataset.view === "ai" ? "ai" : "raw"; safeStore.set("clipView", state.clipView); applyClipView(); break;
      case "play-clip": state.recordingClipId = target.dataset.id; renderPage(); $("#camera-video")?.play().catch(() => {}); break;
      case "camera-details": { const camera = getCamera(state.selectedCamera); if (!camera) break; if (window.ACCISENSE_DATA?.enabled && can("admin")) { state.cameraEditId = camera.id; state.modal = "camera-edit"; renderApp(); break; } showToast(`${camera.id} · ${camera.location}`, `${camera.locationDescription || camera.name} · ${isLive() ? `${titleCase(camera.status)}${camera.streamUrl ? " · stream address set" : " · no stream address"}` : `Fixture status: ${camera.status}`}`); break; }
      case "map-camera": state.selectedCamera = target.dataset.camera; setPage("footage"); break;
      case "cam-my-location": {
        if (!navigator.geolocation) { showToast("Location not available", "This browser cannot share its location."); break; }
        target.disabled = true;
        $("#cam-place-note").textContent = "Finding your location…";
        navigator.geolocation.getCurrentPosition(
          (pos) => { target.disabled = false; setPlace(pos.coords.latitude, pos.coords.longitude, `Placed at your location, within about ${Math.round(pos.coords.accuracy)} m. Drag the pin if the camera is a little further.`, 17); },
          (error) => { target.disabled = false; $("#cam-place-note").textContent = error.code === 1 ? "Location access is blocked for this site: allow it in the browser's site settings, or click the map instead." : "Your location could not be found. Click the map instead."; },
          { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 });
        break;
      }
      case "map-locate":
        if (!navigator.geolocation) { showToast("Location not available", "This browser cannot share its location."); break; }
        if (state.myLocation) { flyToMe(); break; }
        state.flyToMe = true;
        stopWatchingLocation();   // start over, so a site that was just allowed is asked again
        watchMyLocation();
        showToast("Finding your location…");
        break;
      case "map-center": state.mapView = null; state.mapCameraId = null; renderPage(); break;
      case "map-responders": state.mapShowResponders = !state.mapShowResponders; renderPage(); break;
      case "map-type": state.mapType = target.dataset.mapType; renderPage(); break;
      case "map-filter": state.modal = state.modal === "map-filters" ? null : "map-filters"; renderPage(); break;
      case "map-severity-all": state.mapSeverities = new Set(["High", "Moderate", "Low"]); renderPage(); break;
      case "open-incident": openIncident(target.dataset.id); break;
      case "close-drawer": state.drawerIncidentId = null; renderOverlay(); break;
      case "drawer-camera": state.selectedCamera = target.dataset.camera; state.drawerIncidentId = null; setPage("footage"); break;
      case "page-logs": changeLogPage(Number(target.dataset.pageNumber) || 1); break;
      case "log-view": state.logView = target.dataset.view; state.logPage = 1; setPage("logs"); break;
      case "log-chip": state.logChipToday = !state.logChipToday; state.logPage = 1; renderPage(); break;
      case "log-severity": {
        const level = target.dataset.level;
        state.logSeverities = state.logSeverities.includes(level) ? state.logSeverities.filter((l) => l !== level) : [...state.logSeverities, level];
        state.logPage = 1; renderPage(); break;
      }
      case "log-severity-clear": state.logSeverities = []; state.logPage = 1; renderPage(); break;
      case "log-filters": state.logFiltersOpen = !state.logFiltersOpen; renderPage(); break;
      case "toggle-log-group": { const key = target.dataset.group; if (state.logExpanded.has(key)) state.logExpanded.delete(key); else state.logExpanded.add(key); renderLogTable(); break; }
      case "clear-log-filters": state.logChipToday = false; state.logSearch = ""; state.logSeverities = []; state.logStatus = "All statuses"; state.logRange = "Last 30 days"; state.logDate = ""; state.logPage = 1; renderPage(); break;
      case "export-csv": downloadCsv(); break;
      case "create-report": openModal("report-ready"); break;
      case "download-report": downloadCsv(); break;
      case "print-report": window.print(); break;
      case "responder-type": state.responderFilter.type = target.dataset.type; applyResponderFilter(); break;
      case "demo-feed": case "demo-incident": {
        const group = demoGroups().find((g) => g.base === target.dataset.base); if (!group) break;
        const cameraId = $(`[data-demo-camera="${CSS.escape(group.base)}"]`)?.value || state.cameras[0]?.id;
        if (action === "demo-feed") demoTask("Switching the feed…", () => playDemoOnCamera(group, cameraId), `${cameraId} is playing the test clip`);
        else demoTask("Adding the incident…", () => addDemoIncident(group, cameraId, "Moderate", group.base.replace(/-\d{8,}$/, "").replace(/-/g, " ")), "Test incident added");
        break;
      }
      case "demo-delete": {
        const group = demoGroups().find((g) => g.base === target.dataset.base); if (!group) break;
        if (!window.confirm("Delete this test clip? Cameras or test incidents using it will stop playing it.")) break;
        const names = (state.demoClips || []).filter((f) => f.name.startsWith(`${group.base}.`) || f.name.startsWith(`${group.base}-ai.`)).map((f) => f.name);
        demoTask("Deleting…", () => window.ACCISENSE_DATA.removeDemo(names), "Test clip deleted");
        break;
      }
      case "demo-clear-incidents":
        if (window.confirm("Remove every test incident? Real incidents are not touched.")) demoTask("Removing test incidents…", () => window.ACCISENSE_DATA.write("DELETE", "incidents", "?is_test=eq.true", null, "return=minimal"), "Test incidents removed");
        break;
      case "demo-run-cancel": {
        const { id, camera, status } = target.dataset;
        if (!window.confirm(`Stop the AI run on ${camera}? Incidents it already found stay.`)) break;
        demoTask("Stopping…", async () => {
          await window.ACCISENSE_DATA.write("PATCH", "demo_runs", `?id=eq.${encodeURIComponent(id)}`, { status: "cancelled", finished_at: new Date().toISOString() }, "return=minimal");
          // a running one is stopped by the laptop, which also switches its camera off; a waiting one never started
          if (status === "queued") await window.ACCISENSE_DATA.write("PATCH", "cameras", `?id=eq.${encodeURIComponent(camera)}`, { status: "offline", stream_url: null, stream_ai_url: null }, "return=minimal");
        }, "AI run stopped");
        break;
      }
      case "pitch-day": pitchStart(); break;
      case "demo-clear-feeds": {
        const ids = state.cameras.filter((c) => /\/storage\/v1\/object\/public\/demo\/|\/assets\/demo\//.test(c.streamUrl || "")).map((c) => c.id);
        if (window.confirm(`Stop the test clip on ${ids.join(", ")}? Their stream address is cleared.`)) demoTask("Stopping test feeds…", async () => { for (const id of ids) await window.ACCISENSE_DATA.write("PATCH", "cameras", `?id=eq.${encodeURIComponent(id)}`, { stream_url: null, stream_ai_url: null }); }, "Test feeds stopped");
        break;
      }
      case "settings-tab": state.settingsTab = target.dataset.tab; rememberVisit({ kind: "setting", id: target.dataset.tab }); renderPage(); break;
      case "clear-recent": safeStore.set("recentVisits", []); searchSuggestions($("#search-results")); break;
      case "toggle-setting": {
        const key = target.dataset.setting;
        target.classList.toggle("on");   // the knob slides first; the redraw follows
        target.setAttribute("aria-checked", String(!state.settings[key]));
        setTimeout(() => switchSetting(key, !state.settings[key]), reducedMotion() ? 0 : 220);
        break;
      }
      case "reset-settings": setTimeout(scheduleLiveRefresh); state.settings = { ...DEFAULT_SETTINGS, glassUI: state.settings.glassUI }; safeStore.set("settings", state.settings); renderPage(); showToast("Preferences reset", "Default preferences restored."); break;
      case "invite-user": state.modal = "invite-user"; renderApp(); break;
      case "close-modal": state.modal = null; renderApp(); break;
      case "toggle-integration": { const name = target.dataset.integration; state.connectedIntegrations = state.connectedIntegrations.includes(name) ? state.connectedIntegrations.filter((value) => value !== name) : [...state.connectedIntegrations, name]; safeStore.set("integrations", state.connectedIntegrations); renderPage(); showToast(state.connectedIntegrations.includes(name) ? "Demo connection enabled" : "Demo connection removed", `${name} connection state updated locally.`); break; }
      case "user-menu": { const user = state.users.find((item) => item.email === target.dataset.user); if (user?.role === "Administrator") showToast("Administrator account", "The workspace owner cannot be removed."); else if (user) { const confirmed = window.confirm(`Remove ${user.name} from this local demo workspace?`); if (confirmed) { state.users = state.users.filter((item) => item.email !== user.email); safeStore.set("users", state.users); renderPage(); showToast("Teammate removed", "The local demo list has been updated."); } } break; }
      case "preview-notification": { if (state.settings.alertSound) playAlertTone(true); if (isLive()) { showToast("Test alert", state.settings.alertSound ? "This is how a new high severity incident sounds and looks." : "This is how a new incident looks. Turn on the alert sound to hear it."); break; } state.notifications.unshift({ id: `N-${Date.now()}`, title: "Test notification", text: "Your notification preferences are working.", time: "Just now", unread: true, icon: "check" }); state.modal = "notifications"; renderApp(); break; }
      case "save-quiet-hours": safeStore.set("settings", state.settings); showToast("Quiet hours saved", `${state.settings.quietHoursStart || "22:00"} to ${state.settings.quietHoursEnd || "07:00"} · saved in this browser.`); break;
      case "messaging-clear": {
        const group = target.dataset.group;
        const fields = { brevo: { brevo_api_key: "" }, gmail: { gmail_app_password: "" }, sms: { smsgate_user: "", smsgate_password: "" } }[group];
        const label = { brevo: "the Brevo key", gmail: "the Gmail app password", sms: "the SMS gateway login" }[group];
        if (fields && window.confirm(`Remove ${label}? Messages that need it stop until a new one is saved.`)) opsWrite(() => window.ACCISENSE_DATA.alerts({ action: "save-secrets", ...fields }), "Removed");
        break;
      }
      case "test-twilio": {
        const input = target.closest(".twilio-test")?.querySelector("input");
        const to = (input?.value || "").replace(/[\s()-]/g, "");
        if (!/^\+\d{8,15}$/.test(to)) { showToast("Enter a number", "In international format, like +639171234567."); break; }
        const call = target.dataset.call === "1";
        target.disabled = true;
        window.ACCISENSE_DATA.alerts({ action: "test-twilio", to, call })
          .then(() => showToast(call ? "Twilio test call placed" : "Twilio test SMS sent", call ? `${to} should ring in a few seconds.` : `It should reach ${to} within a minute.`))
          .catch((error) => showToast(call ? "Twilio test call failed" : "Twilio test SMS failed", error.message))
          .finally(() => { target.disabled = false; });
        break;
      }
      case "test-sms": {
        const to = ($("#test-sms-to")?.value || "").replace(/[\s()-]/g, "");
        if (!/^\+\d{8,15}$/.test(to)) { showToast("Enter a number", "In international format, like +639171234567."); break; }
        target.disabled = true;
        const call = target.dataset.call === "1";
        window.ACCISENSE_DATA.alerts({ action: "test-sms", to, call })
          .then(() => showToast(call ? "Test call sent" : "Test text sent", call ? `The gateway phone calls ${to} and reads a test message on its loudspeaker.` : `The gateway phone is sending it to ${to}.`))
          .catch((error) => showToast(call ? "Test call failed" : "Test text failed", error.message))
          .finally(() => { target.disabled = false; });
        break;
      }
      case "activity-details": state.modal = "activity"; state.activityPage = 1; renderApp(); break;
      case "activity-filter": state.activityFilter = target.dataset.filter; state.activityPage = 1; renderApp(); break;
      case "activity-page": state.activityPage = Number(target.dataset.pageNumber) || 1; renderApp(); break;
      case "activity-open": state.modal = null; openIncident(target.dataset.id); break;
      case "search-result": {
        const { kind, id, camera, tab, label } = target.dataset;
        if (kind === "setting") rememberVisit({ kind: "setting", id: tab });
        if (kind === "incident") { state.logSearch = id; state.logView = "all"; setPage("logs"); openIncident(id); }
        else if (kind === "area") { rememberVisit({ kind: "area", id: target.dataset.area }); state.logSearch = target.dataset.area; state.logView = "all"; state.logPage = 1; setPage("logs"); }
        else if (kind === "setting") { state.settingsTab = tab; setPage("settings"); requestAnimationFrame(() => highlightSearchTarget(label)); }
        else if (kind === "camera") { rememberVisit({ kind: "camera", id: camera }); state.selectedCamera = camera; state.recordingClipId = null; setPage("footage"); }
        break;
      }
      case "dismiss-toast": { const host = $("#toast-region"); if (host) host.innerHTML = ""; break; }
      case "mobile-menu": $("#sidebar")?.classList.toggle("mobile-open"); break;
      default: break;
    }
  }

  function handleInput(event) {
    const target = event.target;
    if (target.form?.id === "camera-edit-form") {
      if (target.name === "rtsp_url") { const loc = relayLoc(target.value); if (loc) setPlace(loc[0], loc[1], "Placed where the relay reported it is (from the address)."); }
      if ((target.name === "lat" || target.name === "lng") && placePicker) {
        const lat = parseFloat(target.form.elements.lat.value), lng = parseFloat(target.form.elements.lng.value);
        if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) placePicker.marker.setLatLng([lat, lng]).addTo(placePicker.map);
      }
    }
    if (target.id === "global-search") {
      state.searchText = target.value;
      globalSearchResults(target.value);
      return;
    }
    if (target.id === "log-search") {
      state.logSearch = target.value;
      state.logPage = 1;
      renderLogTable();
      return;
    }
    if (target.id === "responder-filter") { state.responderFilter.q = target.value; applyResponderFilter(); return; }
    if (target.id === "camera-filter") {
      state.footageSearch = target.value;
      const cursor = target.selectionStart;
      renderPage();
      const replacement = $("#camera-filter");
      replacement?.focus(); replacement?.setSelectionRange(cursor, cursor);
      return;
    }
  }

  function handleChange(event) {
    const target = event.target;
    if (target.id === "log-status") { state.logStatus = target.value; state.logPage = 1; renderLogTable(); }
    else if (target.id === "log-range") { state.logRange = target.value; state.logDate = ""; state.logPage = 1; renderPage(); }
    // BACKEND INTEGRATION: Use this ISO date value to request one day's records; keep returned rows in the shared incident shape.
    else if (target.id === "log-date") { state.logDate = target.value; state.logRange = target.value ? "All dates" : "Last 30 days"; state.logPage = 1; renderPage(); }
    else if (target.id === "map-base") { state.mapBase = target.value; safeStore.set("mapBase", target.value); initMap(); }
    else if (target.id === "footage-range") { state.footageRange = target.value; state.recordingClipId = null; streamCommand("range", { range: target.value }); renderPage(); }
    else if (target.id === "footage-seek") {
      const video = $("#camera-video");
      const win = video && !(Number.isFinite(video.duration) && video.duration > 0) ? liveWindow(video) : null;
      if (win) seekLive(video, win.start + (win.end - win.start) * (Number(target.value) / 100));
      else if (video && Number.isFinite(video.duration) && video.duration > 0) {
        video.currentTime = video.duration * (Number(target.value) / 100);
        streamCommand("seek", { progress: Number(target.value) });
      }
    }
    else if (target.matches("[data-setting-select]")) { switchSetting(target.dataset.settingSelect, target.value); }
    else if (target.id === "chart-range") { state.chartRange = target.value; renderPage(); }
    else if (target.matches("[data-quiet-hours]")) { state.settings[target.dataset.quietHours] = target.value; }
    else if (target.matches("[data-staff-role]")) {
      const row = state.staffList?.find((r) => r.user_id === target.dataset.staffRole);
      const [name, can_] = ROLE_INFO[target.value] || [target.value, ""];
      const raising = ["viewer", "operator", "admin"].indexOf(target.value) > ["viewer", "operator", "admin"].indexOf(row?.role);
      if (row && window.confirm(`Make ${row.full_name} ${name}?\n\n${name}: ${can_}${raising ? "" : "\n\nThey lose what their current role allowed."}`)) staffAction({ action: "update-staff", user_id: row.user_id, role: target.value }, `${row.full_name} is now ${name}`);
      else if (row) target.value = row.role;
    }
    else if (target.id === "responder-in-use") { state.responderFilter.inUse = target.checked; applyResponderFilter(); }
    else if (target.matches('input[data-action="map-severity"]')) {
      if (target.checked) state.mapSeverities.add(target.dataset.severity); else state.mapSeverities.delete(target.dataset.severity);
      renderPage();
    }
  }

  function handleSubmit(event) {
    if (event.target.id === "gate-login-form" || event.target.id === "gate-password-form") {
      event.preventDefault();
      const f = event.target.elements;
      const button = event.target.querySelector("button[type=submit]");
      button.disabled = true;
      (async () => {
        try {
          if (event.target.id === "gate-login-form") await window.ACCISENSE_DATA.signIn(f.email.value.trim(), f.password.value);
          else {
            if (f.password.value !== f.confirm.value) throw new Error("The two passwords are different");
            await window.ACCISENSE_DATA.setPassword(f.password.value);
          }
          state.gateError = "";
          await enterApp();
        } catch (error) {
          state.gateError = /invalid login/i.test(error.message) ? "Wrong email or password" : error.message;
          renderGate();
        }
      })();
      return;
    }
    if (event.target.id === "staff-invite-form") {
      event.preventDefault();
      const f = event.target.elements;
      staffAction({ action: "invite-staff", full_name: f.full_name.value.trim(), email: f.email.value.trim(), role: f.role.value, origin: location.origin }, "Account created");
      return;
    }
    if (event.target.matches("#signin-form, #alert-settings-form, #messaging-form, #camera-locations-form, #responder-add-form, #demo-upload-form, #demo-run-form, #demo-phones-form, form[data-responder-id]")) {
      event.preventDefault();
      handleOpsSubmit(event.target);
      return;
    }
    if (event.target.id === "camera-edit-form") { event.preventDefault(); saveCamera(event.target); return; }
    if (event.target.id === "gmaps-form") {
      event.preventDefault();
      const value = event.target.elements.google_maps_key.value.trim();
      if (value && !/^AIza[0-9A-Za-z_-]{35}$/.test(value)) { showToast("That is not a Google Maps API key", "It starts with AIza and is 39 characters long."); return; }
      googleMapsLoading = null;
      if (!value) { state.mapBase = "osm"; safeStore.set("mapBase", "osm"); }
      opsWrite(() => window.ACCISENSE_DATA.write("PATCH", "alert_settings", "?id=eq.1", { google_maps_key: value || null }), value ? "Google Maps key saved. Pick a Google style on the Maps page." : "Google Maps key removed");
      return;
    }
    if (event.target.id === "gateway-form") {
      event.preventDefault();
      const value = event.target.elements.stream_gateway_url.value.trim().replace(/\/+$/, "");
      if (value && !/^https:\/\/[^\s/]+(\/[^\s]*)?$/i.test(value)) { showToast("Use an https:// address", "The dashboard is served over HTTPS, so the gateway must be too."); return; }
      opsWrite(() => window.ACCISENSE_DATA.write("PATCH", "alert_settings", "?id=eq.1", { stream_gateway_url: value || null }), value ? "Gateway address saved. The gateway checks it within about 10 seconds." : "Gateway address removed");
      return;
    }
    if (event.target.id === "camera-form") {
      event.preventDefault();
      const form = event.target;
      const name = form.elements.name.value.trim();
      const location = form.elements.location.value.trim();
      const area = state.locations.find((item) => item.name === location);
      const endpointAddress = form.elements.endpointAddress.value.trim();
      const ipv4Octet = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
      const ipv4Address = new RegExp(`^(?:${ipv4Octet}\\.){3}${ipv4Octet}(?::\\d{1,5})?$`);
      const rtspAddress = /^rtsps?:\/\/(?:[a-z0-9._-]+|\[[0-9a-f:]+\])(?::\d{1,5})?(?:\/[^\s]*)?$/i;
      const duplicateAddress = state.cameras.some((camera) => camera.endpointAddress?.toLowerCase() === endpointAddress.toLowerCase());
      const addressValid = ipv4Address.test(endpointAddress) || rtspAddress.test(endpointAddress);
      const errors = {
        name: name ? "" : "Enter a camera name.",
        location: location ? "" : "Enter the camera location or area.",
        endpointAddress: !endpointAddress ? "Enter an IP or RTSP address." : duplicateAddress ? "This address is already in the demo camera list." : !addressValid ? "Enter a valid IPv4 address or rtsp:// address." : ""
      };
      Object.entries(errors).forEach(([field, message]) => {
        const error = $(`[data-error="${field}"]`, form);
        if (error) error.textContent = message;
        const control = form.elements[field];
        control?.classList.toggle("invalid", Boolean(message));
        control?.setAttribute("aria-invalid", String(Boolean(message)));
      });
      if (Object.values(errors).some(Boolean)) return;

      const nextNumber = state.cameras.reduce((max, camera) => Math.max(max, Number(camera.id.match(/^CAM-(\d+)$/)?.[1] || 0)), 0) + 1;
      const camera = {
        id: `CAM-${String(nextNumber).padStart(3, "0")}`,
        name,
        location,
        locationDescription: area?.description || "",
        endpointAddress,
        status: "offline",
        x: area?.x || 50,
        y: area?.y || 50
      };
      // BACKEND INTEGRATION: Replace this session-only insert with camera-adapter create; return the normalized camera shape used by maps and footage.
      state.cameras.unshift(camera);
      state.selectedCamera = camera.id;
      state.cameraStatus = "all";
      state.footageSearch = "";
      state.footagePlaying = false;
      state.footageLive = true;
      state.page = "footage";
      state.modal = null;
      renderApp();
      showToast("Camera fixture added", `${camera.id} is listed as offline. No connection was attempted.`);
      return;
    }
    if (event.target.id !== "invite-form") return;
    event.preventDefault();
    const form = event.target;
    const name = form.elements.name.value.trim();
    const email = form.elements.email.value.trim().toLowerCase();
    const role = form.elements.role.value;
    const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    const duplicate = state.users.some((user) => user.email.toLowerCase() === email);
    const errors = { name: name.length < 2 ? "Enter a name with at least 2 characters." : "", email: !emailValid ? "Enter a valid email address." : duplicate ? "This email is already in the workspace." : "" };
    Object.entries(errors).forEach(([field, message]) => { const error = $(`[data-error="${field}"]`, form); if (error) error.textContent = message; const input = form.elements[field]; input?.classList.toggle("invalid", Boolean(message)); });
    if (errors.name || errors.email) return;
    const initials = name.split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase();
    state.users = [...state.users, { name, email, role, initials }];
    safeStore.set("users", state.users);
    state.modal = null;
    renderApp();
    showToast("Teammate added", `${name} was added to the local demo workspace.`);
  }

  function handleOutsideClick(event) {
    if (state.gate) return;
    const searchWrap = $(".global-search-wrap");
    if (searchWrap && !searchWrap.contains(event.target) && !event.target.closest?.(".search-clear")) { const result = $("#search-results"); if (result) result.hidden = true; }
    if (!event.target.closest(".topbar-popover-wrap") && (state.modal === "profile" || state.modal === "notifications")) { state.modal = null; renderTopbar(); }
    if (state.modal === "map-filters" && !event.target.closest(".map-filter-popover") && !event.target.closest('[data-action="map-filter"]')) {
      state.modal = null;   // close only the dropdown: rebuilding the map here would cut a zoom or pan the click started
      $(".map-filter-popover")?.remove();
      $('[data-action="map-filter"]')?.setAttribute("aria-expanded", "false");
    }
    const sidebarElement = $("#sidebar");
    if (sidebarElement?.classList.contains("mobile-open") && !sidebarElement.contains(event.target) && !event.target.closest(".mobile-menu")) sidebarElement.classList.remove("mobile-open");
  }

  document.addEventListener("click", handleClick);
  document.addEventListener("input", handleInput);
  document.addEventListener("change", handleChange);
  document.addEventListener("submit", handleSubmit);
  document.addEventListener("click", handleOutsideClick, true);
  document.addEventListener("keydown", (event) => {
    // search results: Enter opens the first one, arrow keys move between them
    const results = $$("#search-results:not([hidden]) button");
    if (results.length && (event.target.id === "global-search" || event.target.closest?.("#search-results")) && ["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) {
      const at = results.indexOf(event.target);
      if (event.key === "Enter" && at < 0) { event.preventDefault(); results[0].click(); return; }
      if (event.key !== "Enter") { event.preventDefault(); (event.key === "ArrowDown" ? results[Math.min(at + 1, results.length - 1)] : at <= 0 ? $("#global-search") : results[at - 1]).focus(); return; }
    }
    if (event.key === "Escape" && !state.gate) {
      if (state.drawerIncidentId) { state.drawerIncidentId = null; renderOverlay(); }
      if (state.modal === "profile" || state.modal === "notifications") { state.modal = null; renderTopbar(); }
      else if (state.modal) { state.modal = null; renderApp(); }
      const results = $("#search-results"); if (results) results.hidden = true;
    }
  });

  state.theme = resolvedTheme();
  document.body.dataset.theme = state.theme;
  DARK_QUERY.addEventListener("change", () => { if (state.themePref === "system") toggleTheme("system", null); });
  MOTION_QUERY.addEventListener("change", () => setSmoothScroll(!reducedMotion()));
  startSmoothScroll();
  boot();
})();
