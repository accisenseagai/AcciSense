"""vehicle_types.py - a second model that names what the vehicle detector found: tricycle, jeepney, multicab ...

    python vehicle_types.py crops      # vehicle_types/review/: one frame per camera sample, every detected vehicle cut
                                       #   out and numbered on sheets (train = before SPLIT_HOUR, test = after)
    python vehicle_types.py build      # review/answers.csv + operators' Training-page types -> vehicle_types/data/
    python vehicle_types.py train      # small image classifier (YOLO11n-cls) -> runs/classify/vtype*/weights/best.pt
    python vehicle_types.py score W    # accuracy per type on the test crops (after SPLIT_HOUR), never trained on

vehicle_types.pt = the best model so far: vtype_experiment.py e3 224 80 200 (224 px, rare types repeated to 200 train
crops), data built 3 Dec 02:40: 460/733 test crops right (62.8%), the 128 px "train" model above 420/733 (57.3%).

Why a second model instead of new detector classes: the detector finds and tracks vehicles, and detect_accidents.py's
crash logic is tuned to how it does that. A classifier only looks at each box the detector already found, needs a few
hundred examples per type instead of thousands of boxed frames, and cannot make tracking worse.

Types are the Training page's (frontend VEHICLE_TYPES) plus not_vehicle (stalls, tarps, umbrellas, signs):
    car  motorcycle  tricycle (incl. e-trike)  jeepney  multicab  van  bus  truck  bicycle  pedicab  not_vehicle
review/answers.csv: sheet,index,type  (type = one of TYPES, or "skip" for a crop too small / unclear to tell)
"""
import csv
import random
import shutil
import sys
from pathlib import Path

import cv2
import numpy as np

HERE = Path(__file__).resolve().parent
OUT = HERE / "vehicle_types"
TYPES = ["car", "motorcycle", "tricycle", "jeepney", "multicab", "van", "bus", "truck", "bicycle", "pedicab", "not_vehicle"]
SPLIT_HOUR = 10                 # same time split as hard_negatives.py / vehicle_finetune.py (1 Dec 10:00)
DET_CLASSES = [1, 2, 3, 5, 7]   # COCO bicycle, car, motorcycle, bus, truck
MIN_SIDE = 28                   # smaller boxes cannot be told apart by eye either
PAD = 0.12                      # context around each box
SHEET_COLS, SHEET_ROWS, TILE = 10, 8, (128, 96)


def hour(p):
    return int(Path(p).stem.split("_")[2][:2])


def crop(img, box):
    h, w = img.shape[:2]
    x1, y1, x2, y2 = box
    px, py = PAD * (x2 - x1), PAD * (y2 - y1)
    return img[max(0, int(y1 - py)):min(h, int(y2 + py)), max(0, int(x1 - px)):min(w, int(x2 + px))]


def cmd_crops():
    """One frame (5 s in) of every 15 s camera sample, all vehicles the detector sees at 1280 px, as numbered tiles."""
    from ultralytics import YOLO
    model = YOLO(str(HERE / "yolo11s.pt"))
    rev = OUT / "review"
    (rev / "crops").mkdir(parents=True, exist_ok=True)
    index, tiles = [], []
    for p in sorted((HERE / "training" / "samples").glob("*/*.mp4")):
        cap = cv2.VideoCapture(str(p))
        cap.set(cv2.CAP_PROP_POS_FRAMES, int(5 * (cap.get(cv2.CAP_PROP_FPS) or 25)))
        ok, frame = cap.read()
        if not ok:
            continue
        r = model.predict(frame, imgsz=1280, conf=0.30, classes=DET_CLASSES, verbose=False)[0]
        for j, (b, c) in enumerate(zip(r.boxes.xyxy.tolist(), r.boxes.cls.tolist())):
            if min(b[2] - b[0], b[3] - b[1]) < MIN_SIDE:
                continue
            name = f"{p.stem}_{j:02d}.jpg"
            cut = crop(frame, b)
            cv2.imwrite(str(rev / "crops" / name), cut, [cv2.IMWRITE_JPEG_QUALITY, 92])
            per = SHEET_COLS * SHEET_ROWS
            sheet, n = len(index) // per, len(index) % per
            t = cv2.resize(cut, TILE)
            cv2.rectangle(t, (0, 0), (TILE[0] - 1, 13), (0, 0, 0), -1)
            cv2.putText(t, str(n), (2, 11), 0, 0.4, (0, 255, 255), 1)
            index.append((sheet, n, name, "test" if hour(p) >= SPLIT_HOUR else "train", model.names[int(c)]))
            tiles.append(t)
    per = SHEET_COLS * SHEET_ROWS
    for s in range(0, len(tiles), per):
        part = tiles[s:s + per] + [np.zeros((TILE[1], TILE[0], 3), np.uint8)] * (per - len(tiles[s:s + per]))
        cv2.imwrite(str(rev / f"sheet_{s // per:02d}.jpg"),
                    np.vstack([np.hstack(part[r * SHEET_COLS:(r + 1) * SHEET_COLS]) for r in range(SHEET_ROWS)]))
    with open(rev / "index.csv", "w", newline="") as fh:
        csv.writer(fh).writerows([("sheet", "index", "crop", "split", "detector")] + index)
    print(f"{len(tiles)} crops ({sum(1 for i in index if i[3] == 'train')} train, {sum(1 for i in index if i[3] == 'test')} "
          f"test) on {(len(tiles) + per - 1) // per} sheets in {rev}")


def cmd_build():
    """Labelled crops -> data/{train,val,test}/{type}/. val = 15% of train (for training only); test = after the split."""
    rev, data = OUT / "review", OUT / "data"
    shutil.rmtree(data, ignore_errors=True)
    idx = {(int(r["sheet"]), int(r["index"])): r for r in csv.DictReader(open(rev / "index.csv"))}
    rng, count = random.Random(0), {}
    rows = list(csv.DictReader(open(rev / "answers.csv"))) if (rev / "answers.csv").exists() else []
    for a in rows:
        t = a["type"].strip()
        if t == "skip":
            continue
        if t not in TYPES:
            raise SystemExit(f"unknown type {t!r} in answers.csv (sheet {a['sheet']}, index {a['index']})")
        r = idx[(int(a["sheet"]), int(a["index"]))]
        split = r["split"] if r["split"] == "test" else ("val" if rng.random() < 0.15 else "train")
        dst = data / split / t
        dst.mkdir(parents=True, exist_ok=True)
        shutil.copy2(rev / "crops" / r["crop"], dst / r["crop"])
        count[(split, t)] = count.get((split, t), 0) + 1
    # operators' answers on the Training page: a typed "yes", or "no" = not a vehicle
    ops = HERE / "training" / "vehicles" / "labels.csv"
    for r in (csv.DictReader(open(ops)) if ops.exists() else []):
        t = r["vehicle_type"] if r["answer"] == "yes" else "not_vehicle"
        img = cv2.imread(str(ops.parent / r["frame"]))
        if t not in TYPES or img is None:
            continue
        cut = crop(img, [float(r[k]) for k in ("x1", "y1", "x2", "y2")])
        split = "test" if hour(r["frame"]) >= SPLIT_HOUR else ("val" if rng.random() < 0.15 else "train")
        (data / split / t).mkdir(parents=True, exist_ok=True)
        cv2.imwrite(str(data / split / t / f"op_{r['item']}.jpg"), cut)
        count[(split, t)] = count.get((split, t), 0) + 1
    for split in ("train", "val", "test"):      # every split needs every type's folder, even an empty one
        for t in TYPES:
            (data / split / t).mkdir(parents=True, exist_ok=True)
    print("crops per type (train / val / test):")
    for t in TYPES:
        print(f"  {t:12s} {count.get(('train', t), 0):4d} / {count.get(('val', t), 0):3d} / {count.get(('test', t), 0):3d}")


def cmd_train():
    from ultralytics import YOLO
    model = YOLO("yolo11n-cls.pt")
    model.train(data=str(OUT / "data"), epochs=int(sys.argv[2]) if len(sys.argv) > 2 else 40, imgsz=128, batch=32,
                workers=0, patience=15, device=0, seed=0, project=str((HERE / "runs" / "classify").resolve()),
                name="vtype", exist_ok=False)
    print(f"done: {model.trainer.save_dir}")


def cmd_score():
    from ultralytics import YOLO
    model = YOLO(sys.argv[2])
    imgsz = ((model.ckpt or {}).get("train_args") or {}).get("imgsz", 128)   # score at the size the model learned
    right, total, confusion = {}, {}, {}
    for d in sorted((OUT / "data" / "test").iterdir()):
        for f in d.glob("*.jpg"):
            got = model.names[int(model.predict(str(f), imgsz=imgsz, verbose=False)[0].probs.top1)]
            total[d.name] = total.get(d.name, 0) + 1
            right[d.name] = right.get(d.name, 0) + (got == d.name)
            if got != d.name:
                confusion[(d.name, got)] = confusion.get((d.name, got), 0) + 1
    n, ok = sum(total.values()), sum(right.values())
    print(f"test crops: {ok}/{n} right ({100 * ok / max(n, 1):.0f}%)")
    for t in TYPES:
        if total.get(t):
            print(f"  {t:12s} {right.get(t, 0):3d}/{total[t]:3d}")
    for (a, b), k in sorted(confusion.items(), key=lambda x: -x[1])[:10]:
        print(f"  mistaken: {a} -> {b} x{k}")


if __name__ == "__main__":
    {"crops": cmd_crops, "build": cmd_build, "train": cmd_train, "score": cmd_score}[sys.argv[1]]()
