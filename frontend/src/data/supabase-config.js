/* Supabase connection for live sjroad_v2 data. Leave url empty to run on the local fixtures in mock-data.js.
   Use the project's anon / publishable key only (never the service_role key): it is visible to every browser.
   Tables and columns: see BACKEND_DATA_CONTRACT.md. The anon role needs SELECT policies on these tables. */
window.ACCISENSE_SUPABASE = {
  url: "https://ffaoqffqrydnyikjctph.supabase.co",
  anonKey: "sb_publishable_PKvqvrf8Flx1TC9HCbwU-A_ZZjv5-fW",   // publishable: safe in the browser, read-only by RLS
  snapshotBucket: "snapshots",   // public Storage bucket holding the alert snapshots
  clipBucket: "clips",           // public Storage bucket holding the 25 s alert video clips
  tables: { incidents: "incidents", cameras: "cameras", runs: "detection_runs", events: "detection_events" }
};
