/* BACKEND INTEGRATION: Keep transport in a separate client-side adapter. Normalize responses to the fixture shapes from src/data/mock-data.js before passing them into this UI. */
(function () {
  "use strict";

  const MOCKS = window.ACCISENSE_MOCKS;
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  // BACKEND INTEGRATION: This browser storage is for theme/preferences and demo options only; use the data adapter for camera, incident, and video records.
  const safeStore = {
    get(key, fallback) { try { const value = localStorage.getItem(`accisense:${key}`); return value ? JSON.parse(value) : fallback; } catch { return fallback; } },
    set(key, value) { try { localStorage.setItem(`accisense:${key}`, JSON.stringify(value)); } catch {} }
  };

  const state = {
    page: "dashboard",
    theme: safeStore.get("theme", "light"),
    settingsTab: "General",
    incidents: MOCKS.incidents.map((incident) => ({ ...incident })),
    notifications: MOCKS.notifications.map((notice) => ({ ...notice })),
    locations: MOCKS.locations.map((location) => ({ ...location })),
    cameras: MOCKS.cameras.map((camera) => ({ ...camera })),
    facilities: MOCKS.facilities.map((facility) => ({ ...facility })),
    runs: MOCKS.detectorRuns || [],
    events: MOCKS.detectorEvents || [],
    dataMode: "fixture",
    dataError: "",
    dataLoadedAt: null,
    auth: window.ACCISENSE_DATA?.currentUser?.() || null,
    alertSettings: null,
    responders: [],
    notifications: [],
    nearestCache: {},
    alertResponderId: null,
    alertBusy: false,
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
    searchText: "",
    logSearch: "",
    logSeverity: "All severities",
    logStatus: "All statuses",
    logRange: "Last 30 days",
    logDate: "",
    logPage: 1,
    pageSize: 15,
    logView: "action",          // action = Needs action queue | handled | all
    logChipHigh: false,
    logChipToday: false,
    logFiltersOpen: false,
    logExpanded: new Set(),
    footageRange: "Last 24 hours",
    footageSearch: "",
    footagePlaying: false,
    footageLive: true,
    footageVolume: true,
    footageHD: true,
    mapType: "Traffic",
    chartRange: "Last 7 days",
    footageProgress: 0,
    drawerIncidentId: null,
    modal: null,
    toastTimer: null,
    refreshInProgress: false,
    settings: safeStore.get("settings", {
      refreshInterval: "1 minute", defaultMap: "Traffic", realTimeAlerts: true,
      autoReports: true, videoClips: true, quietHours: false, emailAlerts: true,
      soundAlerts: false, twoFactor: true, compactMode: false,
      quietHoursStart: "22:00", quietHoursEnd: "07:00"
    }),
    connectedIntegrations: safeStore.get("integrations", []),
    users: safeStore.get("users", MOCKS.users.map((user) => ({ ...user })))
  };
  if (!Array.isArray(state.connectedIntegrations)) state.connectedIntegrations = [];
  if (!Array.isArray(state.users)) state.users = [];
  if (state.settings.defaultMap === "Incident density") state.mapType = "Incident density";

  const ICONS = {
    grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    camera: '<rect x="3" y="7" width="14" height="11" rx="2"/><path d="m17 11 4-2v7l-4-2M8 7l1.5-3h4L15 7"/>',
    pin: '<path d="M20 10c0 5-8 11-8 11S4 15 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.5"/>',
    list: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4 6h.01M4 12h.01M4 18h.01"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="m19.4 15 .1.1a1.8 1.8 0 0 1-2.5 2.5l-.1-.1a1.8 1.8 0 0 0-3 .9v.2a1.8 1.8 0 0 1-3.6 0v-.2a1.8 1.8 0 0 0-3-.9l-.1.1a1.8 1.8 0 1 1-2.5-2.5l.1-.1a1.8 1.8 0 0 0-.9-3h-.2a1.8 1.8 0 0 1 0-3.6h.2a1.8 1.8 0 0 0 .9-3l-.1-.1a1.8 1.8 0 1 1 2.5-2.5l.1.1a1.8 1.8 0 0 0 3-.9v-.2a1.8 1.8 0 0 1 3.6 0v.2a1.8 1.8 0 0 0 3 .9l.1-.1a1.8 1.8 0 1 1 2.5 2.5l-.1.1a1.8 1.8 0 0 0 .9 3h.2a1.8 1.8 0 0 1 0 3.6h-.2a1.8 1.8 0 0 0-.9 3Z"/>',
    bell: '<path d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/>',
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
    fullscreen: '<path d="M8 3H5a2 2 0 0 0-2 2v3m13-5h3a2 2 0 0 1 2 2v3M3 16v3a2 2 0 0 0 2 2h3m13-5v3a2 2 0 0 1-2 2h-3"/>',
    check: '<path d="m5 12 4 4L19 6"/>',
    alert: '<path d="M10.3 3.9 2.8 17a2 2 0 0 0 1.7 3h15a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4m0 4h.01"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    filter: '<path d="M4 6h16M7 12h10m-7 6h4"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4m4-5 5 5 5-5m-5 5V3"/>',
    close: '<path d="m18 6-12 12M6 6l12 12"/>',
    plus: '<path d="M12 5v14m-7-7h14"/>',
    minus: '<path d="M5 12h14"/>',
    refresh: '<path d="M20 7v5h-5M4 17v-5h5"/><path d="M5.5 9a7 7 0 0 1 11.7-2L20 12M4 12l2.8 5a7 7 0 0 0 11.7-2"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m8-10a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm6-3a4 4 0 0 1 0 8m6 5v-2a4 4 0 0 0-3-3.9"/>',
    shield: '<path d="M12 22s8-4 8-11V5l-8-3-8 3v6c0 7 8 11 8 11Z"/><path d="m9 12 2 2 4-4"/>',
    layers: '<path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 12 9 5 9-5M3 16l9 5 9-5"/>',
    spark: '<path d="m12 3 1.9 5.8L20 11l-6.1 2.2L12 19l-2-5.8L4 11l6-2.2L12 3Zm7 12 .8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15Z"/>',
    eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
    chevronLeft: '<path d="m15 18-6-6 6-6"/>',
    chevronRight: '<path d="m9 18 6-6-6-6"/>',
    calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18"/>',
    location: '<path d="M12 21s7-4.4 7-11a7 7 0 1 0-14 0c0 6.6 7 11 7 11Z"/><circle cx="12" cy="10" r="2"/>',
    keyboard: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M8 13h.01M12 13h.01M16 13h.01M8 16h8"/>'
  };
  function icon(name, size = 18, extra = "") {
    return `<svg class="icon ${extra}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ICONS.spark}</svg>`;
  }
  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
  }
  const isLive = () => state.dataMode === "live";
  const datasetLabel = () => state.dataMode === "live" ? "Live · Supabase" : state.dataMode === "error" ? (lastDataSignature ? "Supabase unreachable · last loaded data" : "Supabase unreachable · fixtures") : MOCKS.datasetMode;
  const ROLE_RANK = { viewer: 0, operator: 1, admin: 2 };
  // Fixture mode has no accounts: everything is a local demo, so the demo user may do everything.
  const can = (role) => !window.ACCISENSE_DATA?.enabled || (ROLE_RANK[state.staff?.role] ?? -1) >= ROLE_RANK[role];
  function who() {
    if (!state.staff) return MOCKS.operator;
    const name = state.staff.full_name || state.staff.email;
    const initials = name.split(/[\s@._-]+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("") || "?";
    return { name, initials, role: state.staff.role.replace(/^./, (c) => c.toUpperCase()) };
  }
  const getIncident = (id) => state.incidents.find((incident) => incident.id === id);
  const getCamera = (id) => state.cameras.find((camera) => camera.id === id);

  function streamSurface(camera, compact = false) {
    const unavailableText = camera.status === "offline" ? "Camera offline" : camera.status === "maintenance" ? "Maintenance in progress" : "Stream source not configured";
    return `<div class="stream-surface ${compact ? "compact-stream" : ""}" data-camera-id="${escapeHtml(camera.id)}"><video ${compact ? "" : 'id="camera-video"'} class="stream-video" data-camera-id="${escapeHtml(camera.id)}" muted playsinline></video><div class="stream-empty">${icon("camera", compact ? 18 : 24)}<strong>${unavailableText}</strong>${compact ? "" : `<small>Video sources can be attached through the frontend stream adapter.</small>`}</div><span class="stream-status ${camera.status}"><i></i>Fixture · ${camera.status}</span></div>`;
  }

  function sidebar() {
    const items = [
      ["dashboard", "grid", "Dashboard"], ["footage", "camera", "Footage"], ["maps", "pin", "Maps"], ["logs", "list", "Incident logs"], ["settings", "settings", "Settings"]
    ];
    return `<aside class="sidebar" id="sidebar">
      <button class="brand" data-page="dashboard" aria-label="AcciSense dashboard"><img class="brand-logo" src="src/assets/accisense-logo-cropped.png" alt=""/><span class="brand-name">Acci<span>Sense</span></span><span class="brand-caption">Traffic intelligence</span></button>
      <div class="workspace-label">Workspace <button class="icon-button tiny" data-action="workspace-menu" aria-label="Workspace options">${icon("chevron", 13)}</button></div>
      <nav class="primary-nav" aria-label="Main navigation">${items.map(([page, glyph, label]) => `<button class="nav-link ${state.page === page ? "active" : ""}" data-page="${page}" ${state.page === page ? 'aria-current="page"' : ""}>${icon(glyph, 18)}<span>${label}</span>${page === "logs" ? `<span class="nav-count">${state.incidents.length}</span>` : ""}</button>`).join("")}</nav>
      <div class="sidebar-bottom">
        <button class="help-link" data-action="help">${icon("spark", 16)} <span>Help &amp; support</span>${icon("arrow", 14, "help-arrow")}</button>
        <div class="sidebar-footer"><span>${isLive() ? "AcciSense · Live" : "AcciSense · Fixtures"}</span><button class="icon-button tiny" data-action="about" aria-label="About AcciSense">${icon("more", 16)}</button></div>
      </div>
    </aside>`;
  }

  function topbar() {
    const unread = state.notifications.filter((notice) => notice.unread).length;
    return `<header class="topbar">
      <button class="mobile-menu icon-button" data-action="mobile-menu" aria-label="Toggle navigation">${icon("menu", 19)}</button>
      <div class="global-search-wrap">${icon("search", 17)}<input id="global-search" type="search" value="${escapeHtml(state.searchText)}" placeholder="Search incidents, locations, or camera IDs…" autocomplete="off" aria-label="Search incidents, locations, or camera IDs"/><kbd>⌘ K</kbd><div id="search-results" class="search-results" hidden></div></div>
      <div class="topbar-actions">
        <span class="topbar-date">${icon("calendar", 15)} <span>${new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" }).format(new Date())}</span><span class="fixture-indicator">${isLive() ? "Live" : "Fixture"}</span></span>
        <button class="theme-button" data-action="toggle-theme" aria-label="Switch to ${state.theme === "dark" ? "light" : "dark"} theme" title="Switch theme">${icon(state.theme === "dark" ? "sun" : "moon", 17)}</button>
        <div class="topbar-popover-wrap"><button class="notification-button" data-action="toggle-notifications" aria-label="Notifications, ${unread} unread">${icon("bell", 18)}${unread ? `<span class="notification-badge">${unread}</span>` : ""}</button>${state.modal === "notifications" ? notificationPopover() : ""}</div>
        <div class="topbar-popover-wrap profile-wrap"><button class="profile-button" data-action="toggle-profile"><span class="avatar avatar-small">${escapeHtml(who().initials)}</span><span class="profile-name">${escapeHtml(who().name)}</span>${icon("chevron", 14)}</button>${state.modal === "profile" ? profilePopover() : ""}</div>
      </div>
    </header>`;
  }

  function notificationPopover() {
    return `<div class="popover notification-popover"><div class="popover-head"><div><strong>Notifications</strong><span>${state.notifications.filter((item) => item.unread).length} unread</span></div><button class="text-button" data-action="mark-all-read">Mark all read</button></div><div class="notification-list">${state.notifications.map((item) => `<button class="notification-item ${item.unread ? "unread" : ""}" data-action="open-notification" data-id="${item.id}"><span class="notification-icon ${item.icon}">${icon(item.icon === "alert" ? "alert" : item.icon === "camera" ? "camera" : "check", 15)}</span><span class="notification-copy"><strong>${escapeHtml(item.title)}</strong><span>${escapeHtml(item.text)}</span><small>${escapeHtml(item.time)}</small></span>${item.unread ? '<span class="unread-dot"></span>' : ""}</button>`).join("")}</div><button class="popover-footer-button" data-action="open-logs">View incident logs ${icon("arrow", 14)}</button></div>`;
  }

  function profilePopover() {
    return `<div class="popover profile-popover"><div class="profile-card"><span class="avatar">${escapeHtml(who().initials)}</span><span><strong>${escapeHtml(who().name)}</strong><small>${escapeHtml(who().role)}</small></span></div><button data-action="open-account">${icon("users", 16)} Account preferences</button><button data-action="keyboard-shortcuts">${icon("keyboard", 16)} Keyboard shortcuts <kbd>⌘ K</kbd></button><div class="popover-divider"></div><button data-action="about">${icon("spark", 16)} About AcciSense</button>${state.staff ? `<div class="popover-divider"></div><button data-action="sign-out">${icon("arrow", 16)} Sign out</button>` : ""}</div>`;
  }

  // ===== Scrolling: eased wheel scrolling (Lenis), cards that fade up as they come into view, a lifted top bar =====
  const REDUCED_MOTION = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  // areas with their own scrolling keep native wheel behaviour
  const OWN_SCROLL = ".incident-drawer, .modal-card, .popover, .responder-list, .map-popup, .leaflet-container, .search-results, .logs-table-wrap, .map-filter-popover, .camera-list, select";
  let lenis = null;
  function startSmoothScroll() {
    addEventListener("scroll", () => document.body.classList.toggle("scrolled", scrollY > 8), { passive: true });
    if (!window.Lenis || REDUCED_MOTION) return;
    lenis = new window.Lenis({ duration: 1.1, easing: (t) => 1 - Math.pow(1 - t, 4), smoothWheel: true, prevent: (node) => Boolean(node.closest?.(OWN_SCROLL)) });
    const frame = (time) => { lenis.raf(time); requestAnimationFrame(frame); };
    requestAnimationFrame(frame);
  }
  const scrollToTop = () => (lenis ? lenis.scrollTo(0, { duration: .6 }) : scrollTo({ top: 0, behavior: REDUCED_MOTION ? "auto" : "smooth" }));

  // Only after a page change: live refreshes redraw the page without hiding anything.
  function revealBelowFold() {
    if (REDUCED_MOTION || !("IntersectionObserver" in window)) return;
    const fold = scrollY + innerHeight;   // measured in page coordinates: the scroll back to the top is still running
    const items = $$("#page-content :is(.panel, .metric-card, .settings-card, .map-location-card)").filter((el) => el.getBoundingClientRect().top + scrollY > fold);
    const seen = new IntersectionObserver((entries) => entries.forEach((entry) => {
      if (entry.isIntersecting) { entry.target.classList.add("in-view"); seen.unobserve(entry.target); }
    }), { rootMargin: "0px 0px -6% 0px" });
    items.forEach((el) => { el.classList.add("reveal"); seen.observe(el); });
  }

  function setPage(page) {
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
  function locationOptions(placeholder = "Select a monitoring area") {
    return `<option value="">${escapeHtml(placeholder)}</option>${state.locations.map((location) => `<option value="${escapeHtml(location.name)}">${escapeHtml(location.name)}</option>`).join("")}`;
  }

  function severityPill(severity) { return `<span class="severity-pill severity-${String(severity).toLowerCase()}"><i></i>${escapeHtml(severity)}</span>`; }
  function statusPill(status) { return `<span class="status-pill status-${String(status).toLowerCase().replace(/\s+/g, "-")}"><i></i>${escapeHtml(status)}</span>`; }
  function cameraCard(camera) {
    return `<button class="camera-preview-card" data-action="open-camera" data-camera="${camera.id}" aria-label="Open ${escapeHtml(camera.name)} camera">
      ${streamSurface(camera, true)}
      <div class="camera-card-meta"><span><strong>${escapeHtml(camera.id)}</strong><small>${escapeHtml(camera.name)}</small></span><span class="camera-card-status"><i class="status-dot ${camera.status === "live" ? "online" : camera.status === "offline" ? "offline" : "maintenance"}"></i>Fixture · ${escapeHtml(camera.status)}</span></div>
    </button>`;
  }

  function incidentRow(incident, compact = false) {
    return `<div class="incident-row ${compact ? "compact" : ""}"><span class="incident-row-marker sev-${incident.severity.toLowerCase()}">${icon(incident.severity === "High" ? "alert" : incident.severity === "Low" ? "check" : "alert", 14)}</span><button class="incident-row-main" data-action="open-incident" data-id="${incident.id}"><span><strong>${escapeHtml(incident.location)}</strong>${severityPill(incident.severity)}</span><small>${escapeHtml(incident.id)} <i>·</i> ${escapeHtml(incident.time)}</small></button>${statusPill(incident.dispatchStatus)}<button class="icon-button tiny row-arrow" data-action="open-incident" data-id="${incident.id}" aria-label="View ${incident.id}">${icon("chevronRight", 15)}</button></div>`;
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

  const EVENT_KIND = { verified: "incident", damage: "incident", solo: "incident", stranded: "incident", rejected: "system", merged: "relayed", relink: "camera" };
  function activityItems() {
    if (!isLive()) return MOCKS.activity;
    return state.events.filter((e) => e.event !== "relink").slice(-4).reverse()
      .map((e) => ({ kind: EVENT_KIND[e.event] || "system", text: `${titleCase(e.event)}: ${e.detail}`, time: `${e.source || ""}${e.t != null ? ` @ ${e.t.toFixed(1)} s` : ""}` }));
  }

  function dashboardPage() {
    const chart = activityChart(state.chartRange);
    const relayed = state.incidents.filter((incident) => incident.dispatchStatus === "Auto-relayed").length;
    const highSeverity = state.incidents.filter((incident) => incident.severity === "High").length;
    const online = state.cameras.filter((camera) => camera.status === "live").length;
    const cards = [
      ["Incident records", state.incidents.length, "alert"],
      ["Cameras online", `${online} / ${state.cameras.length}`, "camera"],
      isLive() ? ["Awaiting review", state.incidents.filter((incident) => incident.dispatchStatus === "Awaiting review").length, "clock"] : ["Auto-relayed", relayed, "arrow"],
      ["High severity", highSeverity, "alert"]
    ];
    const action = `<span class="fixture-label">${escapeHtml(datasetLabel())}</span><button class="button button-secondary" data-action="refresh-dashboard">${icon("refresh", 15)} Refresh view</button>`;
    const recent = [...state.incidents].sort((a, b) => `${b.date} ${b.time}`.localeCompare(`${a.date} ${a.time}`)).slice(0, 5);
    return `${pageHeading("Dashboard", action)}
      <section class="metric-grid" aria-label="Incident summary">${cards.map(([label, value, glyph]) => `<article class="metric-card"><div class="metric-card-top"><span>${escapeHtml(label)}</span><span class="metric-icon">${icon(glyph, 17)}</span></div><div class="metric-value-row"><strong>${value}</strong></div></article>`).join("")}</section>
      <section class="dashboard-main-grid">
        <div class="panel live-panel"><div class="panel-header"><div class="panel-title-wrap"><span class="panel-title-icon lime-icon">${icon("camera", 17)}</span><h2>Camera feeds</h2></div><button class="button button-quiet" data-page="footage">All cameras ${icon("arrow", 14)}</button></div><div class="live-camera-grid">${state.cameras.filter((camera) => camera.status === "live").slice(0, 4).map((camera) => cameraCard(camera)).join("")}</div><div class="panel-foot"><span><i class="status-dot online"></i> ${online} of ${state.cameras.length} fixtures marked live</span><button data-page="footage" class="text-button">Camera list ${icon("arrow", 13)}</button></div></div>
        <div class="panel incidents-panel"><div class="panel-header"><div class="panel-title-wrap"><span class="panel-title-icon amber-icon">${icon("alert", 17)}</span><h2>Recent incidents</h2></div><button class="icon-button" data-page="logs" aria-label="View all incidents">${icon("arrow", 16)}</button></div><div class="incident-list">${recent.map((incident) => incidentRow(incident, true)).join("")}</div><button class="panel-full-link" data-page="logs">View all records ${icon("arrow", 14)}</button></div>
      </section>
      <section class="dashboard-lower-grid"><div class="panel chart-panel"><div class="panel-header"><div class="panel-title-wrap"><span class="panel-title-icon blue-icon">${icon("layers", 17)}</span><div><h2>Detection and relay activity</h2><p>${escapeHtml(chart.caption)}</p></div></div><select class="select-compact" id="chart-range" aria-label="Incident activity range"><option ${state.chartRange === "Last 7 days" ? "selected" : ""}>Last 7 days</option><option ${state.chartRange === "Last 30 days" ? "selected" : ""}>Last 30 days</option><option ${state.chartRange === "This year" ? "selected" : ""}>This year</option></select></div><div class="chart-legend"><span><i></i> Detected</span><span><i></i> Auto-relayed</span></div><div class="activity-chart" role="img" aria-label="Incident detection and relay counts for ${escapeHtml(state.chartRange.toLowerCase())}">${chart.counts.map((item) => `<div class="chart-column" title="${escapeHtml(item.label)}: ${item.detected} detected, ${item.relayed} auto-relayed"><div class="chart-bars"><span class="chart-bar detected" style="height:${Math.max(item.detected ? 4 : 0, item.detected / chart.max * 100)}%"></span><span class="chart-bar relayed" style="height:${Math.max(item.relayed ? 4 : 0, item.relayed / chart.max * 100)}%"></span></div><small>${escapeHtml(item.label)}</small></div>`).join("")}</div></div>
        <div class="panel activity-panel"><div class="panel-header"><div class="panel-title-wrap"><span class="panel-title-icon purple-icon">${icon("clock", 17)}</span><h2>Recent activity</h2></div><button class="icon-button" data-action="activity-details" aria-label="Activity details">${icon("more", 16)}</button></div><div class="timeline-list">${activityItems().map((event) => `<div class="timeline-item"><span class="timeline-icon ${event.kind}">${icon(event.kind === "incident" ? "alert" : event.kind === "camera" ? "camera" : event.kind === "relayed" ? "check" : "shield", 14)}</span><span><strong>${escapeHtml(event.text)}</strong><small>${escapeHtml(event.time)} <i>·</i> ${isLive() ? "Detector note" : "Fixture activity"}</small></span></div>`).join("")}</div><button class="panel-full-link" data-action="activity-details">Activity details ${icon("arrow", 14)}</button></div></section>`;
  }

  function footagePage() {
    const camera = getCamera(state.selectedCamera) || state.cameras[0];
    const linked = state.incidents.find((incident) => incident.cameraId === camera.id && incident.dispatchStatus === "Auto-relayed");
    const cameraList = state.cameras.filter((item) => {
      const statusMatch = state.cameraStatus === "all" || (state.cameraStatus === "online" ? item.status === "live" : item.status !== "live");
      const searchMatch = `${item.id} ${item.name} ${item.location} ${item.locationDescription || ""}`.toLowerCase().includes(state.footageSearch.toLowerCase());
      return statusMatch && searchMatch;
    });
    const action = `<button class="button button-secondary" data-action="add-camera">${icon("plus", 15)} Set up camera</button><div class="segmented footage-mode"><button id="live-mode-button" class="${state.footageLive ? "selected" : ""}" data-action="footage-mode" data-mode="live">Live status</button><button id="recorded-mode-button" class="${state.footageLive ? "" : "selected"}" data-action="footage-mode" data-mode="recordings">Recordings</button></div>${camera.status !== "live" ? `<button class="button button-primary" data-action="retry-camera">${icon("refresh", 15)} Retry camera</button>` : ""}`;
    return `${pageHeading("Footage", action)}
      <div class="toolbar footage-toolbar"><div class="segmented" aria-label="Filter camera status"><button class="${state.cameraStatus === "all" ? "selected" : ""}" data-action="camera-filter-status" data-status="all">All cameras <span>${state.cameras.length}</span></button><button class="${state.cameraStatus === "online" ? "selected" : ""}" data-action="camera-filter-status" data-status="online">Online <span>${state.cameras.filter((item) => item.status === "live").length}</span></button><button class="${state.cameraStatus === "attention" ? "selected" : ""}" data-action="camera-filter-status" data-status="attention">Needs attention <span>${state.cameras.filter((item) => item.status !== "live").length}</span></button></div><label class="toolbar-select">${icon("clock", 15)}<select id="footage-range" aria-label="Recording time range"><option ${state.footageRange === "Last 24 hours" ? "selected" : ""}>Last 24 hours</option><option ${state.footageRange === "Last 7 days" ? "selected" : ""}>Last 7 days</option><option ${state.footageRange === "Last 30 days" ? "selected" : ""}>Last 30 days</option></select>${icon("chevron", 13)}</label><label class="toolbar-search">${icon("search", 15)}<input id="camera-filter" type="search" value="${escapeHtml(state.footageSearch)}" placeholder="Search cameras…"/></label><button class="button button-quiet" data-action="export-footage">${icon("download", 15)} Export frame</button></div>
      <div class="footage-layout"><section class="panel camera-list-panel"><div class="panel-header"><div><h2>Camera list</h2><p>${cameraList.length} configured</p></div><button class="icon-button" data-action="refresh-cameras" aria-label="Refresh camera list">${icon("refresh", 15)}</button></div><div class="camera-list">${cameraList.length ? cameraList.map((item) => `<button class="camera-list-item ${state.selectedCamera === item.id ? "selected" : ""}" data-action="select-camera" data-camera="${item.id}"><span class="camera-row-icon">${icon("camera", 16)}</span><span class="camera-row-copy"><strong>${escapeHtml(item.id)} <i class="status-dot ${item.status === "live" ? "online" : item.status === "offline" ? "offline" : "maintenance"}"></i></strong><small>${escapeHtml(item.location)} · ${escapeHtml(item.name)}</small></span>${icon("chevronRight", 14)}</button>`).join("") : '<div class="empty-state small-empty"><span class="empty-icon">' + icon("search", 19) + '</span><strong>No cameras found</strong><small>Try a different search or filter.</small></div>'}</div><div class="camera-list-footer"><span class="status-dot online"></span> ${state.cameras.filter((item) => item.status === "live").length} live status</div></section>
        <section class="panel video-panel"><div class="video-panel-header"><div><div class="video-title-row"><span class="live-indicator ${camera.status !== "live" ? "is-offline" : ""}"><i></i>Fixture · ${camera.status}</span><span class="camera-ref">${escapeHtml(camera.id)}</span><span class="stream-mode-badge">${state.footageLive ? "LIVE MODE" : `RECORDINGS · ${escapeHtml(state.footageRange.toUpperCase())}`}</span></div><h2>${escapeHtml(camera.name)} <span>· ${escapeHtml(camera.location)}</span></h2><p class="location-context">${escapeHtml(camera.locationDescription || "")}</p></div><button class="icon-button" data-action="camera-details" aria-label="Camera details">${icon("more", 17)}</button></div>
        <div class="video-frame" data-camera-id="${camera.id}">${streamSurface(camera)}</div>
        <div class="video-controls"><button class="video-control-button primary-control" data-action="toggle-play" aria-label="${state.footagePlaying ? "Pause" : "Play"}">${icon(state.footagePlaying ? "pause" : "play", 17)}</button><span class="video-time" data-video-position>--:--</span><input class="scrubber" id="footage-seek" type="range" min="0" max="100" value="${state.footageProgress}" aria-label="Seek video" disabled/><span class="video-time" data-video-duration>--:--</span><button class="video-control-button" data-action="toggle-volume" aria-label="Toggle audio">${icon(state.footageVolume ? "volume" : "volumeOff", 16)}</button><button class="video-control-button hd-button" data-action="toggle-hd" aria-label="Request video quality">${state.footageHD ? "HD" : "SD"}</button><button class="video-control-button" data-action="fullscreen">${icon("fullscreen", 16)}<span class="sr-only">Toggle full screen</span></button></div>
        ${linked ? `<button class="linked-incident" data-action="open-incident" data-id="${linked.id}">${icon("alert", 15)}<span><strong>${escapeHtml(linked.id)}</strong><small>${escapeHtml(linked.type)} · ${escapeHtml(linked.location)}</small></span>${severityPill(linked.severity)}${icon("chevronRight", 15)}</button>` : ""}
        <div class="video-panel-footer"><span><i class="status-dot ${camera.status === "live" ? "online" : camera.status === "offline" ? "offline" : "maintenance"}"></i>${camera.status === "live" ? "No stream source attached" : `Camera ${camera.status}`}</span><button class="text-button" data-action="open-camera-map">${icon("pin", 14)} View on map</button></div></section></div>`;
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
      if (lat != null) groups.set(camera.id, { key: camera.id, camera, lat, lng, incidents: [] });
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
    if (!camera || camera.lat == null || !nearest) return;
    nearestLine = window.L.polyline([[camera.lat, camera.lng], [nearest.lat, nearest.lng]], { className: "nearest-line", weight: 3, dashArray: "6 8" })
      .addTo(leafletMap).bindTooltip(`Nearest: ${nearest.name} · ${distanceLabel(nearest)}`, { permanent: true, direction: "center", className: "nearest-tooltip" });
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

  function initMap() {
    if (leafletMap) { leafletMap.remove(); leafletMap = null; nearestLine = null; }
    const host = $("#leaflet-map");
    if (!host) return;
    const L = window.L;
    if (!L) { host.innerHTML = `<div class="empty-state"><strong>The map could not load</strong><small>Leaflet and the map tiles come from the internet: check the connection.</small></div>`; return; }
    const map = L.map(host, { zoomControl: true, scrollWheelZoom: true });
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors'
    }).addTo(map);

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
    if (state.mapCameraId && markers[state.mapCameraId]) markers[state.mapCameraId].openPopup();
  }

  function mapsPage() {
    const visibleIncidents = state.incidents.filter((incident) => state.mapSeverities.has(incident.severity));
    const responders = mapResponders();
    return `${pageHeading("Incident map", `<button class="button button-secondary" data-action="map-center">${icon("location", 15)} Show all cameras</button>`)}
      <div class="map-toolbar"><div class="map-status-line"><span>${escapeHtml(datasetLabel())}</span><i></i><span>${visibleIncidents.length} incidents</span><i></i><span>${state.cameras.length} cameras</span><i></i><span>${responders.length} responders</span></div><div class="map-toolbar-actions"><button class="map-layer-button ${state.mapType === "Traffic" ? "selected" : ""}" data-action="map-type" data-map-type="Traffic">${icon("camera", 15)} Cameras</button><button class="map-layer-button ${state.mapType === "Incident density" ? "selected" : ""}" data-action="map-type" data-map-type="Incident density">${icon("alert", 15)} Incident density</button><button class="map-layer-button ${state.mapShowResponders ? "selected" : ""}" data-action="map-responders" aria-pressed="${state.mapShowResponders}">${icon("plus", 15)} Responders</button><button class="map-tool-button" data-action="map-filter" aria-label="Filter incidents by severity">${icon("filter", 16)}</button></div></div>
      ${state.modal === "map-filters" ? `<div class="map-filter-popover">${["High", "Moderate", "Low"].map((severity) => `<label><input type="checkbox" data-action="map-severity" data-severity="${severity}" ${state.mapSeverities.has(severity) ? "checked" : ""}/>${severityPill(severity)}</label>`).join("")}</div>` : ""}
      <section class="panel map-panel"><div id="leaflet-map" class="leaflet-host" aria-label="Incident map"></div><div class="map-footer"><div class="map-legend"><span><i class="severity-dot high"></i> High</span><span><i class="severity-dot moderate"></i> Moderate</span><span><i class="severity-dot low"></i> Low</span><span><i class="camera-legend-dot"></i> Camera, no incidents</span><span><i class="facility-legend-dot"></i> Responder</span></div><span class="map-updated">Each camera marker shows how many incidents it recorded</span></div></section>
      <section class="panel map-locations-panel"><div class="panel-header"><div><h2>Monitoring areas</h2><p>Barangays covered by this workspace</p></div><span class="fixture-label">${state.locations.length} areas</span></div><div class="map-location-grid">${state.locations.map((location) => `<article class="map-location-card"><strong>${escapeHtml(location.name)}</strong><small>${escapeHtml(location.description)}</small></article>`).join("")}</div></section>`;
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
  function baseFilteredIncidents() {
    const today = localDateKey(new Date());
    const oldestDate = (daysBack) => {
      const date = new Date();
      date.setDate(date.getDate() - daysBack);
      return localDateKey(date);
    };
    return state.incidents.filter((incident) => {
      const query = state.logSearch.toLowerCase().trim();
      const matchesQuery = !query || `${incident.id} ${incident.location} ${incident.locationDescription || ""} ${incident.cameraId} ${incident.type} ${incident.detection?.medical || ""} ${incident.detection?.kind || ""} ${incident.detection?.source || ""}`.toLowerCase().includes(query);
      const matchesSeverity = state.logSeverity === "All severities" || incident.severity === state.logSeverity;
      const matchesStatus = state.logStatus === "All statuses" || incident.dispatchStatus === state.logStatus;
      const matchesDate = !state.logDate || incident.date === state.logDate;
      const matchesRange = state.logRange === "All dates" ? true : state.logRange === "Last 24 hours" ? incident.date === today : state.logRange === "Last 7 days" ? incident.date >= oldestDate(6) : incident.date >= oldestDate(29);
      const matchesChips = (!state.logChipHigh || incident.severity === "High") && (!state.logChipToday || incident.date === today);
      return matchesQuery && matchesSeverity && matchesStatus && matchesDate && matchesRange && matchesChips;
    });
  }

  function inView(incident, view = state.logView) {
    return view === "all" || (view === "action" ? needsAction(incident) : !needsAction(incident));
  }

  // The records the page, the CSV export and the report use: the current tab, sorted for it.
  function filteredIncidents() {
    const list = baseFilteredIncidents().filter((i) => inView(i));
    return state.logView === "action"
      ? list.sort((a, b) => (SEV_RANK[b.severity] || 0) - (SEV_RANK[a.severity] || 0) || incidentTime(a) - incidentTime(b))   // worst, then waiting longest
      : list.sort((a, b) => incidentTime(b) - incidentTime(a));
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
    // keep the order of the sorted list, one entry per group
    return list.filter((i) => leadOf.has(i.id)).map((i) => leadOf.get(i.id));
  }

  function rowActions(incident) {
    if (!isLive() || !can("operator") || !needsAction(incident)) return `<button class="button button-table" data-action="open-incident" data-id="${incident.id}">Open</button>`;
    const busy = state.alertBusy ? "disabled" : "";
    if (incident.dispatchStatus === "Call failed" || isSevereIncident(incident))
      return `<button class="button button-table primary-table" data-action="alert-auto" data-id="${incident.id}" ${busy}>${icon("alert", 13)} Retry alert</button><button class="button button-table" data-action="alert-checked" data-id="${incident.id}" ${busy}>${icon("check", 13)} Checked</button>`;
    return `<button class="button button-table primary-table" data-action="alert-bridge" data-id="${incident.id}" ${busy}>${icon("users", 13)} Call hotline</button><button class="button button-table" data-action="alert-checked" data-id="${incident.id}" ${busy}>${icon("check", 13)} Checked</button>`;
  }

  function logRow(incident, group = null, child = false) {
    const count = group ? group.items.length : 1;
    const expanded = group && state.logExpanded.has(group.key);
    const camera = getCamera(incident.cameraId);
    const where = [incident.cameraId, camera?.name, incident.location].filter(Boolean).join(" · ");
    const badge = count > 1 ? `<button class="group-badge" data-action="toggle-log-group" data-group="${escapeHtml(group.key)}" aria-expanded="${expanded}">${count} alerts ${icon(expanded ? "chevron" : "chevronRight", 12)}</button>` : "";
    const status = needsAction(incident) ? statusPill(incident.dispatchStatus) : `<span class="status-quiet">${escapeHtml(incident.dispatchStatus)}</span>`;
    return `<tr class="log-row sev-${incident.severity.toLowerCase()} ${child ? "group-child" : ""}">
      <td class="log-what"><button class="log-open" data-action="open-incident" data-id="${incident.id}"><strong>${escapeHtml(titleCase(incident.type))}</strong><small>${escapeHtml(where)}</small></button>${badge}</td>
      <td class="log-when" title="${escapeHtml(`${incident.date} ${incident.time} · ${incident.id}`)}">${escapeHtml(relativeTime(incident))}</td>
      <td>${status}</td>
      <td class="table-action-cell">${rowActions(incident)}</td></tr>`;
  }

  function renderLogTable() {
    const base = baseFilteredIncidents();
    $$("[data-count-view]").forEach((el) => { el.textContent = groupIncidents(base.filter((i) => inView(i, el.dataset.countView))).length; });
    const groups = groupIncidents(filteredIncidents());
    const tbody = $("#logs-body");
    const empty = state.logView === "action"
      ? `<div class="empty-state table-empty"><span class="empty-icon">${icon("check", 20)}</span><strong>Nothing needs action</strong><small>Every incident in this view has been called or checked.</small><button class="button button-secondary" data-action="log-view" data-view="all">Show all incidents</button></div>`
      : `<div class="empty-state table-empty"><span class="empty-icon">${icon("search", 20)}</span><strong>No incidents match these filters</strong><small>Clear a filter or try a different search.</small><button class="button button-secondary" data-action="clear-log-filters">Clear filters</button></div>`;
    const start = (state.logPage - 1) * state.pageSize;
    const page = groups.slice(start, start + state.pageSize);
    if (tbody) tbody.innerHTML = groups.length
      ? page.map((g) => logRow(g.lead, g) + (state.logExpanded.has(g.key) ? g.items.filter((i) => i.id !== g.lead.id).sort((a, b) => incidentTime(b) - incidentTime(a)).map((i) => logRow(i, null, true)).join("") : "")).join("")
      : `<tr><td colspan="4">${empty}</td></tr>`;
    const pageCount = Math.max(1, Math.ceil(groups.length / state.pageSize));
    const alerts = groups.reduce((n, g) => n + g.items.length, 0);
    const pageLabel = $("#page-label");
    if (pageLabel) pageLabel.textContent = groups.length ? `Showing ${start + 1}–${Math.min(start + state.pageSize, groups.length)} of ${groups.length} incidents${alerts > groups.length ? ` (${alerts} alerts)` : ""}` : "No incidents to display";
    const pagination = $("#pagination");
    if (pagination) pagination.innerHTML = pageCount < 2 ? "" : `<button class="page-arrow" data-action="page-logs" data-page-number="${Math.max(1, state.logPage - 1)}" ${state.logPage === 1 ? "disabled" : ""} aria-label="Previous page">${icon("chevronLeft", 15)}</button>${Array.from({ length: pageCount }, (_, index) => index + 1).map((page) => `<button class="page-number ${page === state.logPage ? "current" : ""}" data-action="page-logs" data-page-number="${page}">${page}</button>`).join("")}<button class="page-arrow" data-action="page-logs" data-page-number="${Math.min(pageCount, state.logPage + 1)}" ${state.logPage >= pageCount ? "disabled" : ""} aria-label="Next page">${icon("chevronRight", 15)}</button>`;
  }

  function logsPage() {
    const base = baseFilteredIncidents();
    const count = (view) => groupIncidents(base.filter((i) => inView(i, view))).length;
    const tabs = [["action", "Needs action"], ["handled", "Handled"], ["all", "All"]].map(([view, label]) => `<button role="tab" aria-selected="${state.logView === view}" class="${state.logView === view ? "selected" : ""}" data-action="log-view" data-view="${view}">${label}<span data-count-view="${view}">${count(view)}</span></button>`).join("");
    const advanced = [state.logSeverity !== "All severities", state.logStatus !== "All statuses", state.logRange !== "Last 30 days", Boolean(state.logDate)].filter(Boolean).length;
    const severityFilter = `<label class="filter-select">${icon("filter", 14)}<select id="log-severity" aria-label="Filter by severity"><option ${state.logSeverity === "All severities" ? "selected" : ""}>All severities</option><option ${state.logSeverity === "High" ? "selected" : ""}>High</option><option ${state.logSeverity === "Moderate" ? "selected" : ""}>Moderate</option><option ${state.logSeverity === "Low" ? "selected" : ""}>Low</option></select>${icon("chevron", 13)}</label>`;
    const statusFilter = `<label class="filter-select"><select id="log-status" aria-label="Filter by status"><option ${state.logStatus === "All statuses" ? "selected" : ""}>All statuses</option>${["Awaiting review", "Auto-called", "Responder called", "Checked", "Call failed", "Auto-relayed"].map((st) => `<option ${state.logStatus === st ? "selected" : ""}>${st}</option>`).join("")}</select>${icon("chevron", 13)}</label>`;
    const rangeFilter = `<label class="filter-select date-filter">${icon("calendar", 14)}<select id="log-range" aria-label="Filter by date range"><option ${state.logRange === "All dates" ? "selected" : ""}>All dates</option><option ${state.logRange === "Last 30 days" ? "selected" : ""}>Last 30 days</option><option ${state.logRange === "Last 7 days" ? "selected" : ""}>Last 7 days</option><option ${state.logRange === "Last 24 hours" ? "selected" : ""}>Last 24 hours</option></select>${icon("chevron", 13)}</label>`;
    const exactDateFilter = `<label class="exact-date-filter"><span>On date</span><input id="log-date" type="date" value="${escapeHtml(state.logDate)}" max="${localDateKey(new Date())}" aria-label="Show incidents on a date"/></label>`;
    const searchFilter = `<label class="logs-search">${icon("search", 15)}<input id="log-search" type="search" value="${escapeHtml(state.logSearch)}" placeholder="Search incidents, cameras, places…"/></label>`;
    const chips = `<button class="filter-chip ${state.logChipHigh ? "on" : ""}" data-action="log-chip" data-chip="High" aria-pressed="${state.logChipHigh}">High only</button><button class="filter-chip ${state.logChipToday ? "on" : ""}" data-action="log-chip" data-chip="Today" aria-pressed="${state.logChipToday}">Today</button>`;
    const filtersButton = `<button class="filter-chip ${state.logFiltersOpen ? "on" : ""}" data-action="log-filters" aria-expanded="${state.logFiltersOpen}">${icon("filter", 14)} Filters${advanced ? `<span class="chip-count">${advanced}</span>` : ""}</button>`;
    const headingAction = `<button class="button button-secondary" data-action="export-csv">${icon("download", 15)} Export CSV</button><button class="button button-primary" data-action="create-report">${icon("layers", 15)} Create report</button>`;
    return `${pageHeading("Incident logs", headingAction)}
      <div class="logs-toolbar"><div class="log-tabs segmented" role="tablist" aria-label="Incident queue">${tabs}</div><div class="logs-toolbar-right">${searchFilter}${chips}${filtersButton}</div></div>
      ${state.logFiltersOpen ? `<div class="logs-advanced">${severityFilter}${statusFilter}${rangeFilter}${exactDateFilter}<button class="button button-quiet" data-action="clear-log-filters">${icon("refresh", 14)} Reset all</button></div>` : ""}
      <section class="panel logs-panel"><div class="logs-table-wrap"><table class="logs-table compact-logs"><thead><tr><th>Incident</th><th>When</th><th>Status</th><th><span class="sr-only">Actions</span></th></tr></thead><tbody id="logs-body"></tbody></table></div><div class="table-footer"><span id="page-label"></span><div class="pagination"><div id="pagination" class="pagination-buttons"></div></div></div></section>
      <div class="logs-summary"><div class="summary-note">${icon("shield", 16)} <span>${isLive() ? "Records come from the sjroad_v2 detector via <strong>Supabase</strong>." : "Records and dispatch information use <strong>local fixtures</strong>."} Alerts from one camera within 2 minutes are grouped as one incident.</span></div><span>${state.incidents.length} total records</span></div>`;
  }

  function switchSetting(key, value) {
    state.settings[key] = value;
    if (key === "defaultMap") state.mapType = value;
    if (key === "refreshInterval") scheduleLiveRefresh();
    safeStore.set("settings", state.settings);
    renderPage();
    showToast("Preference updated", "Your change is saved in this browser.");
  }
  function toggleControl(label, key, description) {
    return `<div class="setting-line"><span><strong>${label}</strong><small>${description}</small></span><button class="switch ${state.settings[key] ? "on" : ""}" role="switch" aria-checked="${state.settings[key]}" data-action="toggle-setting" data-setting="${key}" aria-label="${label}"><span></span></button></div>`;
  }

  function settingsContent() {
    if (state.settingsTab === "Emergency alerts") return emergencySettings();
    if (state.settingsTab === "General") return `<div class="settings-grid"><section class="panel settings-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("settings", 17)}</span><div><h2>General preferences</h2></div></div><div class="setting-line"><span><strong>Dashboard refresh interval</strong><small>Refresh the local fixture view.</small></span><label class="setting-select"><select data-setting-select="refreshInterval" aria-label="Dashboard refresh interval"><option>30 seconds</option><option ${state.settings.refreshInterval === "1 minute" ? "selected" : ""}>1 minute</option><option>5 minutes</option><option>Manual</option></select>${icon("chevron", 13)}</label></div><div class="setting-line"><span><strong>Default map layer</strong><small>Choose the layer shown when Maps opens.</small></span><label class="setting-select"><select data-setting-select="defaultMap" aria-label="Default map layer"><option ${state.settings.defaultMap === "Traffic" ? "selected" : ""}>Traffic</option><option ${state.settings.defaultMap === "Incident density" ? "selected" : ""}>Incident density</option></select>${icon("chevron", 13)}</label></div>${toggleControl("Incident alerts", "realTimeAlerts", "Show local notifications for fixture incidents.")}${toggleControl("Report summaries", "autoReports", "Prepare a summary from the current incident list.")}${toggleControl("Save video clips", "videoClips", "Keep the clip control available when a stream is connected.")}<div class="settings-card-footer"><span>Preferences are saved in this browser.</span><button class="button button-secondary" data-action="reset-settings">Reset defaults</button></div></section><section class="panel system-information-card"><div class="settings-card-heading"><span class="settings-card-icon info-icon">${icon("shield", 17)}</span><div><h2>Data source</h2></div></div>${dataSourceStatus()}<dl class="system-info-list"><div><dt>Incident records</dt><dd>${state.incidents.length} incidents</dd></div><div><dt>Camera records</dt><dd>${state.cameras.length} cameras</dd></div><div><dt>Detection runs</dt><dd>${state.runs.length} runs</dd></div><div><dt>Detector notes</dt><dd>${state.events.length} notes</dd></div><div><dt>Backend connection</dt><dd>${isLive() ? "Supabase" : "None"}</dd></div></dl><p class="local-note">${isLive() ? `Refreshes every ${escapeHtml(state.settings.refreshInterval)}.` : "Set url and anonKey in src/data/supabase-config.js to load live sjroad_v2 data."}</p></section>${detectionRunsPanel()}</div>`;
    if (state.settingsTab === "Notifications") return `<div class="settings-grid"><section class="panel settings-card"><div class="settings-card-heading"><span class="settings-card-icon amber-icon">${icon("bell", 17)}</span><div><h2>Notification preferences</h2><p>Choose which events should reach your team.</p></div></div>${toggleControl("Critical incident alerts", "realTimeAlerts", "Immediate in-app notifications for high severity incidents.")}${toggleControl("Email summaries", "emailAlerts", "Weekly summary of incidents and camera health.")}${toggleControl("Sound alerts", "soundAlerts", "Play a short tone when a high severity event is detected.")}${toggleControl("Quiet hours", "quietHours", "Pause non-critical notifications overnight.")}<div class="settings-card-footer"><span>Notification delivery is simulated in this demo.</span><button class="button button-secondary" data-action="preview-notification">Preview notification</button></div></section><section class="panel system-information-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("clock", 17)}</span><div><h2>Quiet hours</h2><p>Set when routine alerts are paused.</p></div></div><div class="quiet-hours-fields"><label>Start time<input type="time" data-quiet-hours="quietHoursStart" value="${escapeHtml(state.settings.quietHoursStart || "22:00")}" aria-label="Quiet hours start time"/></label><label>End time<input type="time" data-quiet-hours="quietHoursEnd" value="${escapeHtml(state.settings.quietHoursEnd || "07:00")}" aria-label="Quiet hours end time"/></label></div><div class="quiet-note">${icon("alert", 15)} Critical incident alerts remain active during quiet hours.</div><button class="button button-primary full-button" data-action="save-quiet-hours">Save quiet hours</button></section></div>`;
    if (state.settingsTab === "Users" && window.ACCISENSE_DATA?.enabled) return staffPanel();
    if (state.settingsTab === "Users") return `<div class="panel users-panel"><div class="users-panel-header"><div><h2>Team members</h2><p>Manage who can access this monitoring workspace.</p></div><button class="button button-primary" data-action="invite-user">${icon("plus", 15)} Invite teammate</button></div><div class="users-table"><div class="user-table-head"><span>Name</span><span>Role</span><span>Access</span><span></span></div>${state.users.map((user, index) => `<div class="user-table-row"><span class="user-ident"><span class="avatar ${index % 2 ? "avatar-alt" : ""}">${escapeHtml(user.initials)}</span><span><strong>${escapeHtml(user.name)}</strong><small>${escapeHtml(user.email)}</small></span></span><span class="user-role">${escapeHtml(user.role)}</span><span class="user-access"><i class="status-dot online"></i> Active</span><button class="icon-button" data-action="user-menu" data-user="${escapeHtml(user.email)}" aria-label="Manage ${escapeHtml(user.name)}">${icon("more", 16)}</button></div>`).join("")}</div><div class="users-panel-footer"><span>${state.users.length} team members <i>·</i> Demo workspace</span><span>${icon("shield", 14)} User management is simulated locally</span></div></div>`;
    if (state.settingsTab === "Integrations") return `<div class="integration-intro"><span class="settings-card-icon info-icon">${icon("layers", 17)}</span><div><h2>Connected services</h2><p>Connect tools to enhance your traffic monitoring workflow. Connections are visual demo states only.</p></div></div><div class="integration-grid">${[
      ["City emergency services", "Share incident summaries with response teams.", "shield", "Emergency"], ["Map data provider", "Traffic and road context for the incident map.", "pin", "Mapping"], ["Email notifications", "Send incident alerts and scheduled summaries.", "bell", "Notifications"], ["Video storage", "Organize and retain relevant footage clips.", "camera", "Storage"]
    ].map(([name, description, glyph, type], index) => { const connected = state.connectedIntegrations.includes(name); return `<article class="panel integration-card"><div class="integration-card-top"><span class="integration-icon integration-${index}">${icon(glyph, 20)}</span><span class="integration-type">${type}</span></div><h3>${name}</h3><p>${description}</p><div class="integration-card-footer"><span class="integration-state ${connected ? "connected" : ""}"><i></i>${connected ? "Connected (demo)" : "Not connected"}</span><button class="button ${connected ? "button-secondary" : "button-primary"}" data-action="toggle-integration" data-integration="${name}">${connected ? "Disconnect" : "Connect"}</button></div></article>`; }).join("")}</div>`;
    return `<div class="panel appearance-panel"><div class="settings-card-heading"><span class="settings-card-icon">${icon("sun", 17)}</span><div><h2>Appearance</h2><p>Personalize the AcciSense workspace to your preference.</p></div></div><div class="appearance-options"><button class="theme-option ${state.theme === "light" ? "selected" : ""}" data-action="set-theme" data-theme="light"><span class="theme-preview light-preview"><i></i><i></i><i></i></span><strong>Light</strong><small>Clear and bright</small>${state.theme === "light" ? `<span class="option-check">${icon("check", 13)}</span>` : ""}</button><button class="theme-option ${state.theme === "dark" ? "selected" : ""}" data-action="set-theme" data-theme="dark"><span class="theme-preview dark-preview"><i></i><i></i><i></i></span><strong>Dark</strong><small>Focused and low glare</small>${state.theme === "dark" ? `<span class="option-check">${icon("check", 13)}</span>` : ""}</button></div><div class="setting-line compact-setting"><span><strong>Compact tables</strong><small>Reduce row spacing in incident records.</small></span><button class="switch ${state.settings.compactMode ? "on" : ""}" role="switch" aria-checked="${state.settings.compactMode}" data-action="toggle-setting" data-setting="compactMode" aria-label="Compact tables"><span></span></button></div><div class="appearance-footnote">Your appearance preference is saved in this browser.</div></div>`;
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
  async function loadStaffList() {
    try { state.staffList = await window.ACCISENSE_DATA.loadStaff(); }
    catch (error) { state.staffList = []; showToast("Could not load staff", error.message); }
    if (state.page === "settings") renderPage();
  }

  function staffPanel() {
    if (!can("admin")) return `<div class="panel users-panel"><h2>Staff</h2><p class="muted">Only admins add staff or change roles. Ask an admin if you need a different role.</p></div>`;
    if (!state.staffList) { loadStaffList(); return `<div class="panel users-panel"><p class="muted">Loading staff…</p></div>`; }
    const roleSelect = (row) => `<select data-staff-role="${escapeHtml(row.user_id)}" aria-label="Role of ${escapeHtml(row.full_name)}">${["viewer", "operator", "admin"].map((r) => `<option value="${r}" ${row.role === r ? "selected" : ""}>${r.replace(/^./, (c) => c.toUpperCase())}</option>`).join("")}</select>`;
    const rows = state.staffList.map((row) => `<div class="staff-row ${row.active ? "" : "inactive"}">
        <span class="staff-ident"><strong>${escapeHtml(row.full_name)}${row.user_id === state.staff?.user_id ? " (you)" : ""}</strong><small>${escapeHtml(row.email)}</small></span>
        ${roleSelect(row)}
        <button class="switch ${row.active ? "on" : ""}" role="switch" aria-checked="${row.active}" data-action="staff-active" data-user="${escapeHtml(row.user_id)}" aria-label="${escapeHtml(row.full_name)} has access"><span></span></button>
        <button class="button button-table" data-action="staff-reset" data-user="${escapeHtml(row.user_id)}" title="Emails a one-time link to set a new password">${icon("refresh", 13)} Send password link</button></div>`).join("");
    const invite = state.staffInvite ? `<div class="invite-link"><span><strong>Link for ${escapeHtml(state.staffInvite.email)}</strong><small>${state.staffInvite.error ? `The email was not sent (${escapeHtml(state.staffInvite.error)}). ` : ""}Send it privately, for example in a direct message. It works once and expires in about an hour. They open it and choose their own password.</small></span><input readonly value="${escapeHtml(state.staffInvite.link)}" aria-label="One-time link" onfocus="this.select()"/><button class="button button-primary" data-action="copy-invite">${icon("download", 14)} Copy</button></div>` : "";
    return `<div class="settings-grid"><section class="panel settings-card runs-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("users", 17)}</span><div><h2>Staff accounts</h2><p>Viewer: sees incidents. Operator: also calls responders, marks incidents checked and edits responders. Admin: also manages staff, Twilio and camera locations.</p></div></div>
      <form id="staff-invite-form" class="staff-row add-row"><input name="full_name" placeholder="Full name" required aria-label="Full name" maxlength="80"/><input name="email" type="email" placeholder="Email" required aria-label="Email" maxlength="120"/><select name="role" aria-label="Role"><option value="viewer">Viewer</option><option value="operator" selected>Operator</option><option value="admin">Admin</option></select><button class="button button-primary" type="submit">${icon("plus", 14)} Create and email invite</button></form>
      ${invite}
      <div class="staff-list">${rows}</div>
      <p class="local-note">Deactivating someone removes their access at once. Accounts are never deleted here, so incident history keeps who did what.</p></section></div>`;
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
    const card = (title, text, body) => `<main class="gate"><section class="gate-card"><img class="gate-logo" src="src/assets/accisense-logo-cropped.png" alt=""/><h1>${title}</h1><p>${text}</p>${state.gateError ? `<p class="gate-error" role="alert">${escapeHtml(state.gateError)}</p>` : ""}${body}</section></main>`;
    if (state.gate === "set-password") return card("Choose your password", `Signed in as ${escapeHtml(window.ACCISENSE_DATA.currentUser()?.email || "")}. Use at least 10 characters.`,
      `<form id="gate-password-form" class="ops-form"><label class="form-field">New password<input name="password" type="password" autocomplete="new-password" minlength="10" required/></label><label class="form-field">Repeat it<input name="confirm" type="password" autocomplete="new-password" minlength="10" required/></label><button class="button button-primary" type="submit">Save and continue</button></form>`);
    if (state.gate === "no-access") return card("No staff access", `${escapeHtml(window.ACCISENSE_DATA.currentUser()?.email || "This account")} is not an active AcciSense staff account. Ask an admin to add you or turn your access back on.`,
      `<button class="button button-secondary" data-action="sign-out">Sign out</button>`);
    return card("AcciSense", "Traffic incident operations. Staff sign in with the account an admin created for them.",
      `<form id="gate-login-form" class="ops-form"><label class="form-field">Email<input name="email" type="email" autocomplete="username" required/></label><label class="form-field">Password<input name="password" type="password" autocomplete="current-password" required/></label><button class="button button-primary" type="submit">Sign in</button></form><p class="gate-note">Forgot your password? Ask an admin for a new password link.</p>`);
  }

  function renderGate() {
    clearInterval(refreshTimer);
    $("#app").innerHTML = gateMarkup();
    $("#overlay-root").innerHTML = `<div id="toast-region" class="toast-region"></div>`;
    $("#app input")?.focus();
  }

  async function enterApp() {
    state.auth = window.ACCISENSE_DATA.currentUser();
    state.staff = state.auth ? await window.ACCISENSE_DATA.loadMe() : null;
    if (!state.auth || !state.staff) { state.gate = state.auth ? "no-access" : "login"; renderGate(); return; }
    state.gate = null;
    state.gateError = "";
    state.staffList = null;
    renderApp();
    lastDataSignature = "";
    await loadLiveData();
    scheduleLiveRefresh();
  }

  async function signOutToGate() {
    await window.ACCISENSE_DATA.signOut();
    Object.assign(state, { auth: null, staff: null, staffList: null, staffInvite: null, alertSettings: null, notifications: [], incidents: [], gate: "login", gateError: "" });
    lastDataSignature = "";
    renderGate();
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
    await enterApp();
  }

  function settingsPage() {
    const tabs = ["General", "Emergency alerts", "Notifications", "Users", "Integrations", "Appearance"];
    return `${pageHeading("Settings")}<div class="settings-tabs" role="tablist" aria-label="Settings sections">${tabs.map((tab) => `<button role="tab" aria-selected="${state.settingsTab === tab}" class="${state.settingsTab === tab ? "selected" : ""}" data-action="settings-tab" data-tab="${tab}">${tab}</button>`).join("")}</div><div class="settings-content">${settingsContent()}</div>`;
  }

  function renderPage() {
    const content = $("#page-content");
    if (!content) return;
    content.classList.remove("page-in");
    content.innerHTML = state.page === "dashboard" ? dashboardPage() : state.page === "footage" ? footagePage() : state.page === "maps" ? mapsPage() : state.page === "logs" ? logsPage() : settingsPage();
    if (state.page === "logs") renderLogTable();
    if (state.page === "maps") initMap();
    else if (leafletMap) { leafletMap.remove(); leafletMap = null; nearestLine = null; }
    if (state.page === "footage") {
      const video = $("#camera-video");
      video?.addEventListener("loadedmetadata", () => syncFootageControls());
      video?.addEventListener("timeupdate", () => syncFootageControls());
      video?.addEventListener("play", () => { state.footagePlaying = true; syncFootageControls(); });
      video?.addEventListener("pause", () => { state.footagePlaying = false; syncFootageControls(); });
      syncFootageControls();
      streamCommand("connect", { videoElement: video, mode: state.footageLive ? "live" : "recordings", range: state.footageRange });
    }
    document.body.dataset.theme = state.theme;
    document.body.classList.toggle("compact-mode", state.settings.compactMode);
  }

  function renderApp() {
    $("#app").innerHTML = `<div class="app-shell">${sidebar()}<div class="main-area">${topbar()}<main class="page-content" id="page-content" tabindex="-1"></main></div></div>`;
    renderPage();
    renderOverlay();
  }

  function showToast(title, message = "") {
    const host = $("#toast-region");
    if (!host) return;
    host.innerHTML = `<div class="toast"><span class="toast-check">${icon("check", 16)}</span><span><strong>${escapeHtml(title)}</strong>${message ? `<small>${escapeHtml(message)}</small>` : ""}</span><button class="icon-button tiny" data-action="dismiss-toast" aria-label="Dismiss notification">${icon("close", 14)}</button></div>`;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => { if (host) host.innerHTML = ""; }, 3600);
  }

  function holdPageScroll() {
    if (!lenis) return;
    if (state.drawerIncidentId || (state.modal && !["notifications", "profile", "map-filters"].includes(state.modal))) lenis.stop(); else lenis.start();
  }

  function renderOverlay() {
    const root = $("#overlay-root");
    if (!root) return;
    root.innerHTML = `<div id="toast-region" class="toast-region"></div>${state.drawerIncidentId ? drawerMarkup(state.drawerIncidentId) : ""}${state.modal && state.modal !== "notifications" && state.modal !== "profile" && state.modal !== "map-filters" ? modalMarkup() : ""}`;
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
  // The clip if there is one, otherwise the snapshot: what the operator looks at first.
  function drawerMedia(incident) {
    if (incident.clipUrl) return `<div class="incident-clip"><video controls preload="metadata" playsinline src="${escapeHtml(incident.clipUrl)}"${incident.snapshotUrl ? ` poster="${escapeHtml(incident.snapshotUrl)}"` : ""}></video><small>Up to 10 s before and 15 s after the crash · <a href="${escapeHtml(incident.clipUrl)}" target="_blank" rel="noopener">Open video</a></small></div>`;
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
  const RESPONDER_TYPES = ["hospital", "clinic", "police", "fire", "rescue", "other"];

  async function loadNearest(cameraId) {
    if (!cameraId || !window.ACCISENSE_DATA?.enabled || !isLive() || state.nearestCache[cameraId]) return;
    try { state.nearestCache[cameraId] = await window.ACCISENSE_DATA.nearestResponders(cameraId, 3); }
    catch (error) { state.nearestCache[cameraId] = []; console.warn("[accisense]", error.message); }
    if (state.drawerIncidentId) renderOverlay();
  }

  function notificationLog(incidentId) {
    const items = state.notifications.filter((n) => n.incident_id === incidentId);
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
    const busy = state.alertBusy ? "disabled" : "";
    const noCallee = callable.length ? "" : "disabled";
    const autoSent = state.notifications.some((n) => n.incident_id === incident.id && n.purpose === "auto" && n.status !== "skipped");
    const actions = !signedIn
      ? `<p class="drawer-note">${icon("shield", 15)} Your account can view incidents. Calling responders and marking incidents checked need the operator role.</p>`
      : severe
        ? `<p class="drawer-note">${icon("alert", 15)} ${autoSent ? "Severe: the nearest responder was called and texted automatically." : "Severe incidents are called automatically when they arrive. No automatic alert went out for this one."}</p>${autoSent ? "" : `<div class="alert-actions"><button class="button button-primary" data-action="alert-auto" data-id="${incident.id}" ${busy}>${icon("alert", 15)} Send automatic alert now</button></div>`}`
        : `<div class="alert-actions"><button class="button button-primary" data-action="alert-bridge" data-id="${incident.id}" ${busy || noCallee}>${icon("users", 15)} Call hotline (connect me)</button><button class="button button-secondary" data-action="alert-voice" data-id="${incident.id}" ${busy || noCallee}>${icon("volume", 15)} Send automated voice call</button><button class="button button-quiet" data-action="alert-checked" data-id="${incident.id}" ${busy}>${icon("check", 15)} Mark checked</button></div>`;
    const testBanner = signedIn && state.alertSettings?.test_mode ? `<p class="test-banner">${icon("shield", 14)} Test mode: calls and texts go to the test numbers, not to responders.</p>` : "";
    return `<div class="drawer-section emergency-section"><h3>Emergency response</h3>${testBanner}${list}${actions}${notificationLog(incident.id)}</div>`;
  }

  async function runAlertAction(action, incidentId) {
    const responderId = Number($('input[name="alert-responder"]:checked')?.value) || undefined;
    const responder = (state.nearestCache[getIncident(incidentId)?.cameraId] || []).find((r) => r.id === responderId);
    const testMode = state.alertSettings?.test_mode;
    const who = testMode ? "the test number" : responder?.name || "the nearest responder";
    const question = action === "bridge" ? `Ring your operator phone and connect it to ${who}?`
      : action === "voice" ? `Place an automated voice call to ${who} about ${incidentId}?`
      : action === "auto" ? `Send the automatic SMS${isSevereIncident(getIncident(incidentId) || {}) ? " and call" : ""} for ${incidentId} now?` : null;
    if (question && !window.confirm(question)) return;
    state.alertBusy = true; renderOverlay();
    try {
      const result = await window.ACCISENSE_DATA.alerts({ action, incident_id: incidentId, responder_id: responderId });
      const failed = result && result.ok === false;
      showToast(failed ? "Not sent" : action === "checked" ? "Incident marked checked" : action === "auto" ? "Automatic alert sent" : "Call started",
        failed ? result.error : testMode && action !== "checked" ? "Test mode: sent to the test numbers." : "");
    } catch (error) {
      showToast("Could not complete the action", error.message);
    }
    state.alertBusy = false;
    lastDataSignature = "";
    await loadLiveData();
  }

  function emergencySettings() {
    if (!window.ACCISENSE_DATA?.enabled) return `<div class="panel settings-card"><h2>Emergency alerts</h2><p class="muted">Connect Supabase in src/data/supabase-config.js first.</p></div>`;
    if (!state.auth) return `<div class="settings-grid"><section class="panel settings-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("shield", 17)}</span><div><h2>Operator sign-in</h2><p>Twilio settings, responders and call buttons need an operator account.</p></div></div>
      <form id="signin-form" class="ops-form"><label class="form-field">Email<input name="email" type="email" autocomplete="username" required/></label><label class="form-field">Password<input name="password" type="password" autocomplete="current-password" required/></label><div class="ops-actions"><button class="button button-primary" type="submit">Sign in</button></div></form>
      <p class="local-note">Operator accounts are created in Supabase → Authentication → Users. Turn off public sign-ups there so only your team can sign in.</p></section></div>`;
    const s = state.alertSettings || {};
    const checked = (v) => (v ? "checked" : "");
    const twilio = `<section class="panel settings-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("bell", 17)}</span><div><h2>Twilio alerts</h2><p>Minor and Moderate: SMS with the clip link, then an operator decides. Severe and Critical: automated call to the nearest hotline plus SMS.</p></div></div>
      <form id="alert-settings-form" class="ops-form">
        <label class="check-field"><input type="checkbox" name="enabled" ${checked(s.enabled)}/> <span><strong>Send alerts</strong><small>Off: nothing is sent; attempts are logged as skipped.</small></span></label>
        <label class="check-field"><input type="checkbox" name="test_mode" ${checked(s.test_mode !== false)}/> <span><strong>Test mode</strong><small>Every SMS and call goes to the test numbers below instead of responders.</small></span></label>
        <label class="form-field">Test numbers<textarea name="test_numbers" rows="2" placeholder="+639171234567">${escapeHtml((s.test_numbers || []).join("\n"))}</textarea></label>
        <label class="form-field">Team SMS numbers (get every alert)<textarea name="team_sms_numbers" rows="2" placeholder="+639171234567">${escapeHtml((s.team_sms_numbers || []).join("\n"))}</textarea></label>
        <label class="form-field">Operator phone (rung first for "Call hotline")<input name="operator_phone" value="${escapeHtml(s.operator_phone || "")}" placeholder="+639171234567"/></label>
        <label class="form-field">Twilio Account SID<input name="twilio_account_sid" value="${escapeHtml(s.twilio_account_sid || "")}" placeholder="AC…" autocomplete="off"/></label>
        <label class="form-field">Twilio Auth Token<input name="twilio_auth_token" type="password" autocomplete="new-password" placeholder="${s.twilio_token_set ? "Saved · type a new one to replace it" : "Not set"}"/></label>
        <label class="form-field">Twilio phone number (sender)<input name="twilio_from_number" value="${escapeHtml(s.twilio_from_number || "")}" placeholder="+1…"/></label>
        <label class="form-field">Responder search radius (km by road)<input name="responder_radius_km" type="number" min="1" max="100" step="1" value="${escapeHtml(s.responder_radius_km ?? 15)}"/></label>
        <label class="form-field">Road routing server (OSRM)<input name="routing_url" value="${escapeHtml(s.routing_url || DEFAULT_ROUTER)}" placeholder="${DEFAULT_ROUTER}"/></label>
        <div class="ops-actions"><button class="button button-primary" type="submit">Save alert settings</button><span class="muted">Signed in as ${escapeHtml(state.auth.email || "")}</span><button class="button button-quiet" type="button" data-action="sign-out">Sign out</button></div>
      </form><p class="local-note">The Auth Token is stored server-side and never sent back to the browser. Philippine numbers cannot receive MMS, so the video goes as a link.</p></section>`;
    const cams = `<section class="panel settings-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("camera", 17)}</span><div><h2>Camera locations</h2><p>Used to find the nearest responder. In Google Maps, right-click a spot to copy its latitude and longitude.</p></div></div>
      <form id="camera-locations-form" class="ops-form">${state.cameras.map((c) => `<div class="camera-coords"><span><strong>${escapeHtml(c.id)}</strong><small>${escapeHtml(c.name)}</small></span><input name="lat-${escapeHtml(c.id)}" type="number" step="any" min="-90" max="90" value="${c.lat ?? ""}" placeholder="lat" aria-label="${escapeHtml(c.id)} latitude"/><input name="lng-${escapeHtml(c.id)}" type="number" step="any" min="-180" max="180" value="${c.lng ?? ""}" placeholder="lng" aria-label="${escapeHtml(c.id)} longitude"/></div>`).join("")}
      <div class="ops-actions"><button class="button button-primary" type="submit">Save camera locations</button><button class="button button-secondary" type="button" data-action="recompute-routes">${icon("refresh", 15)} Recompute road distances</button></div></form><p class="local-note">Nearest responders are ranked by road distance from the routing server (OSRM). It is recomputed after you save camera locations or responders.</p></section>`;
    const typeOptions = (value) => RESPONDER_TYPES.map((t) => `<option ${t === value ? "selected" : ""}>${t}</option>`).join("");
    const rows = [...state.responders].sort((a, b) => Number(b.active) - Number(a.active) || a.type.localeCompare(b.type) || a.name.localeCompare(b.name)).map((r) => `<form class="responder-row ${r.active ? "" : "inactive"}" data-responder-id="${r.id}">
        <span class="responder-name"><strong>${escapeHtml(r.name)}</strong><small>${escapeHtml(r.type)} · ${escapeHtml(r.source)}${r.address ? ` · ${escapeHtml(r.address)}` : ""}</small></span>
        <input name="hotline" value="${escapeHtml(r.hotline || "")}" placeholder="hotline" aria-label="${escapeHtml(r.name)} hotline"/><input name="sms_number" value="${escapeHtml(r.sms_number || "")}" placeholder="SMS mobile" aria-label="${escapeHtml(r.name)} SMS mobile"/>
        <label class="check-field compact"><input type="checkbox" name="active" ${checked(r.active)}/> use</label>
        <button class="button button-table" type="submit">Save</button><button class="icon-button" type="button" data-action="responder-delete" data-responder-id="${r.id}" aria-label="Delete ${escapeHtml(r.name)}">${icon("close", 15)}</button></form>`).join("");
    const responders = `<section class="panel settings-card runs-card"><div class="settings-card-heading"><span class="settings-card-icon">${icon("plus", 17)}</span><div><h2>Emergency responders</h2><p>${state.responders.filter((r) => r.active).length} in use of ${state.responders.length}. Only responders marked "use" with a phone number are called or texted. OpenStreetMap often lacks hotlines: check them and fill them in.</p></div><button class="button button-secondary" type="button" data-action="osm-import">${icon("download", 15)} Import from OpenStreetMap</button></div>
      <form id="responder-add-form" class="responder-row add-row"><input name="name" placeholder="Name" required aria-label="New responder name"/><select name="type" aria-label="New responder type">${typeOptions("hospital")}</select><input name="hotline" placeholder="hotline" aria-label="New responder hotline"/><input name="sms_number" placeholder="SMS mobile" aria-label="New responder SMS mobile"/><input name="lat" type="number" step="any" placeholder="lat" required aria-label="New responder latitude"/><input name="lng" type="number" step="any" placeholder="lng" required aria-label="New responder longitude"/><button class="button button-primary" type="submit">Add</button></form>
      <div class="responder-list">${rows}</div></section>`;
    return `<div class="settings-grid">${can("admin") ? twilio + cams : ""}${can("operator") ? responders : `<div class="panel settings-card"><h2>Emergency alerts</h2><p class="muted">Alert settings and responders are managed by operators and admins.</p></div>`}</div>`;
  }

  async function opsWrite(work, okTitle) {
    try { await work(); showToast(okTitle); }
    catch (error) { showToast("Could not save", error.message); }
    lastDataSignature = "";
    await loadLiveData();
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
    if (form.id === "alert-settings-form") {
      return opsWrite(async () => {
        const values = {
          enabled: f.enabled.checked, test_mode: f.test_mode.checked,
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
    if (form.id === "camera-locations-form") {
      return opsWrite(async () => {
        for (const camera of state.cameras) {
          const lat = f[`lat-${camera.id}`].value, lng = f[`lng-${camera.id}`].value;
          const next = { lat: lat === "" ? null : Number(lat), lng: lng === "" ? null : Number(lng) };
          if (next.lat !== camera.lat || next.lng !== camera.lng) await window.ACCISENSE_DATA.write("PATCH", "cameras", `?id=eq.${encodeURIComponent(camera.id)}`, next);
        }
        state.nearestCache = {};
        recomputeRoutes(undefined, true);
      }, "Camera locations saved");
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
          active: f.active.checked, updated_at: new Date().toISOString()
        });
        state.nearestCache = {};
        recomputeRoutes(undefined, true);
      }, "Responder saved");
    }
  }

  // Hospitals, police, fire and ambulance stations around every camera, from OpenStreetMap (Overpass API).
  // New places are added; places already in the list keep the operator's edits. Clinics come in switched off.
  async function importOsmResponders() {
    const cams = state.cameras.filter((c) => c.lat != null && c.lng != null);
    if (!cams.length) { showToast("No camera locations", "Set camera latitude and longitude first."); return; }
    const radius = Math.round(Number(state.alertSettings?.responder_radius_km || 15) * 1000);
    const around = cams.map((c) => `nwr["amenity"~"^(hospital|clinic|police|fire_station)$"](around:${radius},${c.lat},${c.lng});nwr["emergency"="ambulance_station"](around:${radius},${c.lat},${c.lng});`).join("");
    showToast("Importing from OpenStreetMap…", "This can take up to a minute.");
    try {
      const response = await fetch("https://overpass-api.de/api/interpreter", { method: "POST", body: new URLSearchParams({ data: `[out:json][timeout:90];(${around});out center tags;` }) });
      if (!response.ok) throw new Error(`OpenStreetMap is busy (HTTP ${response.status}). Try again in a minute.`);
      const TYPE = { hospital: "hospital", clinic: "clinic", police: "police", fire_station: "fire" };
      const rows = (await response.json()).elements.map((el) => {
        const t = el.tags || {}; const lat = el.lat ?? el.center?.lat; const lng = el.lon ?? el.center?.lon;
        if (!(t.name || t.official_name) || lat == null) return null;
        const type = t.emergency === "ambulance_station" ? "rescue" : TYPE[t.amenity] || "other";
        const phones = ["phone", "contact:phone", "contact:mobile", "emergency:phone"].map((k) => phoneE164(String(t[k] || "").split(/[;,/]| or /)[0])).filter(Boolean);
        return { osm_id: `${el.type}/${el.id}`, name: t.name || t.official_name, type, hotline: phones[0] || null, sms_number: phones.find((p) => /^\+639\d{9}$/.test(p)) || null,
                 lat, lng, address: [t["addr:street"], t["addr:city"]].filter(Boolean).join(", ") || null, source: "osm", active: type !== "clinic" };
      }).filter(Boolean);
      const added = await window.ACCISENSE_DATA.write("POST", "responders", "?on_conflict=osm_id", rows, "resolution=ignore-duplicates,return=representation");
      showToast("OpenStreetMap import done", `${added.length} new of ${rows.length} found.`);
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
          <div class="drawer-footage-card"><div class="drawer-footage-image">${camera ? streamSurface(camera, true) : icon("camera", 20)}</div><div><strong>Source camera</strong><small>${escapeHtml(incident.cameraId)} · Stream not configured</small></div><button class="button button-secondary" data-action="drawer-camera" data-camera="${incident.cameraId}">Open</button></div>
          <div class="drawer-note">${icon("spark", 15)} ${isLive() ? "Detected by sjroad_v2 and loaded from Supabase." : "AI detection and nearest-responder routing are fixture data."} No responder is contacted by this dashboard.</div>
          </details>
        </div>
        <div class="drawer-actions"><button class="button button-secondary" data-action="drawer-camera" data-camera="${incident.cameraId}">${icon("camera", 15)} View camera</button><button class="button button-primary" data-action="close-drawer">Done</button></div>
      </aside>`;
  }

  function modalMarkup() {
    if (state.modal === "new-camera") return `<div class="modal-backdrop" data-action="close-modal">
      <section class="modal-card camera-setup-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <div class="modal-header"><div><span class="modal-kicker">Local camera fixture</span><h2 id="modal-title">Set up a camera</h2></div><button class="icon-button" data-action="close-modal" aria-label="Close dialog">${icon("close", 18)}</button></div>
        <form id="camera-form" novalidate>
          <label class="form-field">Camera name<input name="name" type="text" maxlength="80" placeholder="e.g. Central Avenue · Northbound" required/><small class="field-error" data-error="name" role="alert"></small></label>
          <label class="form-field">Location / area<select name="location" required>${locationOptions()}</select>${icon("chevron", 13)}<small class="field-error" data-error="location" role="alert"></small></label>
          <label class="form-field">IP address or RTSP address<input name="endpointAddress" type="text" maxlength="240" placeholder="192.168.1.25 or rtsp://camera.local/stream" required autocomplete="off"/><small class="field-error" data-error="endpointAddress" role="alert"></small></label>
          <div class="camera-setup-note">This adds an offline fixture to this session. The address stays in local page state; no connection is attempted.</div>
          <div class="modal-actions"><button type="button" class="button button-secondary" data-action="close-modal">Cancel</button><button type="submit" class="button button-primary">Add camera ${icon("arrow", 14)}</button></div>
        </form>
      </section>
    </div>`;
    if (state.modal === "invite-user") return `<div class="modal-backdrop" data-action="close-modal"><section class="modal-card" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-header"><div><span class="modal-kicker">TEAM ACCESS</span><h2 id="modal-title">Invite a teammate</h2></div><button class="icon-button" data-action="close-modal" aria-label="Close dialog">${icon("close", 18)}</button></div><form id="invite-form" novalidate><label class="form-field">Full name<input name="name" type="text" placeholder="e.g. Sam Rivera" required minlength="2" autocomplete="name"/><small class="field-error" data-error="name"></small></label><label class="form-field">Work email<input name="email" type="email" placeholder="name@organization.com" required autocomplete="email"/><small class="field-error" data-error="email"></small></label><label class="form-field">Workspace role<select name="role"><option>Operator</option><option>Analyst</option><option>Administrator</option></select>${icon("chevron", 13)}</label><div class="modal-actions"><button type="button" class="button button-secondary" data-action="close-modal">Cancel</button><button type="submit" class="button button-primary">Add teammate ${icon("arrow", 14)}</button></div><p class="modal-demo-note">This creates a local demo entry. No invitation is sent.</p></form></section></div>`;
    if (state.modal === "keyboard-shortcuts") return `<div class="modal-backdrop" data-action="close-modal"><section class="modal-card shortcut-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-header"><div><span class="modal-kicker">QUICK ACTIONS</span><h2 id="modal-title">Keyboard shortcuts</h2></div><button class="icon-button" data-action="close-modal">${icon("close", 18)}</button></div><div class="shortcut-list"><div><span>Search the workspace</span><kbd>⌘ K</kbd></div><div><span>Go to dashboard</span><kbd>G</kbd> <kbd>D</kbd></div><div><span>Open incident logs</span><kbd>G</kbd> <kbd>I</kbd></div><div><span>Toggle dark mode</span><kbd>⌘ ⇧ L</kbd></div></div></section></div>`;
    if (state.modal === "about") return `<div class="modal-backdrop" data-action="close-modal"><section class="modal-card about-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-header"><div><span class="modal-kicker">Traffic intelligence</span><h2 id="modal-title">AcciSense</h2></div><button class="icon-button" data-action="close-modal">${icon("close", 18)}</button></div><div class="about-mark"><img class="brand-logo about-logo" src="src/assets/accisense-logo-cropped.png" alt=""/><span>AcciSense</span></div><p>AI-powered traffic monitoring, automatic responder routing, and incident records.</p><div class="about-version"><span>Current data</span><strong>${escapeHtml(datasetLabel())}</strong></div><button class="button button-primary full-button" data-action="close-modal">Continue</button></section></div>`;
    if (state.modal === "report-ready") { const records = filteredIncidents(); const high = records.filter((item) => item.severity === "High").length; const relayed = records.filter((item) => item.dispatchStatus === "Auto-relayed").length; return `<div class="modal-backdrop" data-action="close-modal"><section class="modal-card report-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><div class="modal-header"><div><span class="modal-kicker">${escapeHtml(datasetLabel())}</span><h2 id="modal-title">Incident report</h2></div><button class="icon-button" data-action="close-modal" aria-label="Close dialog">${icon("close", 18)}</button></div><p class="report-intro">Summary of the incident records in the current filtered view.</p><div class="report-stats"><div><strong>${records.length}</strong><span>Records included</span></div><div><strong>${high}</strong><span>High severity</span></div><div><strong>${relayed}</strong><span>Auto-relayed</span></div></div><div class="report-meta"><span>Range</span><strong>${escapeHtml(state.logDate || state.logRange)}</strong><span>Prepared</span><strong>${new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date())}</strong></div><div class="modal-actions"><button class="button button-secondary" data-action="close-modal">Done</button><button class="button button-primary" data-action="download-report">${icon("download", 15)} Download CSV</button></div></section></div>`; }
    return "";
  }

  function openIncident(id) {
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
  function toggleTheme(theme) {
    state.theme = theme || (state.theme === "dark" ? "light" : "dark");
    safeStore.set("theme", state.theme);
    renderApp();
    showToast(`${state.theme === "dark" ? "Dark" : "Light"} theme enabled`);
  }
  let lastDataSignature = "";
  async function loadLiveData() {
    if (!window.ACCISENSE_DATA?.enabled) return false;
    try {
      const [data, ops] = await Promise.all([window.ACCISENSE_DATA.load(), window.ACCISENSE_DATA.loadOps()]);
      data.ops = ops;
      state.dataMode = "live";
      state.dataError = "";
      state.dataLoadedAt = new Date();
      const signature = JSON.stringify(data);
      if (signature === lastDataSignature) return true;    // nothing new: keep the page (and any typing) as it is
      lastDataSignature = signature;
      state.incidents = data.incidents;
      if (data.cameras.length) state.cameras = data.cameras;
      state.runs = data.runs;
      state.events = data.events;
      state.responders = data.ops.responders;
      state.alertSettings = data.ops.settings;
      state.notifications = data.ops.notifications;
      state.auth = window.ACCISENSE_DATA.currentUser();
      if (!getCamera(state.selectedCamera)) state.selectedCamera = state.cameras[0]?.id || "";
    } catch (error) {
      if (/HTTP 40[13]|JWT|permission denied/i.test(error.message) && window.ACCISENSE_DATA.enabled) {
        state.staff = await window.ACCISENSE_DATA.loadMe().catch(() => null);
        if (!state.staff) { state.gate = window.ACCISENSE_DATA.currentUser() ? "no-access" : "login"; renderGate(); return true; }
      }
      console.error("[accisense] Supabase load failed:", error);
      state.dataMode = "error";
      state.dataError = error.message;
    }
    renderApp();
    return true;
  }

  const REFRESH_MS = { "30 seconds": 30000, "1 minute": 60000, "5 minutes": 300000 };
  let refreshTimer = null;
  function scheduleLiveRefresh() {
    clearInterval(refreshTimer);
    if (window.ACCISENSE_DATA?.enabled) refreshTimer = setInterval(loadLiveData, REFRESH_MS[state.settings.refreshInterval] || 60000);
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
    const value = query.trim().toLowerCase();
    if (!value) { host.hidden = true; host.innerHTML = ""; return; }
    const incidents = state.incidents.filter((item) => `${item.id} ${item.location} ${item.locationDescription || ""} ${item.cameraId} ${item.type}`.toLowerCase().includes(value)).slice(0, 4);
    const cameras = state.cameras.filter((item) => `${item.id} ${item.name} ${item.location} ${item.locationDescription || ""}`.toLowerCase().includes(value)).slice(0, 3);
    const body = [...incidents.map((item) => `<button data-action="search-result" data-kind="incident" data-id="${item.id}"><span class="search-result-icon result-alert">${icon("alert", 14)}</span><span><strong>${escapeHtml(item.id)}</strong><small>${escapeHtml(item.location)} · ${escapeHtml(item.time)}</small></span><span class="result-type">Incident</span></button>`), ...cameras.map((item) => `<button data-action="search-result" data-kind="camera" data-camera="${item.id}"><span class="search-result-icon result-camera">${icon("camera", 14)}</span><span><strong>${escapeHtml(item.id)} · ${escapeHtml(item.location)}</strong><small>${escapeHtml(item.locationDescription || item.name)}</small></span><span class="result-type">Camera</span></button>`)];
    host.innerHTML = body.length ? `<div class="search-result-label">Quick results</div>${body.join("")}` : `<div class="search-empty">No incidents or cameras found for “${escapeHtml(query)}”</div>`;
    host.hidden = false;
  }

  function downloadCsv() {
    const det = (item, key) => { const v = item.detection?.[key]; return Array.isArray(v) ? v.join(" ") : v ?? ""; };
    const detKeys = ["confidence", "alertConfidence", "detectorSeverity", "medical", "medicalWhy", "visibleDamage", "impactLevel", "vehiclesInvolved", "debris", "kind", "vru", "evidence", "impact", "vehicles", "box", "soundDb", "degraded", "source", "tEvent", "reasons"];
    const rows = [["Incident ID", "Date", "Time", "Location", "Severity", "Dispatch status", "Responder destination", "Camera", "Type", "Snapshot", ...detKeys], ...filteredIncidents().map((item) => [item.id, item.date, item.time, item.location, item.severity, item.dispatchStatus, item.responderDestination, item.cameraId, item.type, item.footageRef || "", ...detKeys.map((key) => det(item, key))])];
    const csv = rows.map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(",")).join("\r\n");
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
    const camera = getCamera(state.selectedCamera);
    const video = $("#camera-video");
    const playButton = $('[data-action="toggle-play"]');
    const liveMode = $("#live-mode-button");
    const recordedMode = $("#recorded-mode-button");
    const modeBadge = $(".stream-mode-badge");
    const quality = $('[data-action="toggle-hd"]');
    const seekInput = $("#footage-seek");
    const videoPosition = $("[data-video-position]");
    const videoDuration = $("[data-video-duration]");
    const streamEmpty = $(".video-frame .stream-empty");
    const videoHasSource = Boolean(video && (video.currentSrc || video.srcObject || video.hasAttribute("src")));
    if (video) video.muted = !state.footageVolume;
    if (streamEmpty) {
      streamEmpty.hidden = videoHasSource;
      const title = $("strong", streamEmpty);
      const detail = $("small", streamEmpty);
      if (title && !state.footageLive) title.textContent = "Recording source not configured";
      else if (title) title.textContent = camera?.status === "offline" ? "Camera offline" : camera?.status === "maintenance" ? "Maintenance in progress" : "Stream source not configured";
      if (detail) detail.textContent = state.footageLive ? "Video sources can be attached through the frontend stream adapter." : "Recording sources can be attached through the frontend stream adapter.";
    }
    if (videoPosition) videoPosition.textContent = formatVideoTime(video?.currentTime);
    if (videoDuration) videoDuration.textContent = formatVideoTime(video?.duration);
    if (seekInput && video) {
      const progress = Number.isFinite(video.duration) && video.duration > 0 ? (video.currentTime / video.duration) * 100 : 0;
      state.footageProgress = progress;
      seekInput.value = String(Math.round(progress));
      seekInput.disabled = !videoHasSource || !Number.isFinite(video.duration) || video.duration <= 0;
    }
    if (playButton) {
      playButton.innerHTML = icon(state.footagePlaying ? "pause" : "play", 17);
      playButton.setAttribute("aria-label", state.footagePlaying ? "Pause" : "Play");
    }
    if (liveMode) liveMode.classList.toggle("selected", state.footageLive);
    if (recordedMode) recordedMode.classList.toggle("selected", !state.footageLive);
    if (modeBadge) modeBadge.textContent = state.footageLive ? "LIVE MODE" : `RECORDINGS · ${state.footageRange.toUpperCase()}`;
    if (quality) quality.textContent = state.footageHD ? "HD" : "SD";
  }

  function exportFrame() {
    const video = $("#camera-video");
    const camera = getCamera(state.selectedCamera);
    if (!video || video.readyState < 2 || !video.videoWidth) {
      showToast("No frame available", `${camera?.id || "Camera"} has no connected video source.`);
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob((blob) => {
      if (!blob) { showToast("Frame export failed", "The attached stream did not provide an exportable frame."); return; }
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${camera.id}-frame.png`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 3000);
      showToast("Frame exported", `${camera.id} frame saved as PNG.`);
    }, "image/png");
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
      case "osm-import": importOsmResponders(); break;
      case "staff-active": { const row = state.staffList?.find((r) => r.user_id === target.dataset.user); if (row && (row.active ? window.confirm(`Remove ${row.full_name}'s access now?`) : true)) staffAction({ action: "update-staff", user_id: row.user_id, active: !row.active }, row.active ? "Access removed" : "Access restored"); break; }
      case "staff-reset": { const row = state.staffList?.find((r) => r.user_id === target.dataset.user); if (row) staffAction({ action: "reset-link", user_id: row.user_id, origin: location.origin }, "Password link created"); break; }
      case "copy-invite": navigator.clipboard?.writeText(state.staffInvite?.link || "").then(() => showToast("Link copied"), () => showToast("Copy it from the box")); break;
      case "recompute-routes": showToast("Computing road distances…", "About 1 second per camera."); recomputeRoutes().then(() => { lastDataSignature = ""; loadLiveData(); }); break;
      case "responder-delete": { const r = state.responders.find((x) => x.id === Number(target.dataset.responderId)); if (r && window.confirm(`Delete ${r.name} from the responder list?`)) opsWrite(() => window.ACCISENSE_DATA.write("DELETE", "responders", `?id=eq.${r.id}`), "Responder deleted"); break; }
      case "alert-bridge": runAlertAction("bridge", target.dataset.id); break;
      case "alert-voice": runAlertAction("voice", target.dataset.id); break;
      case "alert-checked": runAlertAction("checked", target.dataset.id); break;
      case "alert-auto": runAlertAction("auto", target.dataset.id); break;
      case "pick-responder": state.alertResponderId = Number(target.value); return;
      case "toggle-theme": toggleTheme(); break;
      case "set-theme": toggleTheme(target.dataset.theme); break;
      case "toggle-notifications": state.modal = state.modal === "notifications" ? null : "notifications"; renderApp(); break;
      case "toggle-profile": state.modal = state.modal === "profile" ? null : "profile"; renderApp(); break;
      case "mark-all-read": state.notifications.forEach((item) => item.unread = false); state.modal = "notifications"; renderApp(); showToast("You're all caught up", "All notifications have been marked as read."); break;
      case "open-notification": { const notice = state.notifications.find((item) => item.id === target.dataset.id); if (notice) notice.unread = false; state.modal = null; const match = notice && notice.text.match(/INC-\d{8}-\d{3}/); if (match) { setPage("logs"); openIncident(match[0]); } else { renderApp(); showToast(notice?.title || "Notification", notice?.text || ""); } break; }
      case "open-logs": setPage("logs"); break;
      case "open-account": state.settingsTab = "Users"; setPage("settings"); break;
      case "keyboard-shortcuts": openModal("keyboard-shortcuts"); break;
      case "about": openModal("about"); break;
      case "help": showToast("Help & support", "Open an incident record for details, or select a camera to view its feed."); break;
      case "workspace-menu": showToast("AcciSense workspace", "You are viewing the city monitoring workspace."); break;
      case "refresh-dashboard": refreshDashboard(); break;
      case "open-camera": state.selectedCamera = target.dataset.camera; state.footageLive = true; setPage("footage"); break;
      case "select-camera": state.selectedCamera = target.dataset.camera; state.footagePlaying = false; renderPage(); break;
      case "camera-filter-status": state.cameraStatus = target.dataset.status; renderPage(); break;
      case "footage-mode": { state.footageLive = target.dataset.mode === "live"; state.footagePlaying = false; streamCommand("mode", { mode: state.footageLive ? "live" : "recordings", range: state.footageRange }); syncFootageControls(); showToast(state.footageLive ? "Live mode selected" : "Recording mode selected", "Connect a stream adapter to load video for this camera."); break; }
      case "retry-camera": { const camera = getCamera(state.selectedCamera); if (camera) { streamCommand("retry"); showToast("Reconnect requested", `${camera.id} is still marked ${camera.status} in the local fixtures.`); } break; }
      case "toggle-play": { const video = $("#camera-video"); streamCommand(state.footagePlaying ? "pause" : "play"); if (!video || !(video.currentSrc || video.srcObject || video.hasAttribute("src"))) { showToast("No video source", "Attach a stream source to enable playback controls."); break; } if (video.paused) video.play().catch(() => showToast("Playback unavailable", "The attached video source could not be played.")); else video.pause(); break; }
      case "toggle-volume": { state.footageVolume = !state.footageVolume; streamCommand(state.footageVolume ? "unmute" : "mute"); syncFootageControls(); showToast(state.footageVolume ? "Audio enabled" : "Audio muted"); break; }
      case "toggle-hd": state.footageHD = !state.footageHD; streamCommand("quality", { quality: state.footageHD ? "HD" : "SD" }); syncFootageControls(); showToast("Quality preference updated", `Requested ${state.footageHD ? "HD" : "SD"} where supported by the stream source.`); break;
      case "fullscreen": { const frame = $(".video-frame"); if (frame && document.fullscreenElement) document.exitFullscreen?.(); else if (frame?.requestFullscreen) frame.requestFullscreen().catch(() => { frame.classList.toggle("is-expanded"); }); else frame?.classList.toggle("is-expanded"); break; }
      case "open-camera-map": state.mapCameraId = state.selectedCamera; state.mapView = null; setPage("maps"); break;
      case "refresh-cameras": renderPage(); showToast("Camera fixtures reloaded", "Displayed camera states come from the local fixture set."); break;
      case "export-footage": exportFrame(); break;
      case "add-camera": state.modal = "new-camera"; renderApp(); break;
      case "camera-details": { const camera = getCamera(state.selectedCamera); showToast(`${camera.id} · ${camera.location}`, `${camera.locationDescription || camera.name} · Fixture status: ${camera.status}`); break; }
      case "map-camera": state.selectedCamera = target.dataset.camera; setPage("footage"); break;
      case "map-center": state.mapView = null; state.mapCameraId = null; renderPage(); break;
      case "map-responders": state.mapShowResponders = !state.mapShowResponders; renderPage(); break;
      case "map-type": state.mapType = target.dataset.mapType; renderPage(); break;
      case "map-filter": state.modal = state.modal === "map-filters" ? null : "map-filters"; renderApp(); break;
      case "open-incident": openIncident(target.dataset.id); break;
      case "close-drawer": state.drawerIncidentId = null; renderOverlay(); break;
      case "drawer-camera": state.selectedCamera = target.dataset.camera; state.drawerIncidentId = null; setPage("footage"); break;
      case "page-logs": state.logPage = Number(target.dataset.pageNumber) || 1; renderLogTable(); break;
      case "log-view": state.logView = target.dataset.view; state.logPage = 1; setPage("logs"); break;
      case "log-chip": if (target.dataset.chip === "High") state.logChipHigh = !state.logChipHigh; else state.logChipToday = !state.logChipToday; state.logPage = 1; renderPage(); break;
      case "log-filters": state.logFiltersOpen = !state.logFiltersOpen; renderPage(); break;
      case "toggle-log-group": { const key = target.dataset.group; if (state.logExpanded.has(key)) state.logExpanded.delete(key); else state.logExpanded.add(key); renderLogTable(); break; }
      case "clear-log-filters": state.logChipHigh = false; state.logChipToday = false; state.logSearch = ""; state.logSeverity = "All severities"; state.logStatus = "All statuses"; state.logRange = "Last 30 days"; state.logDate = ""; state.logPage = 1; renderPage(); break;
      case "export-csv": downloadCsv(); break;
      case "create-report": openModal("report-ready"); break;
      case "download-report": downloadCsv(); break;
      case "settings-tab": state.settingsTab = target.dataset.tab; renderPage(); break;
      case "toggle-setting": switchSetting(target.dataset.setting, !state.settings[target.dataset.setting]); break;
      case "reset-settings": setTimeout(scheduleLiveRefresh); state.settings = { refreshInterval: "1 minute", defaultMap: "Traffic", realTimeAlerts: true, autoReports: true, videoClips: true, quietHours: false, emailAlerts: true, soundAlerts: false, twoFactor: true, compactMode: false, quietHoursStart: "22:00", quietHoursEnd: "07:00" }; safeStore.set("settings", state.settings); renderPage(); showToast("Preferences reset", "Default preferences restored."); break;
      case "invite-user": state.modal = "invite-user"; renderApp(); break;
      case "close-modal": state.modal = null; renderApp(); break;
      case "toggle-integration": { const name = target.dataset.integration; state.connectedIntegrations = state.connectedIntegrations.includes(name) ? state.connectedIntegrations.filter((value) => value !== name) : [...state.connectedIntegrations, name]; safeStore.set("integrations", state.connectedIntegrations); renderPage(); showToast(state.connectedIntegrations.includes(name) ? "Demo connection enabled" : "Demo connection removed", `${name} connection state updated locally.`); break; }
      case "user-menu": { const user = state.users.find((item) => item.email === target.dataset.user); if (user?.role === "Administrator") showToast("Administrator account", "The workspace owner cannot be removed."); else if (user) { const confirmed = window.confirm(`Remove ${user.name} from this local demo workspace?`); if (confirmed) { state.users = state.users.filter((item) => item.email !== user.email); safeStore.set("users", state.users); renderPage(); showToast("Teammate removed", "The local demo list has been updated."); } } break; }
      case "preview-notification": { state.notifications.unshift({ id: `N-${Date.now()}`, title: "Test notification", text: "Your notification preferences are working.", time: "Just now", unread: true, icon: "check" }); renderApp(); state.modal = "notifications"; renderApp(); break; }
      case "save-quiet-hours": safeStore.set("settings", state.settings); showToast("Quiet hours saved", `${state.settings.quietHoursStart || "22:00"} to ${state.settings.quietHoursEnd || "07:00"} · Demo preference.`); break;
      case "activity-details": showToast(isLive() ? "Detector notes" : "Fixture activity", isLive() ? `${state.events.length} detector notes loaded. Open an incident to see the notes around it.` : `${MOCKS.activity.length} sample activity records are displayed.`); break;
      case "search-result": { const kind = target.dataset.kind; const id = target.dataset.id; const camera = target.dataset.camera; if (kind === "incident") { state.logSearch = id; setPage("logs"); openIncident(id); } else { state.selectedCamera = camera; setPage("footage"); } break; }
      case "dismiss-toast": { const host = $("#toast-region"); if (host) host.innerHTML = ""; break; }
      case "mobile-menu": $("#sidebar")?.classList.toggle("mobile-open"); break;
      default: break;
    }
  }

  function handleInput(event) {
    const target = event.target;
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
    if (target.id === "log-severity") { state.logSeverity = target.value; state.logPage = 1; renderLogTable(); }
    else if (target.id === "log-status") { state.logStatus = target.value; state.logPage = 1; renderLogTable(); }
    else if (target.id === "log-range") { state.logRange = target.value; state.logDate = ""; state.logPage = 1; renderPage(); }
    // BACKEND INTEGRATION: Use this ISO date value to request one day's records; keep returned rows in the shared incident shape.
    else if (target.id === "log-date") { state.logDate = target.value; state.logRange = target.value ? "All dates" : "Last 30 days"; state.logPage = 1; renderPage(); }
    else if (target.id === "footage-range") { state.footageRange = target.value; streamCommand("range", { range: target.value }); showToast("Recording range updated", `${target.value} selected for the attached recording source.`); }
    else if (target.id === "footage-seek") {
      const video = $("#camera-video");
      if (video && Number.isFinite(video.duration) && video.duration > 0) {
        video.currentTime = video.duration * (Number(target.value) / 100);
        streamCommand("seek", { progress: Number(target.value) });
      }
    }
    else if (target.matches("[data-setting-select]")) { switchSetting(target.dataset.settingSelect, target.value); }
    else if (target.id === "chart-range") { state.chartRange = target.value; renderPage(); showToast("Chart range updated", `Showing ${target.value.toLowerCase()} of demo activity.`); }
    else if (target.matches("[data-quiet-hours]")) { state.settings[target.dataset.quietHours] = target.value; }
    else if (target.matches("[data-staff-role]")) {
      const row = state.staffList?.find((r) => r.user_id === target.dataset.staffRole);
      if (row) staffAction({ action: "update-staff", user_id: row.user_id, role: target.value }, "Role changed");
    }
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
    if (event.target.matches("#signin-form, #alert-settings-form, #camera-locations-form, #responder-add-form, form[data-responder-id]")) {
      event.preventDefault();
      handleOpsSubmit(event.target);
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
    const searchWrap = $(".global-search-wrap");
    if (searchWrap && !searchWrap.contains(event.target)) { const result = $("#search-results"); if (result) result.hidden = true; }
    if (!event.target.closest(".topbar-popover-wrap") && (state.modal === "profile" || state.modal === "notifications")) { state.modal = null; renderApp(); }
    if (state.modal === "map-filters" && !event.target.closest(".map-filter-popover") && !event.target.closest('[data-action="map-filter"]')) { state.modal = null; renderPage(); }
    const sidebarElement = $("#sidebar");
    if (sidebarElement?.classList.contains("mobile-open") && !sidebarElement.contains(event.target) && !event.target.closest(".mobile-menu")) sidebarElement.classList.remove("mobile-open");
  }

  document.addEventListener("click", handleClick);
  document.addEventListener("input", handleInput);
  document.addEventListener("change", handleChange);
  document.addEventListener("submit", handleSubmit);
  document.addEventListener("click", handleOutsideClick, true);
  let gShortcutAt = 0;
  document.addEventListener("keydown", (event) => {
    const typing = event.target.matches?.("input, textarea, select, [contenteditable='true']");
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); $("#global-search")?.focus(); }
    else if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "l") { event.preventDefault(); toggleTheme(); }
    else if (!typing && !event.metaKey && !event.ctrlKey && event.key.toLowerCase() === "g") { gShortcutAt = Date.now(); }
    else if (!typing && Date.now() - gShortcutAt < 900 && event.key.toLowerCase() === "d") { gShortcutAt = 0; setPage("dashboard"); }
    else if (!typing && Date.now() - gShortcutAt < 900 && event.key.toLowerCase() === "i") { gShortcutAt = 0; setPage("logs"); }
    if (event.key === "Escape") {
      if (state.drawerIncidentId) { state.drawerIncidentId = null; renderOverlay(); }
      if (state.modal) { state.modal = null; renderApp(); }
      const results = $("#search-results"); if (results) results.hidden = true;
    }
  });

  startSmoothScroll();
  boot();
})();
