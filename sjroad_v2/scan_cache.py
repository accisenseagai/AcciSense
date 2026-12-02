"""scan_cache.py - fill evaluate.py's scan cache for a NEW crash-scene model, ~5x faster than evaluate.py does it.

    python scan_cache.py --weights accm_v2.pt --labels labels.csv labels_normal.csv ...
    python scan_cache.py --track --weights accm.pt --labels labels_fa_test.csv   # new clips: tracking cache too

evaluate.py scans EVERY frame so DMG_EVERY_S can be re-tuned later. The engine only ever reads the frames scan_due()
asks for (6 per second, skipping camera-shake frames), and which frames those are follows from the cached tracking
conditions alone. This runs the model on exactly those frames and leaves the others empty, so evaluate.py and the
engine get the same boxes as from a full scan, at a fifth of the GPU time. Needs evaluate.py's tracking cache first.
Do not use these caches to re-tune DMG_EVERY_S.
"""
import argparse
import csv
from pathlib import Path

import cv2
import numpy as np

import detect_accidents as da


def due_frames(fps, conds):
    eng, due = da.AccidentEngine(), set()
    for k, c in enumerate(conds):
        if not c.get("shake") and eng.scan_due(k / fps):
            due.add(k)
    return due


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--weights", required=True)
    ap.add_argument("--labels", nargs="+", required=True)
    ap.add_argument("--imgsz", type=int, default=da.IMGSZ)
    ap.add_argument("--track", action="store_true", help="first build missing tracking caches (YOLO + ByteTrack, as evaluate.py)")
    a = ap.parse_args()
    m = Path(a.weights)
    tag = f"{Path(da.WEIGHTS).name.removesuffix('.pt')}_c{da.CONF}_s{da.IMGSZ}"
    dmg = None
    for lab in a.labels:
        for row in csv.DictReader(open(lab, newline="")):
            v = Path(row["video"])
            out = Path("cache") / f"{v.stem}_dmg_{m.stem}_{int(m.stat().st_mtime)}_s{a.imgsz}.npz"
            track = Path("cache") / f"{v.stem}_{tag}.npz"
            if out.exists():
                continue
            if not track.exists() and a.track:
                import evaluate
                class Opt: weights, conf, imgsz, redetect = da.WEIGHTS, da.CONF, da.IMGSZ, False
                evaluate.detect(v, Opt, track)
            if not track.exists():
                print(f"  skip {v.name}: no tracking cache (run evaluate.py --labels {lab} first, or add --track)")
                continue
            z = np.load(track, allow_pickle=True)
            fps, conds = float(z["fps"]), list(z["cond"])
            due = due_frames(fps, conds)
            if dmg is None:
                dmg = da.load_damage_model(str(m), a.imgsz)
            cap, boxes, k = cv2.VideoCapture(str(v)), [], 0
            while True:
                if k in due:
                    ok, frame = cap.read()
                    if not ok:
                        break
                    boxes.append(da.damage_boxes(*dmg, frame))
                else:
                    if not cap.grab():
                        break
                    boxes.append([])
                k += 1
            part = out.with_suffix(".part.npz")
            np.savez(part, boxes=np.array(boxes + [None], dtype=object)[:-1])
            part.replace(out)
            print(f"  {v.name}: {len(due)} of {k} frames scanned", flush=True)


if __name__ == "__main__":
    main()
