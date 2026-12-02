"""evaluate.py - measure the accident logic on REAL clips: how many crashes it catches and how many false alarms it raises.

    python evaluate.py                     # every clip listed in labels.csv
    python evaluate.py --redetect          # ignore the cache (after changing --weights / --conf / --imgsz)

    python evaluate.py --why               # also print the engine's notes (verified / rejected / damage) per clip
    python evaluate.py --damage-weights "" # vehicle-motion logic only, without the trained damage model

labels.csv: one row per clip -> video,crash_s,crash_xy,type,note
    crash_s  = moment(s) of impact in seconds, ";"-separated if several; empty for a normal-traffic clip
    crash_xy = where in the picture (x:y in pixels), one per crash_s; optional, but without it an alert on the wrong
               vehicles at the right moment counts as a hit
    type     = vehicle (two or more vehicles touch: what the pair logic is built for) or single (rollover, pole, wall)
YOLO + ByteTrack run ONCE per clip and the tracks are cached in cache/, so re-tuning the engine settings in
detect_accidents.py and re-running this takes seconds instead of minutes.
A crash counts as caught if an alert's event time is within -1.0 .. +3.0 s of it AND the alert's box is at the labeled
spot (the damage model can only confirm a wreck once it has come to rest); any other alert is a false alarm.
"""
import argparse
import csv
from pathlib import Path

import numpy as np

import detect_accidents as da

EARLY_S, LATE_S = 1.0, 3.0


def matches(alert, crash):
    """alert = (event time, box); crash = (time, (x, y) or None)"""
    (t, (x1, y1, x2, y2)), (c, xy) = alert, crash
    pad = 0.5 * max(x2 - x1, y2 - y1)
    return c - EARLY_S <= t <= c + LATE_S and (xy is None or (x1 - pad <= xy[0] <= x2 + pad and y1 - pad <= xy[1] <= y2 + pad))


def detect(video, args, cache):
    """-> (fps, [per-frame Nx7 dets], [per-frame condition dicts]); cached on disk."""
    if cache.exists() and not args.redetect:
        z = np.load(cache, allow_pickle=True)
        return float(z["fps"]), list(z["dets"]), list(z["cond"])
    import cv2
    fps = cv2.VideoCapture(str(video)).get(cv2.CAP_PROP_FPS)
    fps = float(fps) if np.isfinite(fps) and 1.0 <= fps <= 240.0 else 25.0
    model, opts = da.load_yolo(args.weights, classes=da.CLASSES, conf=args.conf, imgsz=args.imgsz,
                               persist=True, tracker="bytetrack.yaml")
    monitor, dets, conds = da.SceneMonitor(), [], []
    for r in model.track(source=str(video), stream=True, **opts):
        ok = r.boxes is not None and r.boxes.id is not None
        dets.append(r.boxes.data.cpu().numpy() if ok else np.empty((0, 7), np.float32))
        conds.append(monitor.update(r.orig_img))
    cache.parent.mkdir(exist_ok=True)
    np.savez(cache, fps=fps, dets=np.array(dets, dtype=object), cond=np.array(conds, dtype=object))
    return fps, dets, conds


def scan(video, weights, args, cache):
    """-> [per-frame boxes] from one trained scan model (accident.pt / damage.pt); cached on disk.
    EVERY frame is scanned here so DMG_EVERY_S can be tuned afterwards without re-running the model."""
    if cache.exists() and not args.redetect:
        return [list(b) for b in np.load(cache, allow_pickle=True)["boxes"]]
    dmg = da.load_damage_model(str(weights), args.imgsz)
    if dmg is None:
        return [[] for _ in range(int(1e6))]
    import cv2
    cap, boxes = cv2.VideoCapture(str(video)), []
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        boxes.append(da.damage_boxes(*dmg, frame))
    cache.parent.mkdir(exist_ok=True)
    np.savez(cache, boxes=np.array(boxes + [None], dtype=object)[:-1])
    return boxes


def views(video, fps, cache):
    """-> {frame number: small_gray(frame)} for one frame per VIEW_EVERY_S (what the stranded check looks at); cached."""
    step = max(1, round(fps * da.VIEW_EVERY_S))
    if cache.exists():
        z = np.load(cache)
        return {int(k) * step: (g, int(z["w"]), int(z["h"])) for k, g in enumerate(z["gray"])}
    import cv2
    cap, out, k = cv2.VideoCapture(str(video)), [], 0
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        if k % step == 0:
            out.append(da.small_gray(frame))
        k += 1
    cache.parent.mkdir(exist_ok=True)
    np.savez_compressed(cache, gray=np.array([g for g, _w, _h in out]), w=out[0][1], h=out[0][2])
    return {i * step: v for i, v in enumerate(out)}


def replay(fps, dets, conds, scans=None, log=None, seen=None, profile=None):
    """Run the accident engine over cached tracks (+ damage scans, + views) -> list of alerts as (event time, box).
    profile: the clip's camera profile (camera_profiles.json entry), applied as the live detector would."""
    eng, times = da.AccidentEngine(), []
    saved = {k: getattr(da, k) for k in da.PROFILE_KNOBS}
    if profile and scans:
        eng.apply_profile(profile)
    try:
        return _replay(eng, times, fps, dets, conds, scans, log, seen)
    finally:
        for k, v in saved.items():
            setattr(da, k, v)


def _replay(eng, times, fps, dets, conds, scans, log, seen):
    for k, (d, c) in enumerate(zip(dets, conds)):
        if c.get("cut"):
            eng.scene_cut()
        found = eng.update(k / fps, d, c, (seen or {}).get(k))
        if scans and not c.get("shake") and eng.scan_due(k / fps):
            found += eng.damage_scan(k / fps, scans[k] if len(eng.dets) else [])
        times += [(a[4]["t_event"], a[2]) for a in found]
        if log is not None:
            log += eng.events
        eng.events.clear()
    return times


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--labels", default="labels.csv")
    ap.add_argument("--weights", default=da.WEIGHTS)
    ap.add_argument("--conf", type=float, default=da.CONF)
    ap.add_argument("--imgsz", type=int, default=da.IMGSZ)
    ap.add_argument("--damage-weights", default=da.SCAN_WEIGHTS,
                    help="trained scan model(s), comma-separated ('' = vehicle-motion logic only)")
    ap.add_argument("--redetect", action="store_true", help="re-run YOLO even if cached tracks exist")
    ap.add_argument("--why", action="store_true", help="print the engine's notes (verified / rejected / damage) per clip")
    ap.add_argument("--profile", default=None, help="apply this camera's profile to EVERY clip (e.g. CAM-010: what its "
                    "strictness would cost on the crash clips); '' = no profiles. Default: the CAM-nnn in each row")
    args = ap.parse_args()
    tag = f"{Path(args.weights).name.removesuffix('.pt')}_c{args.conf}_s{args.imgsz}"   # yolo11s.engine gets its own cache
    da.DET_SIDE = args.imgsz
    models = [Path(w.strip()) for w in args.damage_weights.split(",") if w.strip() and Path(w.strip()).exists()]
    print("scan models: " + (", ".join(str(m) for m in models) or "none (vehicle-motion logic only)"))
    caught, total, fa, secs = {}, {}, 0, 0.0
    with open(args.labels, newline="") as fh:
        rows = list(csv.DictReader(fh))
    for row in rows:
        video, kind = Path(row["video"]), (row.get("type") or "vehicle").strip()
        crashes = [float(c) for c in row["crash_s"].split(";") if c.strip()]
        spots = [tuple(float(v) for v in p.split(":")) for p in (row.get("crash_xy") or "").split(";") if p.strip()]
        crashes = [(c, spots[i] if i < len(spots) else None) for i, c in enumerate(crashes)]
        fps, dets, conds = detect(video, args, Path("cache") / f"{video.stem}_{tag}.npz")
        cam = args.profile if args.profile is not None else da.camera_of(row["video"] + " " + (row.get("note") or ""))
        prof = da.load_profile(cam)
        scans = None
        for m in ([Path(prof["scan_weights"])] if prof.get("scan_weights") and args.damage_weights == da.SCAN_WEIGHTS else models):
            got = scan(video, m, args, Path("cache") / f"{video.stem}_dmg_{m.stem}_{int(m.stat().st_mtime)}_s{args.imgsz}.npz")
            scans = got if scans is None else [a + b for a, b in zip(scans, got)]
        notes = []
        seen = views(video, fps, Path("cache") / f"{video.stem}_views_{max(1, round(fps * da.VIEW_EVERY_S))}.npz")
        alerts = replay(fps, dets, conds, scans, notes, seen, prof)
        hit = sum(any(matches(a, c) for a in alerts) for c in crashes)
        false = [a for a in alerts if not any(matches(a, c) for c in crashes)]
        caught[kind] = caught.get(kind, 0) + hit
        total[kind] = total.get(kind, 0) + len(crashes)
        fa += len(false)
        secs += len(dets) / fps
        verdict =("HIT " if hit == len(crashes) else "MISS") if crashes else ("ok  " if not false else "FA  ")
        print(f"  {verdict} {video.name:20s} {kind:7s} crash={';'.join(f'{c:.1f}' for c, _ in crashes) or '-':8s} "
              f"alerts at: {', '.join(f'{t:.1f}s' for t, _ in alerts) or 'none'}" + (f"  ({len(false)} false)" if false else ""))
        for n in notes if args.why else []:
            if not n.startswith("[relink]"):
                print("         " + n)
    print("\ncaught " + ", ".join(f"{caught[k]}/{total[k]} {k}" for k in total if total[k])
          + f" crashes | {fa} false alarm(s) over {len(rows)} clips ({secs / 60:.1f} min of video)")


if __name__ == "__main__":
    main()
