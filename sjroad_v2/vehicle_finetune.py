"""vehicle_finetune.py - teach the vehicle detector (yolo11s.pt) what this city's traffic looks like.

    python vehicle_finetune.py frames    # vehicle_ds/: camera frames before the split + a share of other traffic scenes,
                                         # labelled by yolo11s at 1280 px (sees small, far vehicles the 640 px run misses)
    python vehicle_finetune.py sheets    # vehicle_ds/review/sheet_NN.jpg: every car / truck / bus box, numbered, to check
    python vehicle_finetune.py apply     # vehicle_ds/review/answers.csv + training/vehicles/labels.csv -> fixed labels
    python vehicle_finetune.py train     # fine-tune yolo11s.pt (COCO class numbers kept) -> runs/detect/veh_ft*/
    python vehicle_finetune.py score W   # held-out operator answers (after the split): found / right type / ghosts

Why: on CAM-010 the stock COCO detector calls a tricycle a car or a truck about every third time (operators answer
"motorcycle" for those on the Training page), and calls a few stalls and heaps of goods a car. A tricycle that is a
"car" is not treated as an exposed rider, and a stall that is a "car" is a standing vehicle that every passing
motorcycle "touches". Classes stay COCO's (0 person, 1 bicycle, 2 car, 3 motorcycle, 5 bus, 7 truck), so
detect_accidents.py and its tuning need no change: tricycle -> motorcycle, as the operators label it.

Answers come from two places and both win over the automatic labels:
  training/vehicles/labels.csv   operators, dashboard Training page ("Is this a vehicle?"): yes + type / no
  vehicle_ds/review/answers.csv  sheet,index,fix  with fix = tricycle | bicycle | not_vehicle  (checked by eye)
Only frames from before SPLIT_AT are trained on; the operators' answers after it are the test (score).
"""
import csv
import random
import shutil
import sys
from pathlib import Path

import cv2
import numpy as np

HERE = Path(__file__).resolve().parent
OUT = HERE / "vehicle_ds"
SPLIT_HOUR = 10                 # same split as hard_negatives.py: 1 Dec 10:00
KEEP = {0: 0, 1: 1, 2: 2, 3: 3, 5: 5, 7: 7}
NAMES = {0: "person", 1: "bicycle", 2: "car", 3: "motorcycle", 5: "bus", 7: "truck"}
TEACH_SZ, TEACH_CONF = 1280, 0.35
EVERY_S = 2.5                   # one frame per this many seconds of each 15 s sample
GENERIC = 700                   # this many other-traffic images (accident_ds train split) against forgetting
FIX = {"tricycle": 3, "bicycle": 1, "not_vehicle": None}
# the Training page's types (vehicle_types.py learns them all) folded into the COCO classes this detector keeps
TYPE_TO_COCO = {"car": 2, "motorcycle": 3, "tricycle": 3, "jeepney": 5, "multicab": 7, "van": 2, "bus": 5, "truck": 7,
                "bicycle": 1, "pedicab": 1}
SHEET_COLS, SHEET_ROWS, CROP = 10, 8, (128, 96)


def sample_hour(p):
    return int(Path(p).stem.split("_")[2][:2])


def label_path(img):
    return OUT / "labels" / (Path(img).stem + ".txt")


def write_labels(img, rows, w, h):
    with open(label_path(img), "w") as fh:
        for cls, (x1, y1, x2, y2) in rows:
            fh.write(f"{cls} {(x1 + x2) / 2 / w:.6f} {(y1 + y2) / 2 / h:.6f} {(x2 - x1) / w:.6f} {(y2 - y1) / h:.6f}\n")


def read_labels(img, w, h):
    rows = []
    p = label_path(img)
    for line in (p.read_text().splitlines() if p.exists() else []):
        c, cx, cy, bw, bh = line.split()
        cx, cy, bw, bh = float(cx) * w, float(cy) * h, float(bw) * w, float(bh) * h
        rows.append((int(c), (cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2)))
    return rows


def iou(a, b):
    ix = max(0.0, min(a[2], b[2]) - max(a[0], b[0])) * max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    u = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - ix
    return ix / u if u > 0 else 0.0


def cmd_frames():
    from ultralytics import YOLO
    (OUT / "images").mkdir(parents=True, exist_ok=True)
    (OUT / "labels").mkdir(parents=True, exist_ok=True)
    rng = random.Random(0)
    imgs = []
    for f in sorted((HERE / "training" / "vehicles" / "frames").glob("*.jpg")):   # the frames operators answered on
        if sample_hour(f) < SPLIT_HOUR:
            shutil.copy2(f, OUT / "images" / f.name)
            imgs.append(OUT / "images" / f.name)
    for p in sorted((HERE / "training" / "samples").glob("*/*.mp4")):
        if sample_hour(p) >= SPLIT_HOUR:
            continue
        cap = cv2.VideoCapture(str(p))
        fps, n = cap.get(cv2.CAP_PROP_FPS) or 25.0, int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        for k in range(round(fps), n, max(1, round(EVERY_S * fps))):
            cap.set(cv2.CAP_PROP_POS_FRAMES, k)
            ok, frame = cap.read()
            if ok:
                dst = OUT / "images" / f"{p.stem}_f{k:04d}.jpg"
                cv2.imwrite(str(dst), frame, [cv2.IMWRITE_JPEG_QUALITY, 92])
                imgs.append(dst)
    generic = [Path(x) for x in (HERE / "accident_ds" / "holdout_train.txt").read_text().split()]
    for src in rng.sample(generic, min(GENERIC, len(generic))):
        dst = OUT / "images" / f"gen_{src.name}"
        shutil.copy2(src, dst)
        imgs.append(dst)
    model = YOLO(str(HERE / "yolo11s.pt"))
    for i, img in enumerate(imgs):
        r = model.predict(str(img), imgsz=TEACH_SZ, conf=TEACH_CONF, classes=list(KEEP), device="cpu", verbose=False)[0]
        h, w = r.orig_shape
        write_labels(img, [(KEEP[int(k)], tuple(b)) for b, k in zip(r.boxes.xyxy.tolist(), r.boxes.cls.tolist())], w, h)
        if i % 100 == 99:
            print(f"  labelled {i + 1}/{len(imgs)}", flush=True)
    print(f"{len(imgs)} images in {OUT} ({sum(1 for i in imgs if not i.name.startswith('gen_'))} from the camera)")


def cmd_sheets():
    """Numbered crops of every car / truck / bus box in the camera frames (where the type mistakes are)."""
    rev = OUT / "review"
    rev.mkdir(exist_ok=True)
    index, tiles = [], []
    for img in sorted((OUT / "images").glob("CAM-*.jpg")):
        im = cv2.imread(str(img))
        h, w = im.shape[:2]
        for j, (c, (x1, y1, x2, y2)) in enumerate(read_labels(img, w, h)):
            if c not in (2, 5, 7) or x2 - x1 < 24:
                continue
            crop = im[max(0, int(y1) - 4):int(y2) + 4, max(0, int(x1) - 4):int(x2) + 4]
            t = cv2.resize(crop, CROP)
            cv2.rectangle(t, (0, 0), (CROP[0] - 1, 13), (0, 0, 0), -1)
            n = len(index) % (SHEET_COLS * SHEET_ROWS)
            cv2.putText(t, f"{n} {NAMES[c]}", (2, 11), 0, 0.38, (0, 255, 255), 1)
            index.append((len(index) // (SHEET_COLS * SHEET_ROWS), n, img.name, j))
            tiles.append(t)
    per = SHEET_COLS * SHEET_ROWS
    for s in range(0, len(tiles), per):
        part = tiles[s:s + per] + [np.zeros((CROP[1], CROP[0], 3), np.uint8)] * (per - len(tiles[s:s + per]))
        rows = [np.hstack(part[r * SHEET_COLS:(r + 1) * SHEET_COLS]) for r in range(SHEET_ROWS)]
        cv2.imwrite(str(rev / f"sheet_{s // per:02d}.jpg"), np.vstack(rows))
    with open(rev / "index.csv", "w", newline="") as fh:
        csv.writer(fh).writerows([("sheet", "index", "image", "box")] + index)
    print(f"{len(tiles)} boxes on {(len(tiles) + per - 1) // per} sheets in {rev}")


def cmd_apply():
    idx = {(int(r["sheet"]), int(r["index"])): (r["image"], int(r["box"]))
           for r in csv.DictReader(open(OUT / "review" / "index.csv"))}
    fixes = {}
    ans = OUT / "review" / "answers.csv"
    for r in (csv.DictReader(open(ans)) if ans.exists() else []):
        img, j = idx[(int(r["sheet"]), int(r["index"]))]
        fixes.setdefault(img, {})[j] = FIX[r["fix"].strip()]
    ops = {}
    for r in csv.DictReader(open(HERE / "training" / "vehicles" / "labels.csv")):
        name = Path(r["frame"]).name
        if (OUT / "images" / name).exists():
            box = tuple(float(r[k]) for k in ("x1", "y1", "x2", "y2"))
            cls = TYPE_TO_COCO.get(r["vehicle_type"]) if r["answer"] == "yes" else None
            ops.setdefault(name, []).append((box, cls))
    changed = removed = added = 0
    for img in sorted((OUT / "images").glob("*.jpg")):
        if img.name not in fixes and img.name not in ops:
            continue
        h, w = cv2.imread(str(img)).shape[:2]
        rows = read_labels(img, w, h)
        for j, cls in fixes.get(img.name, {}).items():
            if cls is None:
                rows[j] = None
                removed += 1
            elif rows[j][0] != cls:
                rows[j] = (cls, rows[j][1])
                changed += 1
        rows = [r for r in rows if r]
        for box, cls in ops.get(img.name, []):
            near = [k for k, r in enumerate(rows) if iou(r[1], box) >= 0.4]
            if cls is None:
                removed += len(near)
                rows = [r for k, r in enumerate(rows) if k not in near]
            elif near:
                for k in near:
                    changed += rows[k][0] != cls
                    rows[k] = (cls, rows[k][1])
            else:
                rows.append((cls, box))
                added += 1
        write_labels(img, rows, w, h)
    files = sorted(p.resolve().as_posix() for p in (OUT / "images").glob("*.jpg"))
    (OUT / "train.txt").write_text("\n".join(files))
    names = "".join(f"  {i}: {n}\n" for i, n in enumerate(_coco_names()))
    (OUT / "data.yaml").write_text(f"path: {OUT.as_posix()}\ntrain: train.txt\nval: val.txt\nnames:\n{names}")
    val = [f for f in files if Path(f).name.startswith("gen_")][:150]
    (OUT / "val.txt").write_text("\n".join(val))
    print(f"labels fixed: {changed} type changes, {removed} removed, {added} added | {len(files)} train images")


def _coco_names():
    from ultralytics import YOLO
    return [YOLO(str(HERE / "yolo11s.pt")).names[i] for i in range(80)]


def cmd_train():
    from ultralytics import YOLO
    model = YOLO(str(HERE / "yolo11s.pt"))
    model.train(data=str(OUT / "data.yaml"), epochs=int(sys.argv[2]) if len(sys.argv) > 2 else 30, imgsz=640, batch=8,
                workers=0,   # in-process loading: worker processes ran this 16 GB PC out of memory lr0=0.002, lrf=0.1, warmup_epochs=1, close_mosaic=5, patience=50, device=0, seed=0,
                project=str((HERE / "runs" / "detect").resolve()), name="veh_ft", exist_ok=False)
    print(f"done: {model.trainer.save_dir}")


def cmd_score():
    """Operators' answers after the split: does the detector (at 640, as live) find the 'yes' boxes with the type they
    gave, and stay quiet on the 'no' boxes?"""
    from ultralytics import YOLO
    model = YOLO(sys.argv[2] if len(sys.argv) > 2 else str(HERE / "yolo11s.pt"))
    found = right = ghosts = yes = no = 0
    for r in csv.DictReader(open(HERE / "training" / "vehicles" / "labels.csv")):
        if sample_hour(r["frame"]) < SPLIT_HOUR:
            continue
        img = HERE / "training" / "vehicles" / r["frame"]
        res = model.predict(str(img), imgsz=640, conf=0.35, classes=list(KEEP), device="cpu", verbose=False)[0]
        box = tuple(float(r[k]) for k in ("x1", "y1", "x2", "y2"))
        hits = [(iou(tuple(b), box), int(c)) for b, c in zip(res.boxes.xyxy.tolist(), res.boxes.cls.tolist())]
        best = max(hits, default=(0.0, -1))
        if r["answer"] == "yes":
            yes += 1
            found += best[0] >= 0.4
            right += best[0] >= 0.4 and NAMES.get(best[1]) == r["vehicle_type"]
        else:
            no += 1
            ghosts += best[0] >= 0.4
    print(f"{sys.argv[2] if len(sys.argv) > 2 else 'yolo11s.pt'}: vehicles found {found}/{yes}, with the operator's "
          f"type {right}/{yes} | not-a-vehicle boxes still detected {ghosts}/{no}")


if __name__ == "__main__":
    {"frames": cmd_frames, "sheets": cmd_sheets, "apply": cmd_apply, "train": cmd_train,
     "score": cmd_score}[sys.argv[1]]()
