"""Checks the Rust accident engine against the Python one (detect_accidents.AccidentEngine) on every clip in labels.csv.

Both engines replay the SAME cached YOLO + ByteTrack tracks, damage-model scans and small grey pictures (cache/, made by
evaluate.py), exactly as evaluate.py does, and their alerts are compared one by one: event time, vehicles, box, kind,
confidence. Also prints evaluate.py's score (crashes caught / false alarms) for each engine and how long each took.

    venv\\Scripts\\python rust_core\\parity.py            (from sjroad_v2)
    venv\\Scripts\\python rust_core\\parity.py --events   also compare the engines' notes line by line
"""
import argparse
import itertools
import csv
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import accisense_core  # noqa: E402
import detect_accidents as da  # noqa: E402
import evaluate as ev  # noqa: E402


LOOKS = {"done": 0, "skipped": 0}
GATE_SKIP = 1


def replay(make, fps, dets, conds, scans, seen, rust, gate=False, lag=0):
    eng, alerts, notes = make(), [], []
    late = []   # lag > 0: (frame to apply at, look time, boxes): damage results arriving late, as from a worker thread
    skip = itertools.cycle([True] * GATE_SKIP + [False])   # when not wanted: skip GATE_SKIP looks, run 1
    start = time.perf_counter()
    for k, (d, c) in enumerate(zip(dets, conds)):
        if c.get("cut"):
            eng.scene_cut()
        view = (seen or {}).get(k)
        d = np.ascontiguousarray(np.asarray(d, np.float32).reshape(-1, 7))
        if rust and view is not None:
            view = (np.ascontiguousarray(view[0], np.uint8), float(view[1]), float(view[2]))
        found = list(eng.update(k / fps, d, c, view))
        while late and late[0][0] <= k:
            _, t_look, b = late.pop(0)
            found += list(eng.damage_scan(t_look, b))
        if scans and not late and not c.get("shake") and eng.scan_due(k / fps) and not (gate and not eng.damage_wanted(k / fps) and next(skip) and count("skipped")):
            count("done") if gate else None
            boxes = scans[k] if len(eng.dets) else []
            if rust:
                boxes = [(float(b[0]), float(b[1]), float(b[2]), float(b[3]), float(b[4]), int(b[5])) for b in boxes]
            if lag and len(eng.dets):   # the pipeline only sends frames with vehicles to the model
                late.append((k + lag, k / fps, boxes))
            else:
                found += list(eng.damage_scan(k / fps, boxes))
        alerts += [(round(a[4]["t_event"], 3), tuple(int(i) for i in a[1]), tuple(round(float(v), 1) for v in a[2]),
                    a[4]["kind"], round(float(a[0]), 3)) for a in found]
        if rust:
            notes += eng.take_events()
        else:
            notes += eng.events
            eng.events.clear()
    return alerts, notes, time.perf_counter() - start


def count(key):
    LOOKS[key] += 1
    return True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--labels", default="labels.csv")
    ap.add_argument("--events", action="store_true")
    ap.add_argument("--lag", type=int, default=0, help="Rust engine gets damage-model results this many frames late")
    ap.add_argument("--gate", action="store_true", help="Rust engine skips damage-model looks damage_wanted() rejects")
    args = ap.parse_args()
    eargs = argparse.Namespace(weights=da.WEIGHTS, conf=da.CONF, imgsz=da.IMGSZ, redetect=False)
    tag = f"{Path(eargs.weights).name.removesuffix('.pt')}_c{eargs.conf}_s{eargs.imgsz}"
    models = [Path(da.SCAN_WEIGHTS)] if Path(da.SCAN_WEIGHTS).exists() else []
    rows = list(csv.DictReader(open(args.labels, newline="")))
    same = differ = 0
    score = {"python": [0, 0, 0], "rust": [0, 0, 0]}   # caught, total, false alarms
    took = {"python": 0.0, "rust": 0.0}
    for row in rows:
        video = Path(row["video"])
        crashes = [float(c) for c in row["crash_s"].split(";") if c.strip()]
        spots = [tuple(float(v) for v in p.split(":")) for p in (row.get("crash_xy") or "").split(";") if p.strip()]
        crashes = [(c, spots[i] if i < len(spots) else None) for i, c in enumerate(crashes)]
        cache = Path("cache") / f"{video.stem}_{tag}.npz"
        if not cache.exists():
            print(f"  skip {video.name}: no cached tracks (run evaluate.py once)")
            continue
        fps, dets, conds = ev.detect(video, eargs, cache)
        scans = None
        for m in models:
            got = ev.scan(video, m, eargs, Path("cache") / f"{video.stem}_dmg_{m.stem}_{int(m.stat().st_mtime)}_s{eargs.imgsz}.npz")
            scans = got if scans is None else [a + b for a, b in zip(scans, got)]
        seen = ev.views(video, fps, Path("cache") / f"{video.stem}_views_{max(1, round(fps * da.VIEW_EVERY_S))}.npz")
        results = {}
        for name, make, rust in (("python", da.AccidentEngine, False), ("rust", accisense_core.AccidentEngine, True)):
            alerts, notes, secs = replay(make, fps, dets, conds, scans, seen, rust, args.gate and rust, args.lag if rust else 0)
            results[name] = (alerts, notes)
            took[name] += secs
            hit = sum(any(ev.matches((a[0], a[2]), c) for a in alerts) for c in crashes)
            score[name][0] += hit
            score[name][1] += len(crashes)
            score[name][2] += sum(1 for a in alerts if not any(ev.matches((a[0], a[2]), c) for c in crashes))
        (pa, pn), (ra, rn) = results["python"], results["rust"]
        ok = pa == ra
        same, differ = same + ok, differ + (not ok)
        print(f"  {'same' if ok else 'DIFF'} {video.name:28s} python {len(pa)} alert(s), rust {len(ra)}")
        if not ok:
            for a in pa:
                print(f"        python {a}")
            for a in ra:
                print(f"        rust   {a}")
        if args.events and pn != rn:
            for i, (x, y) in enumerate(zip(pn, rn)):
                if x != y:
                    print(f"        note {i}: python {x}\n                 rust   {y}")
                    break
            if len(pn) != len(rn):
                print(f"        notes: python {len(pn)}, rust {len(rn)}")
    print(f"\n{same} clip(s) identical, {differ} different")
    if args.gate:
        n = LOOKS["done"] + LOOKS["skipped"]
        print(f"  damage-model looks (rust): {LOOKS['done']} of {n} run, {LOOKS['skipped']} skipped ({LOOKS['skipped'] / max(n, 1):.0%})")
    for name, (c, t, f) in score.items():
        print(f"  {name:6s}: caught {c}/{t} crashes, {f} false alarm(s), engine time {took[name]:.2f} s")


if __name__ == "__main__":
    main()
