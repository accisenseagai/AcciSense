// deno test supabase/functions/alerts/dispatch_test.ts
// Pure helpers only: nothing here talks to the database, Twilio or the SMS gateway.
import { assert, assertEquals, assertFalse } from "jsr:@std/assert@1";
import { autoDelivered, demoDirect, forcedTestMode, refusal, requestKey, safeEqual } from "./dispatch.ts";

Deno.test("safeEqual: equal secrets match, anything else does not", async () => {
  const secret = "a".repeat(64);
  assert(await safeEqual(secret, secret));
  assertFalse(await safeEqual("a".repeat(63) + "b", secret));
  assertFalse(await safeEqual("a".repeat(63), secret));     // shorter
  assertFalse(await safeEqual(secret + "a", secret));       // longer
  assertFalse(await safeEqual("", secret));
});

Deno.test("forcedTestMode: test incidents and DEMO- cameras only", () => {
  assert(forcedTestMode({ is_test: true, camera_id: "CAM-1" }));
  assert(forcedTestMode({ is_test: false, camera_id: "DEMO-abc" }));
  assertFalse(forcedTestMode({ is_test: false, camera_id: "CAM-1" }));
  assertFalse(forcedTestMode({ camera_id: null }));
  assertFalse(forcedTestMode({ is_test: "true", camera_id: "CAM-DEMO-1" }));   // only a real boolean, only a prefix
});

Deno.test("requestKey: accepts a UUID, ignores anything else", () => {
  assertEquals(requestKey("0b9f5d1e-2c3a-4f1b-9a7e-1234567890ab"), "0b9f5d1e-2c3a-4f1b-9a7e-1234567890ab");
  assertEquals(requestKey("short"), null);
  assertEquals(requestKey("x".repeat(101)), null);
  assertEquals(requestKey("has space in it"), null);
  assertEquals(requestKey("'; drop table--"), null);
  assertEquals(requestKey(12345678), null);
  assertEquals(requestKey(undefined), null);
});

Deno.test("refusal: a duplicate trigger is not an error, everything else keeps its status", () => {
  assertEquals(refusal({ ok: false, status: "duplicate", reason: "already", http: 409 }, true), { status: 200, body: { ok: true, skipped: "already" } });
  assertEquals(refusal({ ok: false, status: "duplicate", reason: "already", http: 409 }, false).status, 409);
  assertEquals(refusal({ ok: false, status: "rate_limited", reason: "slow down", http: 429 }, true).status, 429);   // the global cap, from the trigger
  assertEquals(refusal({ ok: false, status: "rejected", reason: "far", http: 400 }, false), { status: 400, body: { ok: false, status: "rejected", error: "far" } });
  assertEquals(refusal({ ok: false, status: "rejected", reason: "gone", http: 404 }, false).status, 404);
  assertEquals(refusal({ ok: false, status: "rejected", http: 200 }, false).status, 400);   // never a 2xx for a refusal
});

Deno.test("autoDelivered: failed calls and all-skipped alerts can be retried", () => {
  assert(autoDelivered({ severe: false, status: "Awaiting review", results: [{ ok: true }] }));
  assert(autoDelivered({ severe: true, status: "Auto-called", results: [{ ok: false }], called: { ok: true } }));
  assertFalse(autoDelivered({ severe: true, status: "Call failed", results: [{ ok: true }], called: { ok: false } }));
  assertFalse(autoDelivered({ severe: false, status: "Awaiting review", results: [{ ok: false }, { ok: false }] }));
  assertFalse(autoDelivered({ severe: false, status: "Awaiting review", results: [] }));
});

Deno.test("demoDirect: only a demo responder on a DEMO- camera", () => {
  assert(demoDirect("DEMO-1202-110920", { source: "demo" }));
  assertFalse(demoDirect("CAM-010", { source: "demo" }));            // a real crash never reaches a demo phone
  assertFalse(demoDirect("DEMO-1202-110920", { source: "osm" }));    // a demo run never reaches a real responder directly
  assertFalse(demoDirect("CAM-DEMO-1", { source: "demo" }));         // prefix only
  assertFalse(demoDirect(null, { source: "demo" }));
  assertFalse(demoDirect("DEMO-1", null));
});
