"""upload_supabase.py - send detect_accidents.py output to Supabase, with a human connecting each alert to a camera.

    python upload_supabase.py                    # review every new alert in incidents/, pick its camera, upload
    python upload_supabase.py --folder runs_cam1 # another --incidents folder
    python upload_supabase.py --camera CAM-001   # every new alert came from this camera: no questions asked
    python upload_supabase.py --dry-run          # show what would be sent, send nothing
    python upload_supabase.py --backfill-clips   # add video clips to alerts already in Supabase that have none
    python upload_supabase.py --camera CAM-009 --folder incidents_live/CAM-009 --min-age 20
                                                 # live: the camera gateway app runs this every few seconds

Reads (all written by detect_accidents.py):
    incidents.jsonl + incidents_final.jsonl  -> table incidents   (one row per alert, final values merged in)
    <snapshot>.jpg                           -> Storage bucket snapshots
    <snapshot>.mp4 (25 s around the crash)   -> Storage bucket clips; cut from the source video when the detector
                                                saved none (older runs, --no-clips) and that video file is on this PC
    runs.jsonl                               -> table detection_runs
    events.jsonl                             -> table detection_events
Running it again is safe: alerts already in Supabase (same source + t_event) are skipped, and runs and events are
de-duplicated by unique constraints in the database.

Credentials: SUPABASE_URL and SUPABASE_SERVICE_KEY, from the environment or from a supabase.env file next to this
script (KEY=value lines). The service key can write to every table: keep it on this PC, never commit supabase.env,
never put it in the frontend. Find it in Supabase: Project Settings -> API Keys -> service_role / secret key.
Column meanings: BACKEND_DATA_CONTRACT.md in the frontend folder.
"""
import argparse
import shutil
import subprocess
import json
import os
import re
import struct
import sys
import time
from pathlib import Path
from urllib.parse import quote

import requests
import urllib3.connection
import urllib3.util.ssl_


def _small_tls_hello(*args, **kwargs):
    # OpenSSL 3.5 adds a post-quantum key share that makes the TLS hello span two packets; on this network that hello
    # to Supabase is dropped (handshake timeout / SSLEOFError) while X25519 alone connects in 0.2 s. Every HTTPS request
    # in this process (uploader, demo runner) offers X25519 only.
    ctx = _plain_context(*args, **kwargs)
    try:
        ctx.set_ecdh_curve("X25519")
    except (ValueError, AttributeError):
        pass
    return ctx


_plain_context = urllib3.util.ssl_.create_urllib3_context
urllib3.util.ssl_.create_urllib3_context = urllib3.connection.create_urllib3_context = _small_tls_hello

HERE = Path(__file__).resolve().parent
CLIP_PRE_S, CLIP_POST_S = 10.0, 15.0     # same window as detect_accidents.py
SEVERITY_UI = {"MINOR": "Low", "MODERATE": "Moderate", "SEVERE": "High", "CRITICAL": "High"}


def load_env():
    env_file = HERE / "supabase.env"
    if env_file.exists():
        for line in env_file.read_text(encoding="utf-8").splitlines():
            key, sep, value = line.partition("=")
            if sep and not line.lstrip().startswith("#"):
                os.environ.setdefault(key.strip(), value.strip().strip('"'))
    url, key = os.environ.get("SUPABASE_URL", "").rstrip("/"), os.environ.get("SUPABASE_SERVICE_KEY", "")
    if not url or not key:
        raise SystemExit("Set SUPABASE_URL and SUPABASE_SERVICE_KEY (environment or supabase.env next to this script).")
    return url, key


def read_jsonl(path):
    if not path.exists():
        return []
    rows = []
    for n, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if line.strip():
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError:
                print(f"  ! {path.name} line {n} is not valid JSON, skipped")
    return rows


def snapshot_stamp(name):
    """'20261127_105108_test_video_8_3.2s.jpg' -> ('2026-11-27', '10:51 AM'): when the detector raised the alert."""
    m = re.match(r"(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})", name or "")
    if not m:
        return None, None
    hour = int(m[4])
    return f"{m[1]}-{m[2]}-{m[3]}", f"{hour % 12 or 12:02d}:{m[5]} {'AM' if hour < 12 else 'PM'}"


def local_video(source):
    """The source video file on this PC, or None (camera streams, files that were moved)."""
    if not source or "://" in str(source) or str(source).isdigit():
        return None
    path = Path(str(source))
    for candidate in ([path] if path.is_absolute() else [HERE / path, Path.cwd() / path]):
        if candidate.is_file():
            return candidate
    return None


def cut_clip(video, t_event, out):
    """CLIP_PRE_S before to CLIP_POST_S after t_event from a video file -> browser-playable MP4. True on success."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        print("  ! ffmpeg not on PATH: no clip cut")
        return False
    start = max(0.0, float(t_event) - CLIP_PRE_S)
    cmd = [ffmpeg, "-y", "-loglevel", "error", "-ss", f"{start:.2f}", "-i", str(video), "-t", f"{float(t_event) + CLIP_POST_S - start:.2f}",
           "-vf", "scale='min(1280,iw)':-2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-pix_fmt", "yuv420p",
           "-an", "-movflags", "+faststart", str(out)]
    proc = subprocess.run(cmd, capture_output=True)
    if proc.returncode:
        print(f"  ! ffmpeg could not cut {video.name}: {proc.stderr.decode(errors='replace')[-200:]}")
    return proc.returncode == 0 and out.exists()


def find_clip(folder, alert):
    """The alert's clip: the one the detector saved, else one cut now from the source video, else None."""
    name = alert.get("clip") or (alert["snapshot"][:-4] + ".mp4" if alert.get("snapshot") else None)
    if not name:
        return None
    path = folder / name
    if path.exists():
        return path
    video = local_video(alert.get("source"))
    if video and cut_clip(video, alert["t_event"], path):
        print(f"  cut clip {path.name} from {video.name}")
        return path
    return None


def find_ai_clip(folder, alert, clip):
    """The AI-vision clip the detector saved next to the camera clip ('<name>_ai.mp4'), or None (older runs)."""
    name = alert.get("clip_ai") or (clip.name[:-4] + "_ai.mp4" if clip else None)
    path = folder / name if name else None
    return path if path and path.exists() else None


def source_key(source, t_event):
    return (str(source).replace("\\", "/"), round(float(t_event), 2))


def one_line(error, limit=200):
    """An error as one short line (Storage sometimes answers with a whole HTML page)."""
    return " ".join(str(error).split())[:limit]


def as_float4(x):
    """x as a Postgres real (float4) stores it. Until 20261201040434_t_event_double_precision.sql, incidents.t_event was
    real: a live camera's t_event (Unix time, ~1.8e9) was stored rounded to a multiple of 128 s."""
    return struct.unpack("f", struct.pack("f", float(x)))[0]


def from_float4_column(t):
    """True for a value read from a real column: Postgres prints a real as the shortest decimal that rounds back to it
    (1796085632 is sent as 1796085600). An exact double, like 1796085593.2, is not such a decimal."""
    v = as_float4(t)
    for digits in range(1, 10):
        shortest = float(f"{v:.{digits}g}")
        if as_float4(shortest) == v:
            return shortest == float(t)
    return float(t) == v


class Uploaded:
    """What is already in Supabase, to skip alerts uploaded before. An alert matches by its snapshot name (one per
    alert), by its exact source + t_event, or, for rows stored while t_event was real, by both values rounded to float4
    the same way. Without the float4 match every run took every alert in the folder for new and uploaded its files
    again: ~30-50 minutes before a new alert reached the dashboard."""

    def __init__(self, rows):
        self.snapshots, self.exact, self.rounded = set(), set(), set()
        for r in rows:
            if r.get("footage_ref"):
                self.snapshots.add(str(r["footage_ref"]).replace("\\", "/").split("/")[-1])
            if r.get("source") is None or r.get("t_event") is None:
                continue
            t = float(r["t_event"])
            self.exact.add(source_key(r["source"], t))
            if from_float4_column(t):                 # stored while t_event was real: compare float4 with float4
                self.rounded.add(source_key(r["source"], as_float4(t)))

    def has(self, alert):
        if alert.get("snapshot") and str(alert["snapshot"]).split("/")[-1] in self.snapshots:
            return True
        return (source_key(alert["source"], alert["t_event"]) in self.exact
                or source_key(alert["source"], as_float4(alert["t_event"])) in self.rounded)

    def add(self, alert):
        self.exact.add(source_key(alert["source"], alert["t_event"]))
        if alert.get("snapshot"):
            self.snapshots.add(str(alert["snapshot"]).split("/")[-1])


def incident_row(alert, final, camera, incident_id):
    """One incidents row (columns: BACKEND_DATA_CONTRACT.md). final = the incidents_final.jsonl line, or {}."""
    date, time_ = snapshot_stamp(alert.get("snapshot"))
    detector_sev = final.get("final_severity") or alert.get("severity")
    return dict(
        id=incident_id, date=date, time=time_,
        severity=SEVERITY_UI.get(str(detector_sev).upper(), "Low"),
        type=alert.get("type"), description="; ".join(alert.get("reasons") or []),
        camera_id=camera["id"], location=camera.get("location"), location_description=camera.get("location_description"),
        x=camera.get("x"), y=camera.get("y"),
        footage_ref=f"snapshots/{alert['snapshot']}" if alert.get("snapshot") else None,
        confidence=alert.get("confidence"), medical=alert.get("medical"), medical_why=alert.get("medical_why"),
        detector_severity=alert.get("severity"), impact=alert.get("impact"), vehicles=alert.get("vehicles"), box=alert.get("box"),
        sound_db=alert.get("sound_db"), degraded=alert.get("degraded"), source=source_key(alert["source"], 0)[0],
        t_event=alert.get("t_event"), reasons=alert.get("reasons"), kind=alert.get("kind"), vru=alert.get("vru"),
        evidence=alert.get("evidence"),
        final_severity=final.get("final_severity"), final_medical=final.get("final_medical"),
        final_medical_why=final.get("final_medical_why"), final_confidence=final.get("final_confidence"),
        visible_damage=final.get("visible_damage"), impact_level=final.get("impact_level"),
        vehicles_involved=final.get("vehicles_involved"), debris=final.get("debris"))


RUN_COLUMNS = ("source", "finished", "frames", "video_seconds", "avg_vehicles_per_frame", "max_vehicles_per_frame",
               "frames_no_vehicle", "tracks_created", "relinks", "track_resets", "shake_frames", "low_light_frames",
               "low_visibility_frames", "scene_cuts", "touching_frames", "best_pair_score", "candidates", "verified",
               "rejected", "solo", "damage_model_hits", "alerts", "hints")


class Supabase:
    def __init__(self, url, key, dry_run):
        self.url, self.dry_run = url, dry_run
        self.s = requests.Session()
        self.s.headers["apikey"] = key
        if key.startswith("eyJ"):                      # legacy JWT keys also go in Authorization; sb_secret_ keys must not
            self.s.headers["Authorization"] = f"Bearer {key}"

    def get(self, table, query):
        r = self.s.get(f"{self.url}/rest/v1/{table}?{query}", timeout=30)
        r.raise_for_status()
        return r.json()

    def insert(self, table, rows, on_conflict):
        """Insert, skipping rows that hit the unique constraint (re-runs are harmless). Returns rows actually added."""
        if not rows or self.dry_run:
            return rows if self.dry_run else []
        r = self.s.post(f"{self.url}/rest/v1/{table}?on_conflict={on_conflict}", json=rows, timeout=60,
                        headers={"Prefer": "resolution=ignore-duplicates,return=representation"})
        if not r.ok:
            raise SystemExit(f"{table}: HTTP {r.status_code} {r.text}")
        return r.json()

    def retry(self, send):
        """One more try on a dropped connection (an idle keep-alive closed by the server during a long render)."""
        try:
            return send()
        except requests.ConnectionError:
            self.s.close()
            return send()

    def upload_file(self, bucket, path, content_type):
        if self.dry_run:
            return
        def send():
            with open(path, "rb") as fh:
                return self.s.post(f"{self.url}/storage/v1/object/{bucket}/{quote(path.name)}", data=fh, timeout=600,
                                   headers={"Content-Type": content_type, "x-upsert": "true"})
        r = self.retry(send)
        if r.status_code >= 500:                          # 502/520/...: usually gone a moment later
            time.sleep(2)
            r = self.retry(send)
        if not r.ok:
            raise SystemExit(f"{bucket}/{path.name}: HTTP {r.status_code} {r.text}")

    def update(self, table, match, values):
        if self.dry_run:
            return
        r = self.retry(lambda: self.s.patch(f"{self.url}/rest/v1/{table}?{match}", json=values, timeout=30))
        if not r.ok:
            raise SystemExit(f"{table}: HTTP {r.status_code} {r.text}")


def next_ids(db, date, cache):
    """INC-YYYYMMDD-NNN, continuing after the highest number already in Supabase for that day."""
    if date not in cache:
        day = date.replace("-", "")
        ids = [row["id"] for row in db.get("incidents", f"select=id&id=like.INC-{day}-*")]
        cache[date] = max([int(i.rsplit("-", 1)[1]) for i in ids if i.rsplit("-", 1)[1].isdigit()] + [0])
    cache[date] += 1
    return f"INC-{date.replace('-', '')}-{cache[date]:03d}"


def ask_camera(alert, cameras, last):
    print(f"\n  ALERT  {alert.get('type')}  |  severity {alert.get('severity')}  |  medical {alert.get('medical')}  "
          f"·  confidence {alert.get('confidence')}")
    print(f"         source {alert.get('source')} at {alert.get('t_event')} s  |  snapshot {alert.get('snapshot')}")
    print("         why: " + "; ".join(alert.get("reasons") or []))
    for n, cam in enumerate(cameras, 1):
        print(f"    {n}. {cam['id']}  {cam['name']} ({cam.get('location') or 'no location'})")
    while True:
        hint = f" [Enter = {last['id']}]" if last else ""
        answer = input(f"  Which camera recorded this? number or ID{hint}, s = skip, q = stop: ").strip()
        if answer == "" and last:
            return last
        if answer.lower() in ("s", "q"):
            return answer.lower()
        by_id = {c["id"].lower(): c for c in cameras}
        if answer.lower() in by_id:
            return by_id[answer.lower()]
        if answer.isdigit() and 1 <= int(answer) <= len(cameras):
            return cameras[int(answer) - 1]
        print("  not a camera from the list")


def backfill_clips(db, folder, max_seconds=0):
    rows = db.get("incidents", "select=id,source,t_event,footage_ref&clip_ref=is.null&source=not.is.null&archived_at=is.null&order=created_at.desc")
    # only this folder's alerts (a live scanner's clip is written ~15 s after its alert was uploaded)
    mine = {source_key(a["source"], 0)[0] for a in read_jsonl(folder / "incidents.jsonl") if "source" in a}
    if mine:
        rows = [r for r in rows if source_key(r["source"], 0)[0] in mine]
    done, deadline = 0, (time.monotonic() + max_seconds if max_seconds else None)
    for row in rows:                                      # newest first; the rest in the next run when time is up
        if deadline is not None and time.monotonic() > deadline:
            print(f"  (time limit reached: the other clips go up in the next run)")
            break
        snapshot = (row.get("footage_ref") or "").split("/")[-1]
        alert = dict(source=row["source"], t_event=row["t_event"], snapshot=snapshot or f"{row['id']}.jpg")
        clip = find_clip(folder, alert)
        if not clip:
            print(f"  {row['id']}: no clip (source {row['source']} not on this PC)")
            continue
        db.upload_file("clips", clip, "video/mp4")
        change = {"clip_ref": f"clips/{clip.name}"}
        ai = find_ai_clip(folder, alert, clip)
        if ai:
            db.upload_file("clips", ai, "video/mp4")
            change["clip_ai_ref"] = f"clips/{ai.name}"
        db.update("incidents", f"id=eq.{quote(row['id'])}", change)
        print(f"  {row['id']}: clip {clip.name} ({clip.stat().st_size / 1e6:.1f} MB)")
        done += 1
    print(f"\n{'[dry run] ' if db.dry_run else ''}clips added to {done} of {len(rows)} incidents without one")


def ai_full_video(video, cache):
    """The whole source video as the detector sees it (boxes, labels, banner), rendered once per video into cache.
    Runs detect_accidents.py headless on the file; None if that fails."""
    out = cache / f"{video.stem}_ai_full.mp4"
    if out.exists():
        return out
    cache.mkdir(parents=True, exist_ok=True)
    print(f"  rendering the AI view of {video.name} (runs the detector once over the whole video)...", flush=True)
    cmd = [sys.executable, str(HERE / "detect_accidents.py"), str(video), "--no-show", "--no-sound", "--no-clips",
           "--incidents", str(cache / "runs"), "--save", str(out)]
    proc = subprocess.run(cmd, capture_output=True, cwd=HERE)
    if proc.returncode or not out.exists():
        print(f"  ! the detector could not render {video.name}: {proc.stderr.decode(errors='replace')[-300:]}")
        return None
    return out


def backfill_ai_clips(db, folder):
    """Incidents that have a camera clip but no AI-vision clip: cut the same window from the AI view of their
    source video, upload it and set clip_ai_ref. Needs the source videos on this PC."""
    rows = db.get("incidents", "select=id,source,t_event,clip_ref&clip_ai_ref=is.null&clip_ref=not.is.null&source=not.is.null&archived_at=is.null&order=id.asc")
    cache, done, rendered = folder / "ai_full", 0, {}
    for row in rows:
        video = local_video(row["source"])
        if not video:
            print(f"  {row['id']}: source {row['source']} is not on this PC")
            continue
        if video not in rendered:
            rendered[video] = ai_full_video(video, cache)
        if not rendered[video]:
            continue
        out = folder / ai_clip_name(row["clip_ref"].split("/")[-1])
        if not out.exists() and not cut_clip(rendered[video], row["t_event"], out):
            continue
        db.upload_file("clips", out, "video/mp4")
        db.update("incidents", f"id=eq.{quote(row['id'])}", {"clip_ai_ref": f"clips/{out.name}"})
        print(f"  {row['id']}: AI clip {out.name} ({out.stat().st_size / 1e6:.1f} MB)")
        done += 1
    print(f"\n{'[dry run] ' if db.dry_run else ''}AI-vision clips added to {done} of {len(rows)} incidents without one")


def ai_clip_name(name):
    """'x.mp4' -> 'x_ai.mp4', the name detect_accidents.py gives the AI-vision clip."""
    return name[:-4] + "_ai.mp4"


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--folder", default="incidents", help="the --incidents folder detect_accidents.py wrote to")
    ap.add_argument("--camera", help="camera ID for every new alert (skips the questions)")
    ap.add_argument("--dry-run", action="store_true", help="print what would be uploaded, send nothing")
    ap.add_argument("--min-age", type=float, default=0,
                    help="live use: wait up to this many seconds for an alert's final values before uploading it")
    ap.add_argument("--max-seconds", type=float, default=None,
                    help="stop after this many seconds and leave the rest for the next run (0 = no limit). Default: "
                         "30 with --min-age or --backfill-clips (the gateway runs those every 10 s), else no limit")
    ap.add_argument("--backfill-clips", action="store_true",
                    help="only add clips to incidents already in Supabase without one (cut from their source videos)")
    ap.add_argument("--backfill-ai-clips", action="store_true",
                    help="only add AI-vision clips (the detector's boxes drawn on) to incidents without one, from their source videos")
    args = ap.parse_args()
    folder = Path(args.folder)
    if not folder.is_absolute():
        folder = (Path.cwd() / folder) if (Path.cwd() / folder).exists() else HERE / folder
    if not folder.exists():
        raise SystemExit(f"No such folder: {folder}")

    if args.max_seconds is None:
        args.max_seconds = 30 if (args.min_age or args.backfill_clips) else 0
    db = Supabase(*load_env(), args.dry_run)
    if args.backfill_clips:
        return backfill_clips(db, folder, args.max_seconds)
    if args.backfill_ai_clips:
        return backfill_ai_clips(db, folder)
    cameras = db.get("cameras", "select=*&order=id.asc")
    if not cameras:
        raise SystemExit("The cameras table is empty: add the cameras in Supabase first.")
    fixed = None
    if args.camera:
        fixed = next((c for c in cameras if c["id"].lower() == args.camera.lower()), None)
        if not fixed:
            raise SystemExit(f"--camera {args.camera} is not in the cameras table: {', '.join(c['id'] for c in cameras)}")

    alerts = read_jsonl(folder / "incidents.jsonl")
    finals = {f["snapshot"]: f for f in read_jsonl(folder / "incidents_final.jsonl") if f.get("snapshot")}
    have = Uploaded(db.get("incidents", "select=source,t_event,footage_ref&source=not.is.null"))
    added, skipped, failed, id_cache, last = 0, 0, 0, {}, None
    # Live: newest alert first, and the incident row goes in as soon as its photo is up; clips follow in a second pass.
    # The run stops after --max-seconds and the rest waits for the next run (10 s later, newest first again), so a new
    # crash never queues behind older work: before, one run re-sent every alert's files and took 10-50 minutes.
    deadline = time.monotonic() + args.max_seconds if args.max_seconds else None
    out_of_time = lambda: deadline is not None and time.monotonic() > deadline
    inserted = []                                         # (alert, row) whose clips still have to go up
    pending = [a for a in alerts if a.get("severity") != "NONE" and "source" in a and "t_event" in a]
    for n, alert in enumerate(reversed(pending)):
        if have.has(alert):                               # already uploaded, or the same clip run twice
            continue
        snap_file = folder / alert["snapshot"] if alert.get("snapshot") else None
        if (args.min_age and alert.get("snapshot") not in finals and snap_file and snap_file.exists()
                and time.time() - snap_file.stat().st_mtime < args.min_age):
            continue                                      # live: its final values are still coming
        if out_of_time():
            left = sum(1 for a in list(reversed(pending))[n:] if not have.has(a))
            print(f"  (time limit reached: {left} older alert(s) go up in the next run)")
            break
        have.add(alert)
        camera = fixed or ask_camera(alert, cameras, last)
        if camera == "q":
            break
        if camera == "s":
            skipped += 1
            continue
        last = camera
        final = finals.get(alert.get("snapshot"), {})
        if not final:
            print("  (no incidents_final.jsonl line for this alert: alert-time severity and confidence are used)")
        date, _ = snapshot_stamp(alert.get("snapshot"))
        row = incident_row(alert, final, camera, next_ids(db, date, id_cache) if date and not args.dry_run else "INC-DRY-RUN")
        # One alert failing (a dropped connection, a 5xx from Storage) must not stop the others: before, one failed
        # upload ended the run and every later alert waited for a run that got through.
        snap = folder / alert["snapshot"] if alert.get("snapshot") else None
        try:
            if snap and snap.exists():
                db.upload_file("snapshots", snap, "image/jpeg")
            elif snap:
                print(f"  ! snapshot {snap.name} not found: row uploaded without an image")
                row["footage_ref"] = None
        except (SystemExit, requests.RequestException) as error:
            print(f"  ! {alert.get('snapshot')}: snapshot upload failed, tried again next run: {one_line(error)}")
            failed += 1
            continue
        if db.dry_run:
            print("  would insert:", json.dumps(row)[:300], "...")
        else:
            try:
                if not db.insert("incidents", [row], "source,t_event"):
                    continue                              # already there (another run got it first)
                print(f"  uploaded {row['id']}  {row['severity']}  {camera['id']}")
            except (SystemExit, requests.RequestException) as error:
                print(f"  ! {row['id']}: insert failed, tried again next run: {one_line(error)}")
                failed += 1
                continue
        inserted.append((alert, row))
        added += 1

    # second pass: the clips of the alerts just uploaded, newest first, while there is time (--backfill-clips adds
    # the rest, and the clips a live scanner writes only ~15 s after its alert)
    for alert, row in inserted:
        if out_of_time():
            break
        clip = find_clip(folder, alert)
        if not clip:
            continue
        try:
            db.upload_file("clips", clip, "video/mp4")
            change = {"clip_ref": f"clips/{clip.name}"}
            ai = find_ai_clip(folder, alert, clip)
            if ai:
                db.upload_file("clips", ai, "video/mp4")
                change["clip_ai_ref"] = f"clips/{ai.name}"
            db.update("incidents", f"id=eq.{quote(row['id'])}", change)
        except (SystemExit, requests.RequestException) as error:
            print(f"  ! {clip.name}: clip upload failed, added later: {one_line(error)}")

    runs = [{k: r.get(k) for k in RUN_COLUMNS} | {"source": source_key(r.get("source", ""), 0)[0]} for r in read_jsonl(folder / "runs.jsonl")]
    events = [{"source": source_key(e.get("source", ""), 0)[0], "event": e.get("event"), "t": e.get("t"), "detail": e.get("detail")}
              for e in read_jsonl(folder / "events.jsonl")]
    new_runs = db.insert("detection_runs", runs, "source,finished")
    new_events = db.insert("detection_events", events, "source,event,t,detail")
    # no "failed" / "Error" / "!" here unless something did fail: the gateway copies such lines into its log, and it
    # runs this every ~10 s (a failed alert already printed its own "!" line)
    retry = f", {failed} to send again next run" if failed else ""
    print(f"\n{'[dry run] ' if args.dry_run else ''}incidents: {added} uploaded, {skipped} skipped{retry} | "
          f"detection runs: {len(new_runs)} new | detector notes: {len(new_events)} new")


if __name__ == "__main__":
    try:
        main()
    except (KeyboardInterrupt, EOFError):
        sys.exit("\nstopped")
    except requests.RequestException as error:
        sys.exit(f"Supabase request failed: {error}")
