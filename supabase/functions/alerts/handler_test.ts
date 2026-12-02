// deno test --allow-env --allow-read supabase/functions/alerts/handler_test.ts
// The whole alerts function against a fake Supabase and a fake Twilio. fetch is replaced before the function loads
// and refuses every host it does not know; run WITHOUT --allow-net, so nothing can reach a real phone even by mistake.
import { assert, assertEquals } from "jsr:@std/assert@1";

const SECRET = "t".repeat(64);
const TEST_NUMBER = "+639990000000";
const HOTLINE = "+639170000001";

type Row = Record<string, any>;
const world = {
  settings: {} as Row,
  incident: {} as Row,
  staffRole: "operator",
  claim: null as Row | null,         // claim_dispatch answer; null = the RPC fails
  claimArgs: [] as Row[],
  twilio: [] as Row[],               // every call / SMS that would have gone out
  notifications: [] as Row[],
  dispatchUpdates: [] as Row[],
  audit: [] as Row[],
  autoCount: 0,
  nearest: null as Row[] | null,     // nearest_responders answer; null = [responder]
};

function reset(over: { settings?: Row; incident?: Row; claim?: Row | null; staffRole?: string; nearest?: Row[] } = {}) {
  world.settings = { id: 1, enabled: true, test_mode: false, test_numbers: [TEST_NUMBER], team_sms_numbers: [], operator_phone: "+639170000099",
                     twilio_account_sid: "AC123", twilio_from_number: "+15550000000", responder_radius_km: 15, ...over.settings };
  world.incident = { id: "INC-1", camera_id: "CAM-1", is_test: false, final_severity: "Severe", clip_ref: null, ...over.incident };
  world.claim = over.claim === undefined ? { ok: true, status: "claimed", http: 200, dispatch_id: 77, force_test: false, test_mode: false } : over.claim;
  world.staffRole = over.staffRole ?? "operator";
  world.claimArgs = []; world.twilio = []; world.notifications = []; world.dispatchUpdates = []; world.audit = []; world.autoCount = 0;
  world.nearest = over.nearest ?? null;
}

const responder = { id: 5, name: "Batangas Medical Center", type: "hospital", hotline: HOTLINE, sms_number: "+639170000002", distance_km: 2, active: true };
const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
  const req = input instanceof Request ? input : new Request(input, init);
  const url = new URL(req.url);
  const method = req.method;
  const one = (req.headers.get("accept") ?? "").includes("vnd.pgrst.object");
  if (url.hostname === "api.twilio.com") {
    world.twilio.push(Object.fromEntries(new URLSearchParams(await req.text())));
    return reply({ sid: "SM" + world.twilio.length, status: "queued" }, 201);
  }
  if (url.hostname !== "db.test") throw new Error(`blocked outbound request to ${url.hostname}`);
  const body = ["POST", "PATCH"].includes(method) ? await req.text().then((t) => (t ? JSON.parse(t) : null)) : null;
  const path = url.pathname;
  if (path === "/auth/v1/user") return reply({ id: "11111111-1111-1111-1111-111111111111", aud: "authenticated" });
  if (path === "/rest/v1/rpc/alert_secrets_get") return reply([{ trigger_secret: SECRET, twilio_auth_token: "f".repeat(32) }]);
  if (path === "/rest/v1/rpc/claim_dispatch") {
    world.claimArgs.push(body);
    return world.claim ? reply(world.claim) : reply({ message: "function public.claim_dispatch does not exist", code: "PGRST202" }, 404);
  }
  if (path === "/rest/v1/rpc/nearest_responders") return reply(world.nearest ?? [responder]);
  const table = path.replace("/rest/v1/", "");
  const row = (r: Row) => reply(one ? r : [r]);
  switch (table) {
    case "alert_settings": return row(world.settings);
    case "staff": return row({ role: world.staffRole, active: true, full_name: "Op" });
    case "incidents": return method === "PATCH" ? reply(null, 204) : row(world.incident);
    case "cameras": return row({ id: "CAM-1", name: "Rizal Ave", lat: 13.75, lng: 121.05 });
    case "responders": return row(responder);
    case "notifications":
      if (method === "POST") { world.notifications.push(body); return reply(null, 201); }
      return reply(null, 200, { "content-range": `*/${world.autoCount}` });
    case "dispatch_requests": world.dispatchUpdates.push(body); return reply(null, 204);
    case "admin_audit": world.audit.push(body); return reply(null, 201);
  }
  throw new Error(`fake Supabase does not know ${method} ${path}`);
};

Deno.env.set("SUPABASE_URL", "http://db.test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-role-test-key");
let handler!: (req: Request) => Promise<Response>;
(Deno as any).serve = (h: (req: Request) => Promise<Response>) => { handler = h; return {}; };
await import("./index.ts");

const fromTrigger = (payload: Row, secret = SECRET) =>
  handler(new Request("http://fn.test/alerts", { method: "POST", headers: { "x-alerts-secret": secret, "content-type": "application/json" }, body: JSON.stringify(payload) }));
const fromOperator = (payload: Row) =>
  handler(new Request("http://fn.test/alerts", { method: "POST", headers: { authorization: "Bearer user-jwt", "content-type": "application/json" }, body: JSON.stringify(payload) }));

Deno.test("trigger auto: claimed first, sent, logged with the claim, claim marked sent", async () => {
  reset();
  const res = await fromTrigger({ action: "auto", incident_id: "INC-1" });
  assertEquals(res.status, 200);
  assertEquals(world.claimArgs[0], { p_incident_id: "INC-1", p_action: "auto", p_source: "trigger", p_requested_by: null, p_request_key: null, p_responder_id: null });
  assert(world.twilio.length >= 1, "a call went to the fake Twilio");
  assert(world.notifications.every((n) => n.dispatch_id === 77), "every message is linked to its claim");
  assertEquals(world.dispatchUpdates.at(-1)?.status, "sent");
});

Deno.test("a wrong trigger secret is not the trigger", async () => {
  reset();
  const res = await fromTrigger({ action: "auto", incident_id: "INC-1" }, "x".repeat(64));
  assertEquals(res.status, 401);
  assertEquals(world.claimArgs.length + world.twilio.length, 0);
});

Deno.test("trigger auto already claimed: answered 200 skipped, nothing sent", async () => {
  reset({ claim: { ok: false, status: "duplicate", reason: "already went out", http: 409 } });
  const res = await fromTrigger({ action: "auto", incident_id: "INC-1" });
  assertEquals(res.status, 200);
  assertEquals((await res.json()).skipped, "already went out");
  assertEquals(world.twilio.length, 0);
});

Deno.test("operator voice rate limited: 429 with the reason, nothing sent", async () => {
  reset({ claim: { ok: false, status: "rate_limited", reason: "called less than 2 minutes ago", http: 429 } });
  const key = "0b9f5d1e-2c3a-4f1b-9a7e-1234567890ab";
  const res = await fromOperator({ action: "voice", incident_id: "INC-1", responder_id: 5, request_key: key });
  assertEquals(res.status, 429);
  assertEquals((await res.json()).error, "called less than 2 minutes ago");
  assertEquals(world.claimArgs[0].p_request_key, key);
  assertEquals(world.claimArgs[0].p_requested_by, "11111111-1111-1111-1111-111111111111");
  assertEquals(world.twilio.length, 0);
});

Deno.test("test incident: the voice call goes to the test number, never the hotline", async () => {
  reset({ incident: { is_test: true } });
  const res = await fromOperator({ action: "voice", incident_id: "INC-1", responder_id: 5, request_key: "aaaaaaaa-0000-0000-0000-000000000001" });
  assertEquals(res.status, 200);
  assertEquals(world.twilio.map((t) => t.To), [TEST_NUMBER]);
  assert(world.notifications.every((n) => n.test_mode === true));
});

Deno.test("a claim that says test mode overrides real settings", async () => {
  reset({ claim: { ok: true, status: "claimed", http: 200, dispatch_id: 78, force_test: true, test_mode: true } });
  await fromOperator({ action: "voice", incident_id: "INC-1", responder_id: 5, request_key: "aaaaaaaa-0000-0000-0000-000000000002" });
  assertEquals(world.twilio.map((t) => t.To), [TEST_NUMBER]);
});

Deno.test("claim check unavailable: operator request stops (503), nothing sent", async () => {
  reset({ claim: null });
  const res = await fromOperator({ action: "voice", incident_id: "INC-1", responder_id: 5, request_key: "aaaaaaaa-0000-0000-0000-000000000003" });
  assertEquals(res.status, 503);
  assertEquals(world.twilio.length, 0);
});

Deno.test("claim check unavailable: the trigger's alert still goes out, unless one already did", async () => {
  reset({ claim: null });
  const res = await fromTrigger({ action: "auto", incident_id: "INC-1" });
  assertEquals(res.status, 200);
  assert(world.twilio.length >= 1, "fell back and sent");
  reset({ claim: null });
  world.autoCount = 1;
  const again = await fromTrigger({ action: "auto", incident_id: "INC-1" });
  assertEquals((await again.json()).skipped, "already alerted");
  assertEquals(world.twilio.length, 0);
});

Deno.test("a viewer cannot place a call, and the attempt is logged", async () => {
  reset({ staffRole: "viewer" });
  const res = await fromOperator({ action: "voice", incident_id: "INC-1", responder_id: 5 });
  assertEquals(res.status, 403);
  assertEquals(world.claimArgs.length + world.twilio.length, 0);
  assertEquals(world.audit[0]?.action, "dispatch refused");
  assertEquals(world.audit[0]?.target, "INC-1");
});

Deno.test("a failed call marks the claim failed, so it can be retried", async () => {
  reset({ settings: { twilio_account_sid: null } });   // Twilio not configured: deliver() skips
  const res = await fromOperator({ action: "voice", incident_id: "INC-1", responder_id: 5, request_key: "aaaaaaaa-0000-0000-0000-000000000004" });
  assertEquals(res.status, 400);
  assertEquals(world.dispatchUpdates.at(-1)?.status, "failed");
  assertEquals(world.twilio.length, 0);
});

const DEMO_PHONE = "+639170000777";
const demoPhone = { id: 9, name: "Demo Phone 1", type: "other", hotline: DEMO_PHONE, sms_number: DEMO_PHONE, distance_km: 1, active: true, source: "demo" };

Deno.test("demo run: the nearest demo phone is texted and called on its own number, even for a Moderate crash", async () => {
  reset({ incident: { camera_id: "DEMO-1202-110920", final_severity: "Moderate" }, nearest: [demoPhone] });
  const res = await fromTrigger({ action: "auto", incident_id: "INC-1" });
  assertEquals(res.status, 200);
  assertEquals(world.twilio.map((t) => t.To), [DEMO_PHONE, DEMO_PHONE]);
  assert(world.twilio.some((t) => t.Twiml), "called");
  assert(world.twilio.some((t) => String(t.Body ?? "").startsWith("[TEST - for Demo Phone 1]")), "texted, marked as a test");
});

Deno.test("demo phone on a real camera (database mix-up): redirected to the test number, never rung directly", async () => {
  reset({ settings: { test_mode: true }, incident: { camera_id: "CAM-1", final_severity: "Severe" }, nearest: [demoPhone] });
  await fromTrigger({ action: "auto", incident_id: "INC-1" });
  assert(world.twilio.length > 0);
  assert(world.twilio.every((t) => t.To === TEST_NUMBER));
});

Deno.test("demo run reaching a real responder (database mix-up): only the test number", async () => {
  reset({ incident: { camera_id: "DEMO-1202-110920", final_severity: "Severe" }, nearest: [{ ...responder, source: "osm" }] });
  await fromTrigger({ action: "auto", incident_id: "INC-1" });
  assert(world.twilio.length > 0);
  assert(world.twilio.every((t) => t.To === TEST_NUMBER));
});
