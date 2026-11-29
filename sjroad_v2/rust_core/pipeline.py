"""The whole scanner with the Rust core (side project: the gateway still runs one detect_accidents.py per camera).

    venv\\Scripts\\python rust_core\\pipeline.py CAM-001=rtsp://... CAM-002=rtsp://...
    venv\\Scripts\\python rust_core\\pipeline.py CAM-T1=test_videos\\test_video_6.mp4 --seconds 30     (files play at real time)
    ... --upload       also send alerts to the dashboard with the Rust uploader (accisense-upload), like the gateway does

What runs where:
    Rust    accisense_core.StreamManager   every camera in one process, newest frame only, reconnects (lib.rs)
            accisense_core.AccidentEngine  the crash rules, severity, triage: identical alerts to the Python engine
                                           on all labelled clips (parity.py) (engine.rs)
            accisense-upload               alerts -> Supabase rows, snapshots, clips (uploader/)
    Python  YOLO (vehicles) and the damage model, each ONCE per batch for all cameras; one ByteTrack tracker and one
            SceneMonitor (OpenCV image checks) per camera; snapshots, clips and the .jsonl files are written by the same
            functions as detect_accidents.py, so the uploader cannot tell the difference.

Output: incidents_rust/<camera>/ (incidents.jsonl, incidents_final.jsonl, events.jsonl, runs.jsonl, <snapshot>.jpg/.mp4).
Not here (yet): sound (the impact-bang bonus) and the live AI-view stream (--publish).
"""
import argparse
import json
import queue
import subprocess
import sys
import threading
import time
from pathlib import Path

import cv2
import numpy as np

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE))
import accisense_core  # noqa: E402
import detect_accidents as da  # noqa: E402
from ultralytics.trackers.byte_tracker import BYTETracker  # noqa: E402
from ultralytics.utils import IterableSimpleNamespace  # noqa: E402
from ultralytics.utils.checks import check_yaml  # noqa: E402

UPLOADER = HERE / "rust_core" / "uploader" / "target" / "release" / "accisense-upload.exe"


def load_yaml(path):
    try:
        from ultralytics.utils import YAML
        return YAML.load(path)
    except ImportError:
        from ultralytics.utils import yaml_load
        return yaml_load(path)


class Camera:
    """One camera's state: tracker, scene checks, Rust engine, clips, the alert being watched, run statistics."""

    def __init__(self, name, source, folder, names, clips):
        self.name, self.source, self.folder = name, source, folder
        self.tracker = BYTETracker(IterableSimpleNamespace(**load_yaml(check_yaml("bytetrack.yaml"))))
        self.monitor = da.SceneMonitor()
        level_of = {c: da.DAMAGE_LEVELS[n] for c, n in names.items() if n in da.DAMAGE_LEVELS}
        self.engine = accisense_core.AccidentEngine(level_of)
        if names.get(da.RIDER_CLS) != "person":
            self.engine.rider_cls = None
        self.engine.two_wheel = {c for c, n in names.items() if n in ("motorcycle", "bicycle")}
        self.engine.det_side = da.DET_SIDE
        self.clips = da.ClipRecorder() if clips else None
        self.clip_jobs = queue.Queue()
        if self.clips:
            self.clip_thread = threading.Thread(target=self._clip_worker, daemon=True)
            self.clip_thread.start()
        self.incident = None
        self.numbered = False
        self.src_name = da.clean_source(source)
        self.st = dict(frames=0, no_veh=0, veh_sum=0, veh_max=0, shake=0, dark=0, blur=0, touching=0, best=0.0, alerts=0, cuts=0, resets=0)


    def _clip_worker(self):
        """Runs ClipRecorder.add / .start in order, off the main loop (JPEG encoding was ~9% of it)."""
        while (job := self.clip_jobs.get()) is not None:
            job[0](*job[1:])

    def clip(self, *job):
        if self.clips:
            self.clip_jobs.put(job)

    def close_clips(self):
        if self.clips:
            self.clip_jobs.put(None)
            self.clip_thread.join()
            self.clips.close()


def track(cam, res, frame):
    """YOLO result -> this camera's tracker -> Nx7 (x1, y1, x2, y2, id, conf, cls) float32."""
    boxes = res.boxes.cpu().numpy()
    tracks = cam.tracker.update(boxes, frame) if len(boxes) else np.empty((0, 8))
    if len(tracks) == 0:
        return np.empty((0, 7), np.float32)
    return np.ascontiguousarray(tracks[:, :7], np.float32)


def handle_alerts(cam, found, ts, frame, sev_model, look):
    """detect_accidents.main's alert handling for one camera: debris bonus, snapshot + incidents.jsonl, clip, severity
    watch for INCIDENT_WATCH_S, incidents_final.jsonl."""
    eng, inc_dir = cam.engine, cam.folder
    for conf, ids, box, impact, info in found:
        cam.st["alerts"] += 1
        junk = eng.debris(tuple(box), info["t_event"])
        if junk is not None and junk >= da.DEBRIS_MIN:
            conf = min(1.0, conf + da.DEBRIS_BONUS)
            info["reasons"].append("debris on the road")
        da.save_final(inc_dir, cam.incident)
        cam.incident = dict(start=ts, ids=set(ids), box=box, impact=impact, shown=0, med=0, looks=[], dmg=0, by_dmg=False,
                            conf=conf, t_event=info["t_event"], debris=junk is not None and junk >= da.DEBRIS_MIN,
                            kind=info["kind"] + (" with a motorcycle or bicycle" if info["vru"] else ""), vru=info["vru"])
        level = eng.severity(dict(ids=list(ids), box=box, impact=impact), ts)[0]
        med, med_why = accisense_core.triage(info["kind"], info["vru"], level)
        cam.incident["snapshot"] = da.save_incident(inc_dir, cam.src_name, frame, conf, ids, box, impact, info,
                                                    clip=bool(cam.clips and cam.clips.enabled), type=cam.incident["kind"],
                                                    severity=da.SEVERITY_NAMES[level], medical=da.MEDICAL[med], medical_why=med_why, sound_db=None)
        cam.clip(cam.clips.start if cam.clips else None, info["t_event"], inc_dir / (cam.incident["snapshot"][:-4] + ".mp4"))
        print(f"[ALERT] {cam.name}: {cam.incident['kind']} at {info['t_event']:.1f}  confidence={conf:.2f}  "
              f"why: {'; '.join(info['reasons'])}", flush=True)
    inc = cam.incident
    if inc and not inc["debris"] and ts - inc["start"] <= da.DEBRIS_WAIT_S:
        if (eng.debris(tuple(inc["box"]), inc["t_event"]) or 0) >= da.DEBRIS_MIN:
            inc["debris"], inc["conf"] = True, min(1.0, inc["conf"] + da.DEBRIS_BONUS)
    if inc and ts - inc["start"] <= da.INCIDENT_WATCH_S:
        if sev_model and look:
            hit = max((b for b in da.damage_boxes(*sev_model, frame) if b[4] >= da.DAMAGE_CONF_MIN and da.overlap(b[:4], inc["box"])[0] >= 0.3),
                      key=lambda b: b[4], default=None)
            inc["looks"].append(hit[5] if hit else 0)
            seen = [lv for lv in inc["looks"] if lv]
            if len(seen) >= max(da.SEV_MIN_LOOKS, da.SEV_SHARE * len(inc["looks"])):
                inc["dmg"] = max(inc["dmg"], max(set(seen), key=seen.count))
        level, dmg, imp, n_veh = eng.severity(dict(ids=list(inc["ids"]), box=inc["box"], impact=inc["impact"], dmg=inc["dmg"]), ts)
        if bool(dmg) == inc["by_dmg"]:
            level = max(level, inc["shown"])
        inc["by_dmg"] = bool(dmg)
        if level != inc["shown"] or inc["shown"] == 0:
            inc["shown"] = level
        med, med_why = accisense_core.triage(inc["kind"].split(" with ")[0], inc["vru"], level)
        inc["med"] = med
        inc.update(dmg_seen=dmg, imp=imp, n_veh=max(n_veh, len(inc["ids"])), med_why=med_why)
    if inc and ts - inc["start"] > da.INCIDENT_WATCH_S:
        da.save_final(inc_dir, inc)


def upload_loop(cams, stop):
    """Like the gateway: every 10 s, the Rust uploader for each camera folder with alerts (+ clips that are ready)."""
    while not stop.wait(10):
        for cam in cams.values():
            if not (cam.folder / "incidents.jsonl").exists():
                continue
            for extra in (["--min-age", "20"], ["--backfill-clips"]):
                cmd = [str(UPLOADER), "--folder", str(cam.folder)] + (["--camera", cam.name] if extra[0] == "--min-age" else []) + extra
                out = subprocess.run(cmd, cwd=HERE, capture_output=True, text=True)
                for line in (out.stdout + out.stderr).splitlines():
                    if line.strip().startswith("uploaded") or "!" in line or "failed" in line:
                        print(f"[UPLOAD] {cam.name}: {line.strip()}", flush=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("sources", nargs="+", help="CAMERA-ID=rtsp://... or CAMERA-ID=video file")
    ap.add_argument("--seconds", type=float, default=0, help="stop after this long (0 = run until Ctrl+C)")
    ap.add_argument("--batch", type=int, default=8)
    ap.add_argument("--max-fps", type=float, default=0, help="frames per second per camera (0 = all the GPU can take)")
    ap.add_argument("--gather-ms", type=int, default=30, help="wait up to this long to fill a batch with every camera's frame")
    ap.add_argument("--size", default="1280x720")
    ap.add_argument("--folder", default="incidents_rust")
    ap.add_argument("--no-clips", action="store_true")
    ap.add_argument("--hwaccel", action="store_true", help="decode on the GPU (NVDEC)")
    ap.add_argument("--upload", action="store_true", help="send alerts to the dashboard with the Rust uploader")
    args = ap.parse_args()
    width, height = (int(v) for v in args.size.lower().split("x"))

    model, vopts = da.load_yolo(da.WEIGHTS, classes=da.CLASSES, conf=da.CONF, imgsz=da.IMGSZ)   # half precision on the GPU
    names = model.names
    scan = da.load_damage_model(da.SCAN_WEIGHTS, da.IMGSZ)
    sev_model = da.load_damage_model(da.SEV_WEIGHTS, da.IMGSZ) if Path(da.SEV_WEIGHTS).exists() else None
    blank = [np.zeros((height, width, 3), np.uint8)] * 2
    model.predict(blank, **vopts)                        # warm up before the cameras start
    if scan:
        scan[0].predict(blank, imgsz=da.IMGSZ, conf=da.DMG_SCAN_CONF, verbose=False)

    mgr, cams = accisense_core.StreamManager(), {}
    for src in args.sources:
        name, sep, url = src.partition("=")
        if not sep:
            raise SystemExit(f"give each source a camera id: CAM-001={src}")
        cams[name] = Camera(name, url, HERE / args.folder / name, names, not args.no_clips)
        mgr.add(name, url, width=width, height=height, hwaccel=args.hwaccel)
    stop = threading.Event()
    if args.upload:
        if not UPLOADER.exists():
            raise SystemExit(f"build the uploader first: cargo build --release in {UPLOADER.parents[2]}")
        threading.Thread(target=upload_loop, args=(cams, stop), daemon=True).start()

    print(f"{len(cams)} camera(s); YOLO {da.WEIGHTS} + damage model {da.SCAN_WEIGHTS if scan else 'none'}; Rust engine", flush=True)
    start, done = time.time(), 0
    try:
        while not args.seconds or time.time() - start < args.seconds:
            batch = mgr.next_batch(max_batch=args.batch, timeout_ms=200, max_fps=args.max_fps, gather_ms=args.gather_ms)
            if not batch:
                continue
            frames = [b[3] for b in batch]
            results = model.predict(frames, **vopts)
            per = []
            for (name, _seq, ts, frame), res in zip(batch, results):
                cam = cams[name]
                cam.clip(cam.clips.add if cam.clips else None, ts, frame)
                dets = track(cam, res, frame)
                cond = cam.monitor.update(frame)
                if cond.get("cut"):
                    cam.engine.scene_cut()
                    cam.st["cuts"] += 1
                eng = cam.engine
                found = list(eng.update(ts, dets, cond, da.small_gray(frame) if eng.view_due(ts) else None))
                vehicles = eng.dets
                if len(vehicles):
                    cam.numbered = True
                elif cam.numbered and eng.idle(ts):
                    cam.tracker.reset()
                    cam.numbered = False
                    cam.st["resets"] += 1
                look = not cond.get("shake") and eng.scan_due(ts)
                per.append((cam, ts, frame, cond, found, look, len(vehicles)))
            # the damage model: one call for every camera whose look is due and that sees vehicles
            due = [i for i, p in enumerate(per) if scan and p[5] and p[6]]
            if due:
                for i, r in zip(due, scan[0].predict([per[i][2] for i in due], **scan[1])):
                    data = r.boxes.data.cpu().numpy()
                    boxes = [(float(d[0]), float(d[1]), float(d[2]), float(d[3]), float(d[4]), scan[2][int(d[5])]) for d in data if int(d[5]) in scan[2]]
                    cam, ts = per[i][0], per[i][1]
                    per[i][4].extend(cam.engine.damage_scan(ts, boxes))
            for i, (cam, ts, frame, cond, found, look, n_veh) in enumerate(per):
                if scan and look and not n_veh:
                    found.extend(cam.engine.damage_scan(ts, []))
                st = cam.st
                st["frames"] += 1
                st["no_veh"] += n_veh == 0
                st["veh_sum"] += n_veh
                st["veh_max"] = max(st["veh_max"], n_veh)
                st["shake"] += bool(cond.get("shake"))
                st["dark"] += bool(cond.get("low_light"))
                st["blur"] += bool(cond.get("blurry"))
                for note in cam.engine.take_events():
                    m = da.EVENT_RE.match(note)
                    if m:
                        da.append_jsonl(cam.folder, "events.jsonl", dict(source=cam.src_name, event=m[1], t=float(m[2]), detail=m[3]))
                handle_alerts(cam, found, ts, frame, sev_model, look)
                done += 1
    except KeyboardInterrupt:
        pass
    elapsed = time.time() - start
    stats = mgr.stats()
    mgr.close()
    stop.set()
    for cam in cams.values():
        cam.close_clips()
        da.save_final(cam.folder, cam.incident)
        s = cam.engine.stats
        n = max(cam.st["frames"], 1)
        run = dict(frames=cam.st["frames"], video_seconds=None, avg_vehicles_per_frame=round(cam.st["veh_sum"] / n, 2),
                   max_vehicles_per_frame=cam.st["veh_max"], frames_no_vehicle=cam.st["no_veh"], tracks_created=s["ids"] + s["relinks"],
                   relinks=s["relinks"], track_resets=cam.st["resets"], shake_frames=cam.st["shake"], low_light_frames=cam.st["dark"],
                   low_visibility_frames=cam.st["blur"], scene_cuts=cam.st["cuts"], touching_frames=None, best_pair_score=None,
                   candidates=s["candidates"], verified=s["verified"], rejected=s["rejected"], solo=s["solo"],
                   damage_model_hits=s["damage"], alerts=cam.st["alerts"], hints=[])
        if cam.st["frames"]:
            da.append_jsonl(cam.folder, "runs.jsonl", dict(source=cam.src_name, finished=time.strftime("%Y-%m-%dT%H:%M:%S"), **run))
    print(json.dumps({"seconds": round(elapsed, 1), "frames_per_second_total": round(done / max(elapsed, 1e-6), 1),
                      "cameras": {n: {"fps": round(c.st["frames"] / max(elapsed, 1e-6), 1), "alerts": c.st["alerts"],
                                      "skipped": stats.get(n, {}).get("dropped")} for n, c in cams.items()}}, indent=2))


if __name__ == "__main__":
    main()
