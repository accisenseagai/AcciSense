"""Demo runs from the dashboard (Settings > Hackathon > Run the AI on a video).

The dashboard uploads a clip to the public "demo" bucket, creates a temporary DEMO-... camera and queues a row in
demo_runs. This script, started by the camera gateway (or by hand: venv\\Scripts\\python demo_runner.py), claims the
run, plays the clip through detect_accidents.py at real time into incidents_live\\<camera>\\, and while it plays
publishes the AI view through this PC's MediaMTX so the dashboard can show it. Alerts become real incidents (the
alerts function treats DEMO- cameras as test mode). When the clip ends it uploads the last alerts and clips, then
switches the camera off. The incidents stay.

    python demo_runner.py            keep checking for queued runs
    python demo_runner.py --once     handle at most one run, then exit
"""
import argparse
import os
import secrets
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

import requests

from upload_supabase import HERE, Supabase, load_env, read_jsonl

POLL_S = 5
MAX_CLIP_BYTES = 200 * 1024 * 1024
MAX_RUN_S = 30 * 60
MEDIAMTX_API = "http://127.0.0.1:9997"
RTSP = "rtsp://127.0.0.1:8554"
PYTHON = sys.executable
START_TIMEOUT_S = 120      # the scanner loads its models in about 10 s (longer on the first run after a restart)
AI_VIEW_WAIT_S = 15        # how long to wait for MediaMTX to receive the first AI frames


def now():
    return datetime.now(timezone.utc).isoformat()


def log(text):
    print(f"[demo {datetime.now():%H:%M:%S}] {text}", flush=True)


def patch(db, table, match, values):
    r = db.s.patch(f"{db.url}/rest/v1/{table}?{match}", json=values, timeout=30, headers={"Prefer": "return=representation"})
    r.raise_for_status()
    return r.json()


def claim(db):
    """The oldest queued run, marked running by us (the status=eq.queued filter makes the claim atomic)."""
    for run in db.get("demo_runs", "select=*&status=eq.queued&order=created_at.asc&limit=1"):
        rows = patch(db, "demo_runs", f"id=eq.{run['id']}&status=eq.queued", {"status": "running", "started_at": now()})
        if rows:
            return rows[0]
    return None


def download(db, url, path):
    # only clips from this project's own demo bucket: the address comes from the dashboard
    if not url.startswith(f"{db.url}/storage/v1/object/public/demo/"):
        raise RuntimeError("the clip is not in this project's demo bucket")
    with requests.get(url, stream=True, timeout=60) as r:
        r.raise_for_status()
        size = 0
        with open(path, "wb") as fh:
            for chunk in r.iter_content(1 << 20):
                size += len(chunk)
                if size > MAX_CLIP_BYTES:
                    raise RuntimeError("the clip is larger than 200 MB")
                fh.write(chunk)


def ai_stream(db, cam):
    """A MediaMTX path the detector publishes its AI view to, and its public HLS address; (None, None) without a gateway."""
    try:
        # this PC's gateway (several can run; see gateway/gateway_id.txt), else the single-gateway address
        me = HERE / "gateway" / "gateway_id.txt"
        rows = db.get("gateways", f"select=url&id=eq.{quote(me.read_text().strip())}") if me.exists() else []
        gateway = ((rows[0] if rows else {}).get("url") or "").rstrip("/")
        if not gateway:
            rows = db.get("alert_settings", "select=stream_gateway_url&id=eq.1")
            gateway = ((rows[0] if rows else {}).get("stream_gateway_url") or "").rstrip("/")
        if not gateway:
            return None, None
        name = f"{cam}-{secrets.token_hex(6)}-ai"
        requests.post(f"{MEDIAMTX_API}/v3/config/paths/add/{quote(name)}", json={"source": "publisher"}, timeout=5).raise_for_status()
        return name, f"{gateway}/{name}/index.m3u8"
    except requests.RequestException as error:
        log(f"no live AI view ({error})")
        return None, None


def wait_ai_view(path):
    """Until MediaMTX has the first AI frames on the path, so the dashboard's AI view plays at once."""
    end = time.time() + AI_VIEW_WAIT_S
    while time.time() < end:
        try:
            if requests.get(f"{MEDIAMTX_API}/v3/paths/get/{quote(path)}", timeout=3).json().get("ready"):
                return True
        except (requests.RequestException, ValueError):
            pass
        time.sleep(0.5)
    log(f"{path}: the AI view is not on the gateway yet; showing the camera anyway")
    return False


def cancelled_now(db, rid):
    state = db.get("demo_runs", f"select=status&id=eq.{rid}")
    return bool(state) and state[0]["status"] == "cancelled"


def upload(folder, cam, *extra):
    out = subprocess.run([PYTHON, "upload_supabase.py", "--folder", str(folder), "--camera", cam, *extra],
                         cwd=HERE, capture_output=True, text=True, encoding="utf-8", errors="replace")
    for line in (out.stdout + out.stderr).splitlines():
        if line.strip():
            log(f"{cam}: {line.strip()}")


def handle(db, run):
    cam, rid = run["camera_id"], run["id"]
    folder = HERE / "incidents_live" / cam
    folder.mkdir(parents=True, exist_ok=True)
    video = HERE / "demo_runs" / f"{rid}.mp4"   # unique per run: uploads are matched by source + time
    video.parent.mkdir(exist_ok=True)
    path, ai_url = None, None
    status, message = "failed", ""
    try:
        # The camera stays "starting" (no video on the dashboard) until the scanner has loaded its models and is
        # sending its AI view: the clip and the AI view then start together, and the AI view never shows as unreachable.
        db.update("cameras", f"id=eq.{quote(cam)}", {"status": "maintenance", "stream_url": None, "stream_ai_url": None})
        patch(db, "demo_runs", f"id=eq.{rid}", {"message": "Starting the AI scanner"})
        log(f"{cam}: downloading {run['title']}")
        download(db, run["clip_url"], video)
        path, ai_url = ai_stream(db, cam)
        cmd = [PYTHON, "-u", "detect_accidents.py", str(video.relative_to(HERE)), "--no-show", "--speed", "1", "--no-sound",
               "--incidents", str(folder)] + (["--publish", f"{RTSP}/{path}"] if path else [])
        ready_line = "publishing the AI view live" if path else "ready - starting video"
        with open(folder / "detector.log", "a", encoding="utf-8") as out:
            child = subprocess.Popen(cmd, cwd=HERE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                     text=True, encoding="utf-8", errors="replace", bufsize=1,
                                     env={**os.environ, "PYTHONIOENCODING": "utf-8"})
            ready = threading.Event()

            def copy_log():
                for line in child.stdout:
                    out.write(line)
                    out.flush()
                    if ready_line in line:
                        ready.set()
            copier = threading.Thread(target=copy_log, daemon=True)
            copier.start()
            log(f"{cam}: starting the AI scanner")
            started = time.time()
            while not ready.wait(1):
                if child.poll() is not None or time.time() - started > START_TIMEOUT_S or cancelled_now(db, rid):
                    break
            if ready.is_set():
                if path:
                    wait_ai_view(path)
                db.update("cameras", f"id=eq.{quote(cam)}", {"status": "live", "stream_url": run["clip_url"], "stream_ai_url": ai_url})
                patch(db, "demo_runs", f"id=eq.{rid}", {"message": ""})
                log(f"{cam}: scanning (started in {time.time() - started:.0f} s)")
            elif child.poll() is None and not cancelled_now(db, rid):
                child.kill()
                raise RuntimeError(f"the AI scanner did not start within {START_TIMEOUT_S} s: see incidents_live\\{cam}\\detector.log")
            started = time.time()
            cancelled = cancelled_now(db, rid)
            if cancelled:
                child.kill()
            while child.poll() is None:
                time.sleep(POLL_S)
                upload(folder, cam, "--min-age", "20")   # alerts reach the dashboard while the clip still plays
                cancelled = cancelled_now(db, rid)
                if cancelled or time.time() - started > MAX_RUN_S:
                    child.kill()
                    break
            child.wait()
            copier.join(10)   # the last lines reach detector.log before it closes
        upload(folder, cam, "--min-age", "0")
        upload(folder, cam, "--backfill-clips")
        alerts = sum(1 for a in read_jsonl(folder / "incidents.jsonl") if Path(str(a.get("source", ""))).name == video.name)
        if cancelled:
            status, message = "cancelled", "Stopped from the dashboard"
        elif child.returncode:
            message = f"The detector stopped with code {child.returncode}: see incidents_live\\{cam}\\detector.log"
        else:
            status, message = "done", f"{alerts} alert{'s' if alerts != 1 else ''} found"
        return alerts
    except Exception as error:   # any failure still ends the run and switches the camera off
        message = str(error)[:300]
        return None
    finally:
        db.update("cameras", f"id=eq.{quote(cam)}", {"status": "offline", "stream_url": None, "stream_ai_url": None})
        if path:
            try:
                requests.delete(f"{MEDIAMTX_API}/v3/config/paths/delete/{quote(path)}", timeout=5)
            except requests.RequestException:
                pass
        final = {"finished_at": now(), "message": message}
        if status != "cancelled":   # a cancelled row stays cancelled (the dashboard may only set that)
            final["status"] = status
        patch(db, "demo_runs", f"id=eq.{rid}", final)
        log(f"{cam}: {status}: {message}")
        video.unlink(missing_ok=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--once", action="store_true", help="handle at most one queued run, then exit")
    args = ap.parse_args()
    url, key = load_env()
    db = Supabase(url, key, dry_run=False)
    log("waiting for demo runs from the dashboard")
    while True:
        try:
            run = claim(db)
            if run:
                handle(db, run)
            elif args.once:
                return
        except requests.RequestException as error:
            log(f"Supabase: {error}")
        if args.once:
            return
        time.sleep(POLL_S)


if __name__ == "__main__":
    main()
