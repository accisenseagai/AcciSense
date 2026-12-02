// Small, dependency-free helpers for the alerts function's dispatch path, kept apart so they can be unit-tested
// (dispatch_test.ts). The decisions themselves (duplicates, rate limits, responder checks) are made in the database
// by public.claim_dispatch().

const encoder = new TextEncoder();

// Compares two secrets in constant time: both are hashed first, so neither the length nor the first differing
// character changes how long the comparison takes.
export async function safeEqual(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([given, expected].map(async (s) => new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(s)))));
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// Test incidents (Settings > Hackathon) and crashes on temporary DEMO- cameras only ever reach the test numbers.
export function forcedTestMode(incident: { is_test?: unknown; camera_id?: unknown }): boolean {
  return incident.is_test === true || String(incident.camera_id ?? "").startsWith("DEMO-");
}

// Hackathon demo phones (responders with source "demo") are texted and called on their own number, not redirected to
// the test numbers, but only for a crash on a DEMO- camera. nearest_responders already keeps them apart; this is
// checked again here so a real incident can never reach a demo phone, whatever the database returns.
export function demoDirect(cameraId: unknown, responder: { source?: unknown } | null | undefined): boolean {
  return String(cameraId ?? "").startsWith("DEMO-") && responder?.source === "demo";
}

// A request_key from the dashboard: one per confirmed click. Anything else is ignored (treated as no key).
export function requestKey(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9-]{8,100}$/.test(value) ? value : null;
}

export type Claim = { ok: boolean; status: string; reason?: string | null; http?: number; dispatch_id?: number; force_test?: boolean; test_mode?: boolean };

// What to answer when claim_dispatch refused a request. The trigger asking twice is not an error.
export function refusal(claim: Claim, fromTrigger: boolean): { status: number; body: Record<string, unknown> } {
  if (fromTrigger && claim.status === "duplicate") return { status: 200, body: { ok: true, skipped: claim.reason ?? "already alerted" } };
  const status = [400, 404, 409, 429].includes(Number(claim.http)) ? Number(claim.http) : 400;
  return { status, body: { ok: false, status: claim.status, error: claim.reason ?? "not allowed" } };
}

// Whether an automatic alert reached anyone: a failed one may be retried from the dashboard.
export function autoDelivered(result: { severe: boolean; status: string; results: { ok?: boolean }[]; called?: { ok?: boolean } | null }): boolean {
  if (result.severe && result.status === "Call failed") return false;
  return result.results.some((r) => r.ok) || Boolean(result.called?.ok);
}
