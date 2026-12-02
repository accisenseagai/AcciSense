// alerts: SMS (Twilio, or an Android phone gateway) and Twilio voice calls for sjroad_v2 incidents.
//
// Callers and actions (POST JSON):
//   database trigger on new incidents   {action: "auto", incident_id}            header x-alerts-secret
//   signed-in operator (dashboard)      {action: "auto" | "voice" | "bridge" | "checked", incident_id, responder_id?}
//                                       {action: "save-token", token}             Authorization: Bearer <user JWT>
//   either caller                       {action: "routes", camera_ids?}          road distances (OSRM) camera -> responders
//   admin                               {action: "invite-staff", email, full_name, role, origin} -> one-time invite link
//                                       {action: "reset-link", user_id, origin}  -> one-time set-password link
//                                       {action: "update-staff", user_id, role?, active?}
//                                       {action: "save-secrets", brevo_api_key?, mail_from?, gmail_user?, gmail_app_password?,
//                                        smsgate_user?, smsgate_password?}   ("" clears one; values are never sent back)
//                                       {action: "test-sms", to, call?}        one text (or, call: true, one ring) through the phone gateway
//   trigger secret only                 {action: "bootstrap-admin", email, full_name, origin}  first admin, only while none exists
//
// Staff roles: viewer (read), operator (+ calls, checks, responders), admin (+ staff, Twilio and alert settings).
// Invite and reset links point at the dashboard itself (#auth=<token hash>&type=...), which verifies them with
// Supabase Auth and asks for a new password: nothing depends on the project's redirect URL settings.
//
// auto:    SMS with the clip link to the team + the nearest responder's mobile (every severity);
//          Severe/Critical also get an automated voice call to the nearest responder's hotline.
// voice:   automated voice call to a responder (Minor/Moderate, operator decides).
// bridge:  rings the operator's phone, then connects it to the responder's hotline.
// Test mode (default on): every SMS / call goes to the test numbers instead; the real recipient is only logged.
// Test incidents (is_test) and DEMO- cameras are always in test mode. One exception: on a DEMO- camera the nearest
// hackathon demo phone (responders.source = 'demo', Settings > Hackathon) is texted and called on its own number,
// whatever the severity (dispatch.ts demoDirect; nearest_responders keeps demo phones away from real cameras).
// Every auto / voice / bridge is claimed first by public.claim_dispatch() (one automatic alert per incident, an
// operator click processed once by its request_key, rate limits, responder checks) and logged in dispatch_requests.
// Deployed with verify_jwt = false: this code authorizes every request itself.
// Deploy the dispatch_hardening migration BEFORE this version: operator calls are refused while claim_dispatch is missing.
import { createClient } from "npm:@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@6";
import { autoDelivered, type Claim, demoDirect, forcedTestMode, refusal, requestKey, safeEqual } from "./dispatch.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = (() => {
  try { return JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}").default ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!; }
  catch { return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!; }
})();
const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false }, db: { schema: "public" } });

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const SEVERE = new Set(["SEVERE", "CRITICAL"]);
const isSevere = (i: Record<string, any>) =>
  SEVERE.has(String(i.final_severity ?? "").toUpperCase()) ||
  (!i.final_severity && (SEVERE.has(String(i.detector_severity ?? "").toUpperCase()) || i.severity === "High"));
const xml = (s: string) => s.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" }[c]!));
const e164 = (n?: string | null) => (n && /^\+\d{8,15}$/.test(n.trim()) ? n.trim() : null);

async function twilio(settings: Record<string, any>, token: string, path: "Messages" | "Calls", params: Record<string, string>) {
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${settings.twilio_account_sid}/${path}.json`, {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(`${settings.twilio_account_sid}:${token}`), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ From: settings.twilio_from_number, ...params }),
  });
  const body = await res.json().catch(() => ({}));
  return res.ok ? { ok: true, sid: body.sid as string, status: body.status as string } : { ok: false, error: `${body.code ?? res.status}: ${body.message ?? res.statusText}` };
}

// Messaging credentials: saved from the dashboard (Settings > Integrations > Messaging keys, stored in
// private.alert_secrets / alert_settings), else this function's own Supabase secrets of the same name. Loaded at the
// start of every request (loadCreds), so a key saved in the dashboard works on the next alert.
const ENV = {
  brevo: (Deno.env.get("BREVO_API_KEY") ?? "").trim(), mailFrom: (Deno.env.get("MAIL_FROM") ?? "").trim(),
  gmailUser: (Deno.env.get("GMAIL_USER") ?? "").trim(), gmailPass: (Deno.env.get("GMAIL_APP_PASSWORD") ?? "").replace(/\s+/g, ""),
  smsUser: (Deno.env.get("SMSGATE_USER") ?? "").trim(), smsPass: (Deno.env.get("SMSGATE_PASSWORD") ?? "").trim(),
};
let creds = { ...ENV };
type Secrets = { twilio_auth_token: string | null; trigger_secret: string; brevo_api_key: string | null; gmail_app_password: string | null;
                 smsgate_user: string | null; smsgate_password: string | null };
async function loadCreds(secrets: Secrets | undefined) {
  const { data } = await db.from("alert_settings").select("mail_from, gmail_user").eq("id", 1).maybeSingle();
  creds = {
    brevo: secrets?.brevo_api_key || ENV.brevo, mailFrom: data?.mail_from || ENV.mailFrom,
    gmailUser: data?.gmail_user || ENV.gmailUser, gmailPass: (secrets?.gmail_app_password || ENV.gmailPass).replace(/\s+/g, ""),
    smsUser: secrets?.smsgate_user || ENV.smsUser, smsPass: secrets?.smsgate_password || ENV.smsPass,
  };
}

// SMS through an Android phone running "SMS Gateway for Android" (cloud server api.sms-gate.app) when its username and
// password are set. Texts then go out from that phone's SIM. Voice calls stay on Twilio; without Twilio, the AcciSense
// Gateway build of that app (sjroad_v2/sms-gateway-app) turns a text starting with "[call]" into a call that reads the
// words after it aloud on the phone's loudspeaker.
const smsGateway = () => Boolean(creds.smsUser && creds.smsPass);
async function smsGate(to: string, text: string) {
  const res = await fetch("https://api.sms-gate.app/3rdparty/v1/messages", {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(`${creds.smsUser}:${creds.smsPass}`), "Content-Type": "application/json" },
    body: JSON.stringify({ textMessage: { text }, phoneNumbers: [to] }),
  });
  const body = await res.json().catch(() => ({}));
  return res.ok ? { ok: true, sid: String(body.id ?? ""), status: String(body.state ?? "queued").toLowerCase() }
    : { ok: false, error: `SMS gateway: HTTP ${res.status} ${body.message ?? body.error ?? ""}`.trim() };
}

// ownNumber: the operator's own phone (first leg of a bridge) is rung even in test mode; only responders are redirected.
// direct: a hackathon demo phone on a DEMO- incident (dispatch.ts demoDirect), also rung on its own number.
type Send = { channel: "sms" | "voice" | "bridge"; to: string; name: string; responderId?: number | null; params: Record<string, string>; ownNumber?: boolean;
              direct?: boolean };

// Sends (or skips) one message/call, applying test mode, and logs it in notifications.
async function deliver(ctx: Ctx, s: Send) {
  const { settings, token, incident, purpose, userId } = ctx;
  const intended = e164(s.to);
  const base = { incident_id: incident.id, channel: s.channel, purpose, intended_to: s.to, recipient_name: s.name,
                 responder_id: s.responderId ?? null, test_mode: settings.test_mode, created_by: userId, dispatch_id: ctx.dispatchId };
  const targets = settings.test_mode && !s.ownNumber && !s.direct ? (settings.test_numbers ?? []).map(e164).filter(Boolean) as string[] : intended ? [intended] : [];
  const twilioReady = Boolean(token && settings.twilio_account_sid && settings.twilio_from_number);
  // the phone gateway: every text, and a voice call as a ring when Twilio is not set up (a bridge needs Twilio)
  const viaGateway = smsGateway() && (s.channel === "sms" || (s.channel === "voice" && !twilioReady));
  const problem = !settings.enabled ? "alerts are switched off in the dashboard"
    : !viaGateway && !twilioReady ? "Twilio is not configured"
    : !intended ? `no valid phone number for ${s.name}`
    : !targets.length ? "test mode is on but no test numbers are set" : null;
  if (problem) {
    await db.from("notifications").insert({ ...base, to_number: null, status: "skipped", error: problem });
    return { ok: false, error: problem };
  }
  let last: { ok: boolean; error?: string } = { ok: false };
  for (const to of targets) {
    const params = { ...s.params };
    if (s.channel === "sms" && settings.test_mode) params.Body = `[TEST - for ${s.name}] ` + params.Body;
    const r = viaGateway ? await smsGate(to, s.channel === "voice" ? `[call] ${spokenAlert(incident, ctx.camera)}` : params.Body) : await twilio(settings, token!, s.channel === "sms" ? "Messages" : "Calls", { To: to, ...params });
    await db.from("notifications").insert({ ...base, to_number: to, status: r.ok ? (r.status ?? "sent") : "failed",
                                            twilio_sid: r.ok ? r.sid : null, error: r.ok ? null : r.error });
    last = r;
  }
  return last;
}

type Ctx = { settings: Record<string, any>; token: string | null; incident: Record<string, any>; camera: Record<string, any> | null; purpose: string; userId: string | null;
             dispatchId: number | null };

function describe(i: Record<string, any>, camera: Record<string, any> | null) {
  const sev = (i.final_severity ?? i.detector_severity ?? i.severity ?? "").toString().toLowerCase();
  const place = [camera?.name, i.location, "Batangas City"].filter(Boolean).join(", ");
  return { sev, place, type: (i.kind ?? i.type ?? "accident").toString(), medical: (i.final_medical ?? i.medical ?? "").toString().toLowerCase() };
}

const CLIP_LINK_DAYS = 7;   // responders open the clip from the SMS without an account: a signed link, valid a week
async function clipLink(ref: string | null) {
  if (!ref) return null;
  if (/^https:\/\//.test(String(ref))) return String(ref);   // already a public link (Pitch day's bundled clip), not a bucket path
  const path = String(ref).replace(/^clips\//, "");
  const { data } = await db.storage.from("clips").createSignedUrl(path, CLIP_LINK_DAYS * 86400);
  return data?.signedUrl ?? null;
}

function smsBody(i: Record<string, any>, camera: Record<string, any> | null, clip: string | null) {
  const d = describe(i, camera);
  const map = camera?.lat != null ? `https://maps.google.com/?q=${camera.lat},${camera.lng}` : null;
  return [`AcciSense ALERT ${i.id}: ${d.sev.toUpperCase()} ${d.type} at ${d.place}, ${i.time ?? ""} ${i.date ?? ""}.`.replace(/\s+/g, " ").trim(),
          d.medical && `Medical priority: ${d.medical}.`, clip && `Video: ${clip}`, map && `Map: ${map}`].filter(Boolean).join("\n");
}

// The words of a voice alert: Twilio speaks them, and the AcciSense Gateway phone reads them on its loudspeaker.
function spokenAlert(i: Record<string, any>, camera: Record<string, any> | null) {
  const d = describe(i, camera);
  return `This is an automated accident alert from AcciSense. A ${d.sev} ${d.type} was detected at ${d.place}` +
    `${i.time ? ` at ${i.time}` : ""}.${d.medical ? ` Medical priority: ${d.medical}.` : ""} The video and map location were sent by text message.`;
}

function voiceTwiml(i: Record<string, any>, camera: Record<string, any> | null) {
  const say = spokenAlert(i, camera);
  return `<Response><Say voice="Polly.Joanna">${xml(say)}</Say><Pause length="1"/><Say voice="Polly.Joanna">Repeating. ${xml(say)}</Say></Response>`;
}

async function nearest(cameraId: string | null) {
  if (!cameraId) return [];
  const { data } = await db.rpc("nearest_responders", { p_camera_id: cameraId, p_limit: 5 });
  return (data ?? []) as Record<string, any>[];
}

async function autoAlert(ctx: Ctx) {
  const { incident, camera, settings } = ctx;
  const responders = (await nearest(incident.camera_id)).filter((r) => r.distance_km <= Number(settings.responder_radius_km ?? 15));
  const callee = responders.find((r) => r.hotline);
  const texter = responders.find((r) => r.sms_number);
  // hackathon demo: the nearest demo phone is texted and called on its own number, whatever the severity
  const demo = (r: Record<string, any> | undefined) => Boolean(r && demoDirect(incident.camera_id, r));
  const severe = isSevere(incident) || demo(callee);
  const body = smsBody(incident, camera, await clipLink(incident.clip_ref));
  const results: Record<string, unknown>[] = [];
  for (const n of settings.team_sms_numbers ?? []) results.push(await deliver(ctx, { channel: "sms", to: n, name: "operations team", params: { Body: body } }));
  if (texter) results.push(await deliver(ctx, { channel: "sms", to: texter.sms_number, name: texter.name, responderId: texter.id, params: { Body: body }, direct: demo(texter) }));
  let called: { ok: boolean } | null = null;
  if (severe) {
    called = callee
      ? await deliver(ctx, { channel: "voice", to: callee.hotline, name: callee.name, responderId: callee.id, params: { Twiml: voiceTwiml(incident, camera) }, direct: demo(callee) })
      : await deliver(ctx, { channel: "voice", to: "", name: "nearest responder (none with a hotline in range)", params: {} });
  }
  const status = severe ? (called?.ok ? "Auto-called" : "Call failed") : "Awaiting review";
  await db.from("incidents").update({ dispatch_status: status, responder_id: (callee ?? texter)?.id ?? null,
    responder_destination: (callee ?? texter)?.name ?? "No responder found in range" }).eq("id", incident.id);
  return { severe, status, responder: (callee ?? texter)?.name ?? null, results, called };
}

// ---- dispatch claims (public.claim_dispatch, service role only) ----
const DISPATCH_ACTIONS = new Set(["auto", "voice", "bridge"]);

// Claims an auto / voice / bridge before anything is sent. Returns a Response when the request must stop here.
async function claimDispatch(ctx: Ctx, action: "auto" | "voice" | "bridge", fromTrigger: boolean, key: unknown, responderId: number | null): Promise<Response | null> {
  const { data, error } = await db.rpc("claim_dispatch", {
    p_incident_id: ctx.incident.id, p_action: action, p_source: fromTrigger ? "trigger" : "operator",
    p_requested_by: ctx.userId, p_request_key: fromTrigger ? null : requestKey(key), p_responder_id: responderId,
  });
  const claim = data as Claim | null;
  if (error || !claim) {
    // The trigger's automatic alert must not be lost to a database hiccup: fall back to the earlier check
    // (no automatic message logged yet for this incident) and send. Operator requests stop: they can retry or phone.
    if (fromTrigger && action === "auto") {
      console.error("claim_dispatch failed, trigger falls back:", error?.message ?? "no answer");
      const { count } = await db.from("notifications").select("id", { count: "exact", head: true })
        .eq("incident_id", ctx.incident.id).eq("purpose", "auto").neq("status", "skipped");
      return count ? json({ ok: true, skipped: "already alerted" }) : null;
    }
    return json({ ok: false, error: `could not check this request, nothing was sent: ${error?.message ?? "no answer"}` }, 503);
  }
  if (!claim.ok) {
    const r = refusal(claim, fromTrigger);
    return json(r.body, r.status);
  }
  ctx.dispatchId = claim.dispatch_id ?? null;
  if (claim.test_mode) ctx.settings.test_mode = true;   // the claim only ever makes a send safer, never real
  return null;
}

async function finishDispatch(ctx: Ctx, ok: boolean, reason: string | null = null) {
  if (!ctx.dispatchId) return;
  await db.from("dispatch_requests").update({ status: ok ? "sent" : "failed", reason, finished_at: new Date().toISOString() }).eq("id", ctx.dispatchId);
}

// Road distance and drive time from each camera to its nearest responders, from an OSRM server's table service
// (contraction hierarchies: one request answers camera -> 25 responders in milliseconds). Stored in responder_routes,
// so alerts and the dashboard read them from the database and never wait on the routing server.
const ROUTE_CANDIDATES = 25;
const straightKm = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
  const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
};

async function computeRoutes(settings: Record<string, any>, cameraIds?: string[]) {
  const base = String(settings.routing_url || "https://router.project-osrm.org").replace(/\/$/, "");
  let camQuery = db.from("cameras").select("id, lat, lng").not("lat", "is", null).not("lng", "is", null);
  if (cameraIds?.length) camQuery = camQuery.in("id", cameraIds);
  const [{ data: cameras }, { data: responders }] = await Promise.all([
    camQuery,
    db.from("responders").select("id, lat, lng, hotline, sms_number, source").eq("active", true),
  ]);
  const reachable = (responders ?? []).filter((r) => r.hotline || r.sms_number);
  // hackathon demo phones are routed only from DEMO- cameras, real responders only from real ones (as nearest_responders)
  const report: Record<string, unknown>[] = [];
  for (const [n, cam] of (cameras ?? []).entries()) {
    if (n) await new Promise((r) => setTimeout(r, 1100));   // the public demo server allows about 1 request per second
    const cand = reachable.filter((r) => (r.source === "demo") === String(cam.id).startsWith("DEMO-")).map((r) => ({ ...r, km: straightKm(cam, r) })).sort((a, b) => a.km - b.km).slice(0, ROUTE_CANDIDATES);
    if (!cand.length) { report.push({ camera: cam.id, routed: 0 }); continue; }
    const coords = [cam, ...cand].map((p) => `${p.lng},${p.lat}`).join(";");
    try {
      const res = await fetch(`${base}/table/v1/driving/${coords}?sources=0&annotations=distance,duration`);
      const j = await res.json();
      if (j.code !== "Ok") throw new Error(j.message || j.code || `HTTP ${res.status}`);
      const rows = cand.map((r, i) => ({ camera_id: cam.id, responder_id: r.id, distance_km: j.distances[0][i + 1] / 1000,
                                         duration_min: j.durations[0][i + 1] / 60, computed_at: new Date().toISOString() }))
                       .filter((r) => Number.isFinite(r.distance_km) && Number.isFinite(r.duration_min));
      await db.from("responder_routes").delete().eq("camera_id", cam.id);
      if (rows.length) await db.from("responder_routes").insert(rows);
      report.push({ camera: cam.id, routed: rows.length });
    } catch (error) {
      report.push({ camera: cam.id, routed: 0, error: String((error as Error).message ?? error) });
    }
  }
  return report;
}

// ---- staff accounts ----
const ROLES = ["viewer", "operator", "admin"];
const roleRank = (r: string | null | undefined) => ROLES.indexOf(r ?? "");
const NEEDS: Record<string, string> = {
  auto: "operator", voice: "operator", bridge: "operator", checked: "operator", routes: "operator",
  "save-token": "admin", "invite-staff": "admin", "reset-link": "admin", "update-staff": "admin", "save-secrets": "admin", "test-sms": "admin",
  "test-twilio": "admin",
};
const validOrigin = (o: unknown) => typeof o === "string" && /^(https:\/\/[a-z0-9.-]+|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/i.test(o);
const validEmail = (e: unknown) => typeof e === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

// ---- account emails: through Brevo when a Brevo API key is set, else a Gmail account (see creds above) ----
// Brevo: API key (Brevo -> SMTP & API -> API keys) and sender address (a sender verified in Brevo -> Senders), sent with
//   Brevo's HTTPS API, so no mail port is needed.
// Gmail: address and app password (Google account -> Security -> 2-Step Verification -> App passwords), port 465 (TLS):
//   Supabase Edge Functions block outbound 25 and 587.
const esc = (v: string) => v.replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]!));

// The invite / password email: the dashboard's look (logo tile, white card, lime button). Tables and inline styles,
// because that is what Gmail, Outlook and phone mail apps all render the same way.
const LOGO_URL = "https://accisense.vercel.app/src/assets/apple-touch-icon.png";
function emailHtml(m: { kind: "invite" | "reset"; name: string; intro: string; link: string; role: string }) {
  const heading = m.kind === "invite" ? "You're invited to AcciSense" : "Set a new password";
  const button = m.kind === "invite" ? "Accept invite &amp; set password" : "Choose a new password";
  const preheader = m.kind === "invite" ? "Your AcciSense staff account is ready. Choose a password to sign in." : "Use this one-time link to choose a new AcciSense password.";
  const roleRow = m.kind === "invite"
    ? `<tr><td style="padding:0 0 22px"><span style="display:inline-block;padding:5px 12px;border-radius:999px;background:#e3f4eb;color:#15965f;font-size:13px;font-weight:700">Role: ${esc(m.role)}</span></td></tr>`
    : "";
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(heading)}</title></head>
<body style="margin:0;padding:0;background:#edf2ef">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#edf2ef;padding:32px 12px;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
<tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">
    <tr><td style="padding:0 4px 18px">
      <table role="presentation" cellpadding="0" cellspacing="0"><tr>
        <td style="padding-right:12px"><img src="${LOGO_URL}" width="44" height="44" alt="AcciSense" style="display:block;border:0;border-radius:12px"></td>
        <td><div style="font-size:19px;font-weight:700;color:#10201a;line-height:1.2">AcciSense</div>
            <div style="font-size:12px;color:#4f635c;line-height:1.4">Every second seen, every life matters.</div></td>
      </tr></table>
    </td></tr>
    <tr><td style="background:#ffffff;border:1px solid #e2eae6;border-radius:20px;padding:32px 30px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
        <tr><td style="font-size:24px;font-weight:700;color:#10201a;padding:0 0 14px;line-height:1.25">${esc(heading)}</td></tr>
        <tr><td style="font-size:15px;color:#10201a;line-height:1.6;padding:0 0 6px">Hello ${esc(m.name)},</td></tr>
        <tr><td style="font-size:15px;color:#4f635c;line-height:1.6;padding:0 0 18px">${esc(m.intro)}</td></tr>
        ${roleRow}
        <tr><td style="padding:0 0 24px">
          <table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="border-radius:999px;background:#d9fa57">
            <a href="${esc(m.link)}" style="display:inline-block;padding:14px 26px;border-radius:999px;color:#1d2606;font-size:15px;font-weight:700;text-decoration:none">${button}</a>
          </td></tr></table>
        </td></tr>
        <tr><td style="font-size:13px;color:#4f635c;line-height:1.55;padding:0 0 8px">The link works once and expires in about an hour. If the button does not open, copy this address into your browser:</td></tr>
        <tr><td style="font-size:12px;line-height:1.5;padding:10px 12px;background:#f4f8f6;border-radius:10px;word-break:break-all"><a href="${esc(m.link)}" style="color:#15965f;text-decoration:none">${esc(m.link)}</a></td></tr>
      </table>
    </td></tr>
    <tr><td style="padding:18px 8px 0;font-size:12px;color:#8b9b95;line-height:1.55;text-align:center">
      You received this because an AcciSense admin added this address. If you did not expect it, ignore this email: nothing happens until the link is used.<br>
      <a href="https://accisense.vercel.app" style="color:#4f635c;text-decoration:none;font-weight:600">accisense.vercel.app</a>
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;
}

async function sendAccountEmail(to: string, name: string, link: string, kind: "invite" | "reset", role: string, invitedBy: string | null) {
  if (!creds.brevo && (!creds.gmailUser || !creds.gmailPass)) return { sent: false, error: "email is not set up: add a Brevo key or a Gmail app password in Settings > Integrations > Messaging keys" };
  if (creds.brevo && !validEmail(creds.mailFrom)) return { sent: false, error: "the Brevo sender address is missing: add the address verified in Brevo in Settings > Integrations > Messaging keys" };
  const subject = kind === "invite" ? "Your AcciSense staff account" : "Set a new AcciSense password";
  const intro = kind === "invite"
    ? `${invitedBy ? `${invitedBy} added you` : "You were added"} to AcciSense, the traffic incident dashboard, as ${role}.`
    : "An admin created a link for you to set a new AcciSense password.";
  const text = `Hello ${name},\n\n${intro}\n\nOpen this link and choose your password:\n${link}\n\nThe link works once and expires in about an hour. If you did not expect this email, ignore it.\n\nAcciSense`;
  const html = emailHtml({ kind, name, intro, link, role });
  try {
    if (creds.brevo) {
      const response = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: { "api-key": creds.brevo, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ sender: { name: "AcciSense", email: creds.mailFrom }, to: [{ email: to, name }], subject, textContent: text, htmlContent: html }),
      });
      if (!response.ok) return { sent: false, error: `Brevo: HTTP ${response.status} ${(await response.text()).slice(0, 200)}` };
      return { sent: true, error: null };
    }
    const mailer = nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user: creds.gmailUser, pass: creds.gmailPass } });
    await mailer.sendMail({ from: `AcciSense <${creds.gmailUser}>`, to, subject, text, html });
    return { sent: true, error: null };
  } catch (error) {
    return { sent: false, error: String((error as Error)?.message ?? error) };
  }
}

// admin_audit: who did what to which account (the table is append-only; only this function and triggers write it)
async function audit(actor: string | null, action: string, target: string, detail: Record<string, unknown> = {}) {
  await db.from("admin_audit").insert({ actor, actor_name: await staffName(actor), action, target, detail });
}

async function staffName(userId: string | null) {
  if (!userId) return null;
  const { data } = await db.from("staff").select("full_name").eq("user_id", userId).maybeSingle();
  return data?.full_name ?? null;
}

// One-time link that opens the dashboard, which verifies the token hash and asks for a password.
async function accountLink(email: string, origin: string) {
  let res = await db.auth.admin.generateLink({ type: "invite", email });
  let type = "invite";
  if (res.error && /already|registered|exists/i.test(res.error.message)) {   // existing account: a set-password link instead
    res = await db.auth.admin.generateLink({ type: "recovery", email });
    type = "recovery";
    // An account that is not staff yet may have been registered by someone else first: wipe its password so only
    // the link works. A staff member keeps their password until they set a new one through the link, so a reset
    // or re-invite clicked by mistake never locks them out.
    const { data: staffRow } = res.data?.user?.id
      ? await db.from("staff").select("user_id").eq("user_id", res.data.user.id).maybeSingle()
      : { data: null };
    if (res.data?.user?.id && !staffRow) {
      const random = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
      await db.auth.admin.updateUserById(res.data.user.id, { password: random });
    }
  }
  if (res.error || !res.data?.properties?.hashed_token) throw new Error(res.error?.message ?? "could not create the link");
  return { userId: res.data.user.id, link: `${origin.replace(/\/$/, "")}/#auth=${res.data.properties.hashed_token}&type=${type}` };
}

async function inviteStaff(payload: Record<string, any>, createdBy: string | null) {
  const email = String(payload.email ?? "").trim().toLowerCase();
  const role = String(payload.role ?? "viewer");
  if (!validEmail(email)) return json({ error: "enter a valid email address" }, 400);
  if (!ROLES.includes(role)) return json({ error: "role must be viewer, operator or admin" }, 400);
  if (!validOrigin(payload.origin)) return json({ error: "invalid dashboard address" }, 400);
  const fullName = String(payload.full_name ?? "").trim() || email;
  const { userId, link } = await accountLink(email, payload.origin);
  const { error } = await db.from("staff").upsert({ user_id: userId, email, full_name: fullName,
                                                    role, active: true, created_by: createdBy }, { onConflict: "user_id" });
  if (error) return json({ error: error.message }, 500);
  await audit(createdBy, "invite staff", email, { role, full_name: fullName });
  const mail = await sendAccountEmail(email, fullName, link, "invite", role, await staffName(createdBy));
  // the one-time link leaves the server only when it could not be emailed, so the admin can pass it on by hand
  return json({ ok: true, user_id: userId, emailed: mail.sent, email_error: mail.error, link: mail.sent ? undefined : link });
}

async function activeAdmins() {
  const { count } = await db.from("staff").select("user_id", { count: "exact", head: true }).eq("role", "admin").eq("active", true);
  return count ?? 0;
}

async function responderFor(incident: Record<string, any>, responderId?: number) {
  if (responderId) {
    const { data } = await db.from("responders").select("*").eq("id", responderId).single();
    return data;
  }
  return (await nearest(incident.camera_id)).find((r) => r.hotline) ?? null;
}

// every failure comes back as JSON with CORS headers, so the dashboard can show it
Deno.serve((req) => handle(req).catch((error) => json({ error: String((error as Error)?.message ?? error) }, 500)));

async function handle(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  let payload: Record<string, any>;
  try { payload = await req.json(); } catch { return json({ error: "invalid JSON" }, 400); }

  // ---- who is calling ----
  // private.alert_secrets, through service-role-only SQL functions (the private schema is not on the API)
  const { data: rows } = await db.rpc("alert_secrets_get");
  const secrets = (rows ?? [])[0] as Secrets | undefined;
  await loadCreds(secrets);
  let userId: string | null = null;
  const sentSecret = req.headers.get("x-alerts-secret");
  const fromTrigger = !!secrets?.trigger_secret && !!sentSecret && await safeEqual(sentSecret, secrets.trigger_secret);
  if (!fromTrigger) {
    const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data } = jwt ? await db.auth.getUser(jwt) : { data: { user: null } };
    if (!data?.user) return json({ error: "sign in first" }, 401);
    userId = data.user.id;
    const { data: me } = await db.from("staff").select("role, active").eq("user_id", userId).maybeSingle();
    const denied = !me?.active ? "this account has no staff access"
      : roleRank(me.role) < roleRank(NEEDS[payload.action] ?? "admin") ? `needs the ${NEEDS[payload.action] ?? "admin"} role` : null;
    if (denied) {
      // a signed-in account trying to send an alert or place a call without the right: kept in the admin log
      if (DISPATCH_ACTIONS.has(payload.action))
        await audit(userId, "dispatch refused", String(payload.incident_id ?? "").slice(0, 100), { action: payload.action, reason: denied });
      return json({ error: denied }, 403);
    }
  }
  if (fromTrigger && !["auto", "routes", "bootstrap-admin"].includes(payload.action)) return json({ error: "not allowed" }, 403);

  if (payload.action === "bootstrap-admin") {   // first admin only; afterwards admins invite everyone from the dashboard
    if (await activeAdmins()) return json({ error: "an admin already exists" }, 409);
    return inviteStaff({ ...payload, role: "admin" }, null);
  }
  if (payload.action === "invite-staff") return inviteStaff(payload, userId);
  if (payload.action === "reset-link") {
    if (!validOrigin(payload.origin)) return json({ error: "invalid dashboard address" }, 400);
    const { data: target } = await db.from("staff").select("email, full_name, role").eq("user_id", payload.user_id).maybeSingle();
    if (!target) return json({ error: "no such staff member" }, 404);
    const { link } = await accountLink(target.email, payload.origin);
    await audit(userId, "password link", target.email);
    const mail = await sendAccountEmail(target.email, target.full_name, link, "reset", target.role, null);
    return json({ ok: true, emailed: mail.sent, email_error: mail.error, link: mail.sent ? undefined : link });
  }
  if (payload.action === "update-staff") {
    const changes: Record<string, unknown> = {};
    if (payload.role !== undefined) { if (!ROLES.includes(payload.role)) return json({ error: "invalid role" }, 400); changes.role = payload.role; }
    if (payload.active !== undefined) changes.active = Boolean(payload.active);
    const { data: target } = await db.from("staff").select("role, active, email").eq("user_id", payload.user_id).maybeSingle();
    if (!target) return json({ error: "no such staff member" }, 404);
    const losesAdmin = target.role === "admin" && target.active && (changes.role !== undefined && changes.role !== "admin" || changes.active === false);
    if (losesAdmin && payload.user_id === userId) return json({ error: "you cannot remove your own admin access" }, 400);
    if (losesAdmin && await activeAdmins() <= 1) return json({ error: "keep at least one active admin" }, 400);
    const { error } = await db.from("staff").update({ ...changes, updated_at: new Date().toISOString() }).eq("user_id", payload.user_id);
    if (error) return json({ error: error.message }, 500);
    // a deactivated account cannot sign in or refresh its session either (data access already stops at once: RLS
    // checks staff.active on every request); reactivating lifts the block
    if (changes.active !== undefined && changes.active !== target.active)
      await db.auth.admin.updateUserById(payload.user_id, { ban_duration: changes.active ? "none" : "876000h" });
    const detail: Record<string, unknown> = {};
    if (changes.role !== undefined && changes.role !== target.role) detail.role = { from: target.role, to: changes.role };
    if (changes.active !== undefined && changes.active !== target.active) detail.active = { from: target.active, to: changes.active };
    if (Object.keys(detail).length) await audit(userId, detail.active ? (changes.active ? "restore access" : "remove access") : "change role", target.email, detail);
    return json({ ok: true });
  }

  if (payload.action === "routes") {
    const { data: settings } = await db.from("alert_settings").select("*").eq("id", 1).single();
    return json({ ok: true, cameras: await computeRoutes(settings ?? {}, payload.camera_ids) });
  }

  if (payload.action === "save-secrets") {
    // only the fields sent change; "" clears one. Checked here so a typo fails now, not at the next alert.
    const has = (k: string) => typeof payload[k] === "string";
    const val = (k: string) => String(payload[k]).trim();
    const checks: [string, RegExp, string][] = [
      ["brevo_api_key", /^xkeysib-[A-Za-z0-9-]{20,}$/, "a Brevo API key starts with xkeysib-"],
      ["mail_from", /^[^\s@]+@[^\s@]+\.[^\s@]+$/, "enter the sender email address verified in Brevo"],
      ["gmail_user", /^[^\s@]+@[^\s@]+\.[^\s@]+$/, "enter the Gmail address"],
      ["gmail_app_password", /^[a-z]{4}( ?[a-z]{4}){3}$/i, "a Gmail app password is 16 letters"],
      ["smsgate_user", /^[A-Za-z0-9_-]{3,64}$/, "the gateway username is the short code the app shows"],
      ["smsgate_password", /^\S{4,128}$/, "the gateway password is the code the app shows"],
    ];
    for (const [k, re, why] of checks) if (has(k) && val(k) && !re.test(val(k))) return json({ error: why }, 400);
    const secretKeys = ["brevo_api_key", "gmail_app_password", "smsgate_user", "smsgate_password"];
    const secretValues = Object.fromEntries(secretKeys.filter(has).map((k) => [k, val(k)]));
    if (Object.keys(secretValues).length) {
      const { error } = await db.rpc("alert_secrets_set_messaging", { p_values: secretValues });
      if (error) return json({ error: error.message }, 500);
    }
    const { data: after } = await db.rpc("alert_secrets_get");
    const now = (after ?? [])[0] as Secrets | undefined;
    const update: Record<string, unknown> = {
      brevo_key_set: !!now?.brevo_api_key, gmail_password_set: !!now?.gmail_app_password,
      smsgate_set: !!(now?.smsgate_user && now?.smsgate_password), updated_at: new Date().toISOString(),
    };
    if (has("mail_from")) update.mail_from = val("mail_from") || null;
    if (has("gmail_user")) update.gmail_user = val("gmail_user") || null;
    const { error } = await db.from("alert_settings").update(update).eq("id", 1);
    if (error) return json({ error: error.message }, 500);
    const changed = [...secretKeys, "mail_from", "gmail_user"].filter(has);
    await audit(userId, "messaging keys", changed.join(", "), { changed });   // names only, never values
    return json({ ok: true, brevo: update.brevo_key_set, gmail: update.gmail_password_set, sms: update.smsgate_set });
  }

  if (payload.action === "test-sms") {
    const to = e164(payload.to);
    if (!to) return json({ error: "enter the number in international format, like +639171234567" }, 400);
    if (!smsGateway()) return json({ error: "the SMS gateway is not set up: save its username and password first" }, 400);
    // call: true asks the AcciSense Gateway app to ring the number instead (a "[call]" message)
    const r = await smsGate(to, payload.call ? "[call] This is an AcciSense test call. If you can hear this message, spoken alerts work on this phone." : "AcciSense test: texts from the dashboard reach this number through the SMS gateway phone.");
    await audit(userId, payload.call ? "test call" : "test SMS", to, { ok: r.ok, error: r.ok ? null : r.error });
    return json(r, r.ok ? 200 : 502);
  }

  // Settings > Emergency alerts and Settings > Hackathon: one Twilio text or call to a number the admin typed, to show
  // the setup works. Sent even while alerts are off or in test mode (it is a test, never an alert), and kept in the admin log.
  if (payload.action === "test-twilio") {
    const to = e164(payload.to);
    if (!to) return json({ error: "enter the number in international format, like +639171234567" }, 400);
    const { data: settings } = await db.from("alert_settings").select("twilio_account_sid, twilio_from_number").eq("id", 1).single();
    const token = secrets?.twilio_auth_token ?? null;
    if (!token || !settings?.twilio_account_sid || !settings?.twilio_from_number)
      return json({ error: "Twilio is not set up: save the Account SID, Auth Token and sender number first" }, 400);
    const sample = "AcciSense TEST alert: collision at a demo camera, severity High. Nearest responder notified. This is a test from the dashboard, no action needed.";
    const r = payload.call
      ? await twilio(settings, token, "Calls", { To: to, Twiml: `<Response><Say voice="Polly.Joanna">${xml("This is an AcciSense test call. " +
          "When a severe crash is detected, the nearest responder hears a message like this one, with the place and the severity. Test complete.")}</Say></Response>` })
      : await twilio(settings, token, "Messages", { To: to, Body: sample });
    await audit(userId, payload.call ? "Twilio test call" : "Twilio test SMS", to, { ok: r.ok, error: r.ok ? null : r.error });
    // a trial account reaches verified numbers only: say how to fix it instead of Twilio's bare code
    if (!r.ok && /^2160[89]|^21219|unverified/i.test(r.error ?? ""))
      return json({ ok: false, error: `${r.error}. A Twilio trial account can only reach verified numbers: add this one under Phone Numbers > Verified Caller IDs in Twilio.` }, 502);
    return json(r, r.ok ? 200 : 502);
  }

  if (payload.action === "save-token") {
    const token = String(payload.token ?? "").trim();
    if (token && !/^[0-9a-f]{32}$/i.test(token)) return json({ error: "a Twilio Auth Token is 32 hexadecimal characters" }, 400);
    const { error } = await db.rpc("alert_secrets_set_token", { p_token: token });
    if (error) return json({ error: error.message }, 500);
    await db.from("alert_settings").update({ twilio_token_set: !!token, updated_at: new Date().toISOString() }).eq("id", 1);
    return json({ ok: true, token_set: !!token });
  }

  const { data: incident } = await db.from("incidents").select("*").eq("id", payload.incident_id).single();
  if (!incident) return json({ error: "no such incident" }, 404);
  const [{ data: settings }, { data: camera }] = await Promise.all([
    db.from("alert_settings").select("*").eq("id", 1).single(),
    incident.camera_id ? db.from("cameras").select("*").eq("id", incident.camera_id).single() : Promise.resolve({ data: null }),
  ]);
  // test incidents and demo runs (Settings > Hackathon, DEMO- cameras) only ever reach the test numbers
  if (forcedTestMode(incident)) settings!.test_mode = true;
  const ctx: Ctx = { settings: settings!, token: secrets?.twilio_auth_token ?? null, incident, camera, purpose: fromTrigger ? "auto" : "manual", userId,
                     dispatchId: null };

  switch (payload.action) {
    case "auto": {
      const stop = await claimDispatch(ctx, "auto", fromTrigger, payload.request_key, null);
      if (stop) return stop;
      try {
        const result = await autoAlert(ctx);
        const delivered = autoDelivered(result);
        await finishDispatch(ctx, delivered, delivered ? null : result.status === "Call failed" ? "call failed" : "nothing was delivered");
        return json(result);
      } catch (error) {
        await finishDispatch(ctx, false, String((error as Error)?.message ?? error).slice(0, 300));
        throw error;
      }
    }
    case "voice":
    case "bridge": {
      const responder = await responderFor(incident, payload.responder_id);
      if (payload.action === "bridge" && settings!.test_mode && !e164((settings!.test_numbers ?? [])[0]))
        return json({ error: "test mode is on: add a test number to connect to instead of the real hotline" }, 400);
      // claim_dispatch refuses a missing, inactive, hotline-less or far-away responder
      const stop = await claimDispatch(ctx, payload.action, false, payload.request_key, responder?.id ?? null);
      if (stop) return stop;
      if (!responder?.hotline) { await finishDispatch(ctx, false, "no hotline"); return json({ error: "no responder with a hotline found near this camera" }, 400); }
      const send = () => payload.action === "voice"
        ? deliver(ctx, { channel: "voice", to: responder.hotline, name: responder.name, responderId: responder.id, params: { Twiml: voiceTwiml(incident, camera) } })
        : deliver(ctx, { channel: "bridge", to: settings!.operator_phone ?? "", name: `operator, then ${responder.name}`, responderId: responder.id, ownNumber: true,
            params: { Twiml: `<Response><Say voice="Polly.Joanna">${xml(`AcciSense. Connecting you to ${responder.name} for incident ${incident.id}.`)}</Say>` +
                             `<Dial callerId="${xml(settings!.twilio_from_number ?? "")}" timeout="40">${xml(settings!.test_mode ? ((settings!.test_numbers ?? [])[0] ?? "") : responder.hotline)}</Dial></Response>` } });
      let r: { ok: boolean; error?: string };
      try { r = await send(); }
      catch (error) { await finishDispatch(ctx, false, String((error as Error)?.message ?? error).slice(0, 300)); throw error; }
      await finishDispatch(ctx, r.ok, r.ok ? null : (r.error ?? "failed").slice(0, 300));
      if (r.ok) await db.from("incidents").update({ dispatch_status: "Responder called", responder_id: responder.id, responder_destination: responder.name,
                                                    reviewed_at: new Date().toISOString(), reviewed_by: userId }).eq("id", incident.id);
      return json(r, r.ok ? 200 : 400);
    }
    case "checked": {
      await db.from("incidents").update({ dispatch_status: "Checked", reviewed_at: new Date().toISOString(), reviewed_by: userId }).eq("id", incident.id);
      return json({ ok: true });
    }
    default:
      return json({ error: `unknown action ${payload.action}` }, 400);
  }
}
