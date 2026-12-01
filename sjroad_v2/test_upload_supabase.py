"""Tests for upload_supabase.py's "already uploaded?" check (no network, no Supabase).

    python test_upload_supabase.py

While incidents.t_event was a real (float4) column, a live camera's t_event (Unix time, ~1.8e9) was stored rounded to
a multiple of 128 s and printed back as its shortest decimal, so the exact local value never matched: every run took
every alert in the folder for new and uploaded its files again (alerts reached the dashboard 30-50 minutes late).
"""
from upload_supabase import Uploaded, as_float4, from_float4_column

SRC = "rtsp://127.0.0.1:8554/CAM-010-d5237c50458c?run=1796079865"
failures = []


def check(name, ok):
    print(f"{'ok  ' if ok else 'FAIL'} {name}")
    if not ok:
        failures.append(name)


# real values from the live table: detected at ...593.2 / ...167.3, stored as 1796085632 / 1796085120
check("float4 rounds a live t_event to a multiple of 128", as_float4(1796085593.2) == 1796085632.0 and as_float4(1796085167.3) == 1796085120.0)
check("a value printed from a real column is recognised", from_float4_column(1796085600.0))   # how PostgREST sends 1796085632
check("an exact double is not taken for a real", not from_float4_column(1796085593.2))
check("small file-video times are harmless either way", from_float4_column(3.2) in (True, False))

old = Uploaded([{"source": SRC, "t_event": 1796085600.0, "footage_ref": "snapshots/20261201_083954_x_1796085593.2s.jpg"}])
check("old row: the same alert is found by its snapshot name",
      old.has({"source": SRC, "t_event": 1796085593.2, "snapshot": "20261201_083954_x_1796085593.2s.jpg"}))
check("old row: found by float4 match even without the snapshot (the bug: this was never found)",
      old.has({"source": SRC, "t_event": 1796085593.2, "snapshot": "renamed.jpg"}))
check("old row: another camera run is not matched", not old.has({"source": SRC.replace("1796079865", "1796093603"), "t_event": 1796085593.2, "snapshot": "y.jpg"}))
check("old row: an alert 3 minutes later is new", not old.has({"source": SRC, "t_event": 1796085773.0, "snapshot": "z.jpg"}))

# after the migration t_event is double precision: two distinct alerts inside one 128 s window must stay distinct
new = Uploaded([{"source": SRC, "t_event": 1796085593.2, "footage_ref": "snapshots/a_1796085593.2s.jpg"}])
check("new row: the same alert is found (exact)", new.has({"source": SRC, "t_event": 1796085593.2, "snapshot": "other.jpg"}))
check("new row: a different alert 57 s later (same float4 value) is NOT merged",
      as_float4(1796085650.1) == as_float4(1796085593.2) and not new.has({"source": SRC, "t_event": 1796085650.1, "snapshot": "b_1796085650.1s.jpg"}))

run = Uploaded([])
alert = {"source": SRC, "t_event": 1796090000.5, "snapshot": "c.jpg"}
check("nothing uploaded yet: new", not run.has(alert))
run.add(alert)
check("the same alert twice in one run is uploaded once", run.has(dict(alert)))
check("a row without footage_ref or t_event does not break the check", not Uploaded([{"source": SRC, "t_event": None, "footage_ref": None}]).has(alert))

# ---- the whole run (main) against a fake Supabase: one failed upload must not stop the others ----
import contextlib, io, json, sys, tempfile, time
from pathlib import Path
import upload_supabase as u


class FakeSupabase:
    """Keeps incidents in memory; Storage answers 520 for the file names in fail_files."""
    rows, fail_files, uploaded_files, events, delay = [], set(), [], [], 0.0

    def __init__(self, url, key, dry_run=False):
        self.dry_run = False

    def get(self, table, query):
        if table == "cameras":
            return [{"id": "CAM-T", "name": "test", "location": "x"}]
        return [dict(r) for r in FakeSupabase.rows] if table == "incidents" else []

    def upload_file(self, bucket, path, content_type):
        if path.name in FakeSupabase.fail_files:
            raise SystemExit(f"{bucket}/{path.name}: HTTP 520 <!DOCTYPE html>\n<html>Cloudflare</html>")
        time.sleep(FakeSupabase.delay)
        FakeSupabase.uploaded_files.append(path.name)
        FakeSupabase.events.append(("file", path.name))

    def insert(self, table, rows, on_conflict):
        if table == "incidents":
            FakeSupabase.rows.extend(rows)
            FakeSupabase.events.extend(("row", r["footage_ref"].split("/")[-1]) for r in rows)
        return rows

    def update(self, table, match, values):
        pass


def run_main(folder, *extra):
    sys.argv = ["upload_supabase.py", "--folder", str(folder), "--camera", "CAM-T", *extra]
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        u.main()
    return out.getvalue()


u.Supabase, u.load_env = FakeSupabase, lambda: ("https://example.invalid", "test")
with tempfile.TemporaryDirectory() as tmp:
    folder = Path(tmp)
    src = "rtsp://127.0.0.1:8554/CAM-T?run=1"
    alerts = [{"source": src, "t_event": 1796100000.0 + 90 * n, "severity": "SEVERE", "snapshot": f"20261201_10000{n}_CAM-T_{n}.jpg"} for n in range(3)]
    (folder / "incidents.jsonl").write_text("\n".join(json.dumps(a) for a in alerts) + "\n")
    for a in alerts:
        (folder / a["snapshot"]).write_bytes(b"jpg")
    (folder / (alerts[2]["snapshot"][:-4] + ".mp4")).write_bytes(b"mp4")          # alert 3 has a clip

    FakeSupabase.fail_files = {alerts[1]["snapshot"], alerts[2]["snapshot"][:-4] + ".mp4"}   # 520 on #2's photo, #3's clip
    first = run_main(folder)
    ids = [r["footage_ref"].split("/")[-1] for r in FakeSupabase.rows]
    check("run 1: a 520 on one photo does not stop the run (alerts 3 and 1 are in, newest first)", ids == [alerts[2]["snapshot"], alerts[0]["snapshot"]])
    check("run 1: the failure is reported on one line, counted", "snapshot upload failed" in first and "1 to send again next run" in first and "<html>" not in first.split("snapshot upload failed")[1].split("\n")[0][:5])
    check("run 1: a failed clip still lets the alert in, without a clip_ref", "clip_ref" not in FakeSupabase.rows[0] and "clip upload failed" in first)

    FakeSupabase.fail_files = set()
    second = run_main(folder)
    ids = [r["footage_ref"].split("/")[-1] for r in FakeSupabase.rows]
    check("run 2: the alert that failed is uploaded, the others are not sent again", ids == [alerts[2]["snapshot"], alerts[0]["snapshot"], alerts[1]["snapshot"]])
    third = run_main(folder)
    check("run 3: nothing left to send", len(FakeSupabase.rows) == 3 and "1 uploaded" not in third)
    # what the gateway would copy into its log from a quiet run (it keeps lines with "!", "failed" or "Error")
    noisy = [l for l in third.splitlines() if "!" in l or "failed" in l or "Error" in l]
    check("a quiet run prints nothing the gateway would log", not noisy)

# a backlog of 6 alerts, each photo taking 0.3 s, with a 1 s limit: the newest go first, the rest next run
with tempfile.TemporaryDirectory() as tmp:
    folder = Path(tmp)
    FakeSupabase.rows, FakeSupabase.fail_files, FakeSupabase.events, FakeSupabase.delay = [], set(), [], 0.3
    backlog = [{"source": "rtsp://x?run=2", "t_event": 1796200000.0 + 60 * n, "severity": "MODERATE", "snapshot": f"20261201_11{n:02d}00_CAM-T_{n}.jpg"} for n in range(6)]
    (folder / "incidents.jsonl").write_text("\n".join(json.dumps(a) for a in backlog) + "\n")
    for a in backlog:
        (folder / a["snapshot"]).write_bytes(b"jpg")
    newest_clip = backlog[-1]["snapshot"][:-4] + ".mp4"
    (folder / newest_clip).write_bytes(b"mp4")
    first = run_main(folder, "--max-seconds", "1")
    got = [r["footage_ref"].split("/")[-1] for r in FakeSupabase.rows]
    ev = FakeSupabase.events
    check("the newest alert's row goes in before any clip is uploaded", ("row", backlog[-1]["snapshot"]) in ev
          and (("file", newest_clip) not in ev or ev.index(("row", backlog[-1]["snapshot"])) < ev.index(("file", newest_clip))))
    check("rows for the newest alerts come before clip work", all(kind == "row" or name.endswith(".jpg") for kind, name in ev[:ev.index(("file", newest_clip))]) if ("file", newest_clip) in ev else True)
    check("time limit: the run stops early and says so", 2 <= len(got) < 6 and "time limit reached" in first)
    check("time limit: the newest alerts went first", got == [a["snapshot"] for a in reversed(backlog)][:len(got)])
    for _ in range(5):
        run_main(folder, "--max-seconds", "1")
    check("time limit: later runs finish the rest, each alert once", sorted(r["footage_ref"].split("/")[-1] for r in FakeSupabase.rows) == sorted(a["snapshot"] for a in backlog))
    FakeSupabase.delay = 0.0

print(f"\n{len(failures)} failed" if failures else "\nall passed")
raise SystemExit(1 if failures else 0)
