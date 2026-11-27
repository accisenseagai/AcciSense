"""dataset_tools.py - build a YOLO dataset (vehicles + damaged vehicles + debris) and train your own .pt

Classes (edit CLASSES below if you want different ones):
    0 car   1 motorcycle   2 bus   3 truck   4 damaged_vehicle   5 debris (door, bumper, wheel, glass...)
    6 minor_damage   7 moderate_damage   8 severe_damage   9 totaled      <- vehicle damage levels (for accident severity)
    Use EITHER damaged_vehicle (one generic class) OR the four damage levels; detect_accidents.py understands both.

Workflow:
    1) python dataset_tools.py frames    --videos clips/ --out raw          pull sharp, non-duplicate frames
    2) python dataset_tools.py autolabel --images raw                       pre-draw boxes for normal vehicles (0-3)
    3) Review + fix labels in a labeling tool (Roboflow / CVAT / Label Studio): relabel wrecked cars as
       damaged_vehicle, add debris boxes, delete wrong boxes.  Export in "YOLO" format back into raw/<clip>/.
    4) python dataset_tools.py split     --images raw --val 0.2             train/val split BY CLIP + data.yaml
    5) python dataset_tools.py train                                        -> prints the path of best.pt
    6) copy best.pt to damage.pt next to detect_accidents.py (or pass --damage-weights path/to/best.pt):
       python detect_accidents.py clip.mp4          <- COCO model tracks the vehicles, your model judges the damage
       (only if your dataset labels ALL of car/motorcycle/bus/truck can it replace the tracker too:
        python detect_accidents.py clip.mp4 --weights best.pt --classes 0,1,2,3,4)

Using a dataset someone else made (Kaggle, Roboflow...), in YOLO format:
    python dataset_tools.py inspect --dataset downloaded/            what is really in it? (class counts, box sizes,
                                                                     whole-image boxes, duplicates, sample picture)
    python dataset_tools.py remap --dataset downloaded/ --map "Accident=damaged_vehicle,car=car" --out converted/

Severity levels from the Kaggle "Car Accidents and Deformation" dataset (classes 0-4 = intact, minor, moderate, severe, totaled):
    python dataset_tools.py remap --dataset downloaded --out converted --dedupe \\
        --map "0=car,1=minor_damage,2=moderate_damage,3=severe_damage,4=totaled"

Honest evaluation: if some training images are frames of the clips you test on, leave them out before training:
    python dataset_tools.py holdout --dataset converted_small --videos test.mp4,test_videos/test_video_1.mp4,...
    python dataset_tools.py train --data converted_small/holdout.yaml

Accident model (one class "accident" = a box around a crash, as seen by traffic cameras), from the public Hugging Face
dataset hiennguyen9874/traffic-accident-detection (data/train-00000-of-00001.parquet, 540 MB; needs: pip install pyarrow):
    python dataset_tools.py parquet --file downloaded/hf_traffic_accident/train-00000-of-00001.parquet --out accident_ds
    python dataset_tools.py holdout --dataset accident_ds --videos <your test videos> --scenes
    python dataset_tools.py train --data accident_ds/holdout.yaml --epochs 30 --workers 2
"""
import argparse
import hashlib
import random
import re
import shutil
from collections import Counter, defaultdict
from pathlib import Path

CLASSES = ["car", "motorcycle", "bus", "truck", "damaged_vehicle", "debris",
           "minor_damage", "moderate_damage", "severe_damage", "totaled"]      # new ones appended: old ids unchanged
COCO_TO_OURS = {2: 0, 3: 1, 5: 2, 7: 3}          # COCO car/motorcycle/bus/truck -> our ids
VIDEO_EXT = {".mp4", ".avi", ".mov", ".mkv", ".mpg", ".webm"}
IMG_EXT = {".jpg", ".jpeg", ".png"}


def cmd_frames(a):
    import cv2
    import numpy as np
    out = Path(a.out)
    vids = sorted(p for p in Path(a.videos).rglob("*") if p.suffix.lower() in VIDEO_EXT)
    if not vids:
        raise SystemExit(f"no videos found in {a.videos}")
    total = 0
    for v in vids:
        cap = cv2.VideoCapture(str(v))
        fps = cap.get(cv2.CAP_PROP_FPS) or 25.0
        step = max(1, int(round(fps * a.every)))
        dst = out / v.stem
        dst.mkdir(parents=True, exist_ok=True)
        i = saved = 0
        last = None
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            if i % step == 0:
                gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
                sharp = cv2.Laplacian(gray, cv2.CV_64F).var()
                small = cv2.resize(gray, (64, 36)).astype(np.float32)
                dup = last is not None and float(np.abs(small - last).mean()) < a.min_change
                if sharp >= a.min_sharp and not dup:
                    cv2.imwrite(str(dst / f"{v.stem}_{i:06d}.jpg"), frame, [cv2.IMWRITE_JPEG_QUALITY, 92])
                    last, saved = small, saved + 1
            i += 1
        cap.release()
        total += saved
        print(f"  {v.name}: kept {saved} frames")
    print(f"done: {total} frames in {out}/  (one sub-folder per clip, keep it that way for the split step)")


def cmd_autolabel(a):
    import torch
    from ultralytics import YOLO
    model = YOLO(a.weights)
    dev = "cuda:0" if torch.cuda.is_available() else "cpu"
    imgs = sorted(p for p in Path(a.images).rglob("*") if p.suffix.lower() in IMG_EXT)
    written = 0
    for p in imgs:
        txt = p.with_suffix(".txt")
        if txt.exists() and not a.overwrite:
            continue
        r = model.predict(str(p), classes=list(COCO_TO_OURS), conf=a.conf, device=dev, verbose=False)[0]
        lines = []
        for (x, y, w, h), c in zip(r.boxes.xywhn.cpu().numpy(), r.boxes.cls.cpu().numpy()):
            lines.append(f"{COCO_TO_OURS[int(c)]} {x:.6f} {y:.6f} {w:.6f} {h:.6f}")
        txt.write_text("\n".join(lines))
        written += 1
    (Path(a.images) / "classes.txt").write_text("\n".join(CLASSES))
    print(f"pre-labeled {written} images. These boxes are only a starting point: REVIEW them. Wrecked cars must be")
    print("relabeled damaged_vehicle (not car), and every detached part needs a debris box.")


def cmd_split(a):
    root = Path(a.images)
    clips = sorted(d for d in root.iterdir() if d.is_dir())
    if len(clips) < 5:
        print(f"WARNING: only {len(clips)} clips. Validation on so few clips is a weak test - collect more footage.")
    random.Random(a.seed).shuffle(clips)
    n_val = max(1, int(round(len(clips) * a.val))) if len(clips) > 1 else 0
    val_clips = set(clips[:n_val])
    out = Path(a.out)
    for split in ("train", "val"):
        (out / "images" / split).mkdir(parents=True, exist_ok=True)
        (out / "labels" / split).mkdir(parents=True, exist_ok=True)
    counts = {"train": 0, "val": 0}
    unlabeled = 0
    for clip in clips:
        split = "val" if clip in val_clips else "train"
        for img in sorted(p for p in clip.iterdir() if p.suffix.lower() in IMG_EXT):
            lab = img.with_suffix(".txt")
            if not lab.exists():
                unlabeled += 1
                continue
            shutil.copy2(img, out / "images" / split / img.name)
            shutil.copy2(lab, out / "labels" / split / lab.name)
            counts[split] += 1
    yaml = f"path: {out.resolve().as_posix()}\ntrain: images/train\nval: images/val\nnames:\n"
    yaml += "".join(f"  {i}: {n}\n" for i, n in enumerate(CLASSES))
    (out / "data.yaml").write_text(yaml)
    print(f"train {counts['train']} images, val {counts['val']} images (val clips: {sorted(c.name for c in val_clips)})")
    if unlabeled:
        print(f"skipped {unlabeled} images that have no label file")
    print(f"wrote {out / 'data.yaml'}")


def cmd_train(a):
    from ultralytics import YOLO
    if a.resume:                                             # continue an interrupted run from its last.pt
        model = YOLO(a.resume)
        model.train(resume=True, workers=a.workers)        # fewer loader processes = less memory
    else:
        model = YOLO(a.weights)
        # absolute project path: a relative one gets nested as runs/detect/runs/detect/train-N by Ultralytics
        model.train(data=str(Path(a.data)), epochs=a.epochs, imgsz=a.imgsz, batch=a.batch, patience=20,
                    workers=a.workers, device=0, project=str(Path("runs/detect").resolve()), name="train",
                    exist_ok=False)
    save_dir = getattr(getattr(model, "trainer", None), "save_dir", None)
    if save_dir:
        best = Path(save_dir).resolve() / 'weights' / 'best.pt'
        print(f"\ndone. Your model: {best}")
        print(f"use it as the damage model:  Copy-Item '{best}' damage.pt   then  python evaluate.py")
    else:
        print("done. Find your model with:  Get-ChildItem -Recurse -Filter best.pt")
    print("(each training run gets a new folder: train, train2, train3 ... so use the path printed above)")


def cmd_shrink(a):
    """Downscale a YOLO dataset's images (labels are normalised, so they stay valid). Big 1080p JPEGs are the main
    cause of slow epochs and out-of-memory crashes on Windows; training at 640 does not need them."""
    import cv2
    src, out = Path(a.dataset), Path(a.out)
    n = shrunk = bad = 0
    for f in sorted(p for p in src.rglob("*") if p.is_file()):
        dst = out / f.relative_to(src)
        dst.parent.mkdir(parents=True, exist_ok=True)
        if f.suffix.lower() in IMG_EXT:
            im = cv2.imread(str(f))
            if im is None:
                bad += 1
                continue
            h, w = im.shape[:2]
            if max(h, w) > a.max_side:
                k = a.max_side / max(h, w)
                im = cv2.resize(im, (round(w * k), round(h * k)), interpolation=cv2.INTER_AREA)
                shrunk += 1
            cv2.imwrite(str(dst), im, [cv2.IMWRITE_JPEG_QUALITY, 92])
            n += 1
        elif f.suffix.lower() in (".yaml", ".yml"):
            txt = re.sub(r"(?m)^path\s*:.*$", f"path: {out.resolve().as_posix()}", f.read_text(errors="ignore"))
            dst.write_text(txt)
        else:
            shutil.copy2(f, dst)
    print(f"{n} images written to {out} ({shrunk} were larger than {a.max_side}px and got downscaled, {bad} unreadable)")
    print(f"train on it with:  python dataset_tools.py train --data {out / 'data.yaml'}")


# ----------------------------------------------------------------------------------------------------------------
# Third-party datasets: inspect + remap
# ----------------------------------------------------------------------------------------------------------------
def _parse_names(text):
    m = re.search(r"^names\s*:\s*(\[.*?\])", text, re.S | re.M)
    if m:
        return [x.strip().strip("'\"") for x in m.group(1)[1:-1].split(",") if x.strip()]
    m = re.search(r"^names\s*:\s*\n((?:[ \t]+.*\n?)+)", text, re.M)
    if m:
        lst, dct = [], {}
        for line in m.group(1).splitlines():
            line = line.strip()
            if line.startswith("-"):
                lst.append(line[1:].strip().strip("'\""))
            elif ":" in line:
                k, _, v = line.partition(":")
                if k.strip().isdigit():
                    dct[int(k)] = v.strip().strip("'\"")
        if lst:
            return lst
        if dct:
            return [dct.get(i, str(i)) for i in range(max(dct) + 1)]
    return None


def _read_names(root):
    for y in sorted(root.glob("*.yaml")) + sorted(root.glob("*.yml")):
        names = _parse_names(y.read_text(errors="ignore"))
        if names:
            return names
    for t in ("classes.txt", "labels.txt"):
        if (root / t).exists():
            return [x.strip() for x in (root / t).read_text().splitlines() if x.strip()]
    return None


def _pairs(root):
    """(image, label-or-None, split) for every image under root; handles images/ labels/ mirrors and side-by-side."""
    out = []
    for img in sorted(p for p in root.rglob("*") if p.suffix.lower() in IMG_EXT):
        parts, lab = list(img.parts), None
        if "images" in parts:
            i = len(parts) - 1 - parts[::-1].index("images")
            cand = Path(*parts[:i], "labels", *parts[i + 1:]).with_suffix(".txt")
            lab = cand if cand.exists() else None
        if lab is None and img.with_suffix(".txt").exists():
            lab = img.with_suffix(".txt")
        split = next((x for x in ("train", "valid", "val", "test") if x in parts), "all")
        out.append((img, lab, split))
    return out


NEAR_DUP = 8     # max differing bits (of 64) for two images to count as near-copies (raise to be stricter)


def _dhash(path):
    """Tiny perceptual hash: neighbouring video frames get (almost) the same value."""
    import cv2
    im = cv2.imread(str(path), cv2.IMREAD_GRAYSCALE)
    if im is None:
        return None
    small = cv2.resize(im, (9, 8), interpolation=cv2.INTER_AREA)
    bits = (small[:, 1:] > small[:, :-1]).flatten()
    return int("".join("1" if b else "0" for b in bits), 2)


def _ham(a, b):
    return bin(a ^ b).count("1")


def _read_label(path):
    """-> list of (class_id, xc, yc, w, h) normalised. Polygon (segmentation) lines are converted to boxes."""
    rows = []
    if path is None:
        return rows
    for line in path.read_text(errors="ignore").splitlines():
        v = line.split()
        if len(v) < 5:
            continue
        try:
            c, nums = int(float(v[0])), [float(x) for x in v[1:]]
        except ValueError:
            continue
        if len(nums) > 4:                                    # polygon: x1 y1 x2 y2 ...
            xs, ys = nums[0::2], nums[1::2]
            x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
            nums = [(x0 + x1) / 2, (y0 + y1) / 2, x1 - x0, y1 - y0]
        rows.append((c, *nums[:4]))
    return rows


def cmd_inspect(a):
    root = Path(a.dataset)
    pairs = _pairs(root)
    if not pairs:
        raise SystemExit(f"no images found under {root}")
    names = _read_names(root)
    n_img, n_lab, bg = len(pairs), 0, 0
    per_class, areas, splits = Counter(), defaultdict(list), Counter()
    hashes = defaultdict(list)
    bad_ids = 0
    for img, lab, split in pairs:
        splits[split] += 1
        hashes[hashlib.md5(img.read_bytes()).hexdigest()].append(split)
        rows = _read_label(lab)
        if lab is None:
            continue
        n_lab += 1
        bg += not rows
        for c, _x, _y, w, h in rows:
            per_class[c] += 1
            areas[c].append(w * h)
            if names and c >= len(names):
                bad_ids += 1
    cname = lambda c: names[c] if names and c < len(names) else f"class{c}"
    total = sum(per_class.values())
    print(f"\nDataset: {root}")
    print(f"  images: {n_img}   with label file: {n_lab}   empty/background: {bg}   splits: {dict(splits)}")
    print(f"  class names found: {names if names else 'NONE (no data.yaml / classes.txt)'}")
    print(f"  total boxes: {total}\n")
    print(f"  {'class':22s}{'boxes':>8s}{'median size':>14s}{'tiny<0.5%':>11s}{'huge>60%':>10s}")
    for c in sorted(per_class):
        ar = sorted(areas[c])
        med = ar[len(ar) // 2]
        tiny = sum(x < 0.005 for x in ar) / len(ar)
        huge = sum(x > 0.60 for x in ar) / len(ar)
        print(f"  {cname(c):22s}{per_class[c]:8d}{med:13.1%}{tiny:11.0%}{huge:10.0%}")
    print("\nWarnings:")
    warned = False
    for c in sorted(per_class):
        ar = areas[c]
        if sum(x > 0.60 for x in ar) / len(ar) > 0.3:
            print(f"  - '{cname(c)}': over 30% of boxes cover most of the image. That is image-level tagging, not object boxes;"
                  " it cannot teach a detector where a damaged car or a door is.")
            warned = True
        if per_class[c] < 100:
            print(f"  - '{cname(c)}': only {per_class[c]} boxes, too few to learn from reliably.")
            warned = True
    dup = sum(len(v) - 1 for v in hashes.values() if len(v) > 1)
    leak = sum(1 for v in hashes.values() if len(set(v)) > 1)
    if dup:
        print(f"  - {dup} exact-duplicate images ({leak} appear in more than one split, which inflates validation scores)."
              " Near-duplicates (same video, neighbouring frames) are NOT detected here.")
        warned = True
    try:
        tr = [h for img, _l, sp in pairs if sp in ("train", "all") for h in [_dhash(img)] if h is not None]
        va = [h for img, _l, sp in pairs if sp in ("val", "valid", "test") for h in [_dhash(img)] if h is not None]
        if tr and va:
            near = sum(1 for h in va if any(_ham(h, t) <= NEAR_DUP for t in tr))
            print(f"  - near-copy check: {near} of {len(va)} validation images ({near / len(va):.0%}) look almost identical to a "
                  "training image (e.g. neighbouring video frames)." + (" Validation scores will be too optimistic;"
                  " use remap --dedupe." if near / len(va) > 0.05 else ""))
            warned = warned or near > 0
    except ImportError:
        pass
    if bad_ids:
        print(f"  - {bad_ids} boxes use class ids that don't exist in the class list.")
        warned = True
    if n_lab < n_img:
        print(f"  - {n_img - n_lab} images have no label file at all (different from an empty label file).")
        warned = True
    if not warned:
        print("  none found (this does NOT check licence, image sources, or label accuracy)")
    print("\nStill do by hand: read the licence on the dataset page, find out where the images came from, and look at"
          " inspect_samples.jpg to judge label quality.")
    try:
        import cv2
        import numpy as np
        pool = [(i, l) for i, l, _ in pairs if l is not None and _read_label(l)]
        random.Random(0).shuffle(pool)
        tiles = []
        for img, lab in pool[:12]:
            im = cv2.imread(str(img))
            if im is None:
                continue
            h, w = im.shape[:2]
            for c, xc, yc, bw, bh in _read_label(lab):
                p1, p2 = (int((xc - bw / 2) * w), int((yc - bh / 2) * h)), (int((xc + bw / 2) * w), int((yc + bh / 2) * h))
                cv2.rectangle(im, p1, p2, (0, 255, 0), max(2, w // 300))
                cv2.putText(im, cname(c), (p1[0], max(15, p1[1] - 4)), cv2.FONT_HERSHEY_SIMPLEX, max(0.5, w / 900), (0, 255, 255), 2)
            tiles.append(cv2.resize(im, (400, 300)))
        if tiles:
            while len(tiles) % 4:
                tiles.append(np.zeros_like(tiles[0]))
            rows = [np.hstack(tiles[i:i + 4]) for i in range(0, len(tiles), 4)]
            cv2.imwrite("inspect_samples.jpg", np.vstack(rows))
            print("wrote inspect_samples.jpg (12 random annotated images)")
    except ImportError:
        print("(install opencv-python to also get inspect_samples.jpg)")


def cmd_remap(a):
    root, out = Path(a.dataset), Path(a.out)
    names = _read_names(root)
    mapping = {}
    for item in a.map.split(","):
        src, _, dst = item.partition("=")
        src, dst = src.strip(), dst.strip()
        if dst not in CLASSES:
            raise SystemExit(f"'{dst}' is not one of your classes {CLASSES}")
        if src.isdigit():
            mapping[int(src)] = CLASSES.index(dst)
        elif names and src in names:
            mapping[names.index(src)] = CLASSES.index(dst)
        else:
            raise SystemExit(f"source class '{src}' not found. Dataset classes: {names}")
    sp_map = {"train": "train", "all": "train", "val": "val", "valid": "val", "test": "val"}
    for sp in ("train", "val"):
        (out / "images" / sp).mkdir(parents=True, exist_ok=True)
        (out / "labels" / sp).mkdir(parents=True, exist_ok=True)
    kept = skipped_partial = near_dropped = 0
    boxes = Counter()
    train_hashes = []
    if a.dedupe:
        for img, _l, split in _pairs(root):
            if sp_map[split] == "train":
                h = _dhash(img)
                if h is not None:
                    train_hashes.append(h)
    for img, lab, split in _pairs(root):
        if lab is None:
            continue
        if a.dedupe and sp_map[split] == "val":
            h = _dhash(img)
            if h is not None and any(_ham(h, t) <= a.near_dup for t in train_hashes):
                near_dropped += 1
                continue
        rows = _read_label(lab)
        lines, dropped = [], False
        for c, x, y, w, h in rows:
            if c in mapping:
                lines.append(f"{mapping[c]} {x:.6f} {y:.6f} {w:.6f} {h:.6f}")
                boxes[CLASSES[mapping[c]]] += 1
            else:
                dropped = True
        if dropped and not a.keep_partial:       # an unlabeled real object would teach the model it is "background"
            skipped_partial += 1
            continue
        dst = sp_map[split]
        stem = f"{a.tag}{img.stem}"
        shutil.copy2(img, out / "images" / dst / f"{stem}{img.suffix.lower()}")
        (out / "labels" / dst / f"{stem}.txt").write_text("\n".join(lines))
        kept += 1
    _write_data_yaml(out)
    print(f"kept {kept} images; skipped {skipped_partial} that contained classes you did not map "
          f"(use --keep-partial to keep them, but unlabeled objects hurt training)")
    if a.dedupe:
        print(f"removed {near_dropped} validation images that were near-copies of training images")
    print("boxes per class:", dict(boxes))
    print(f"wrote {out / 'data.yaml'}. To combine with your own data, copy these train/val files into dataset/ (the "
          f"--tag prefix avoids name clashes).")


def cmd_holdout(a):
    """Write <dataset>/holdout.yaml: the same dataset WITHOUT images that are frames (or mirrored frames) of the given
    test videos. Train on it when you want to measure the model on those videos: a model that has seen a clip's frames
    in training only proves it memorised them."""
    import cv2
    root = Path(a.dataset)
    vids = [Path(v) for v in a.videos.split(",")]
    if Path(a.videos).is_dir():
        vids = sorted(p for p in Path(a.videos).rglob("*") if p.suffix.lower() in VIDEO_EXT)
    seen = set()
    for v in vids:
        cap, i = cv2.VideoCapture(str(v)), 0
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            if i % 2 == 0:
                small = cv2.resize(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY), (9, 8), interpolation=cv2.INTER_AREA)
                for g in (small, small[:, ::-1]):
                    seen.add(int("".join("1" if b else "0" for b in (g[:, 1:] > g[:, :-1]).flatten()), 2))
            i += 1
    seen = list(seen)
    scene = _SceneMatcher(vids) if a.scenes else None
    lists, dropped = {"train": [], "val": []}, Counter()
    for n, (img, lab, split) in enumerate(_pairs(root)):
        sp = "train" if split in ("train", "all") else "val"
        h = _dhash(img)
        if lab is None or (h is not None and any(_ham(h, t) <= a.near_dup for t in seen)) or (scene and scene.matches(img)):
            dropped[sp] += lab is not None
            if a.dropped and lab is not None:
                Path(a.dropped).mkdir(parents=True, exist_ok=True)
                shutil.copy2(img, Path(a.dropped) / img.name)
            continue
        lists[sp].append(img.resolve().as_posix())
        if scene and n % 500 == 499:
            print(f"  checked {n + 1} images, removed {sum(dropped.values())} so far", flush=True)
    for sp, files in lists.items():
        (root / f"holdout_{sp}.txt").write_text("\n".join(files))
    yaml = f"path: {root.resolve().as_posix()}\ntrain: holdout_train.txt\nval: holdout_val.txt\nnames:\n"
    yaml += "".join(f"  {i}: {n}\n" for i, n in enumerate(_read_names(root) or CLASSES))
    (root / "holdout.yaml").write_text(yaml)
    print(f"{len(vids)} test videos -> removed {dropped['train']} train + {dropped['val']} val images that are their frames")
    print(f"kept {len(lists['train'])} train, {len(lists['val'])} val. Train with:  python dataset_tools.py train --data {root / 'holdout.yaml'}")


class _SceneMatcher:
    """Is this image the same camera view as one of the test videos? Public accident datasets are cut from the same
    YouTube compilations as most test clips and ship rotated / noised / cropped copies, which a frame hash misses.
    ORB keypoints matched with a RANSAC homography recognise the scene itself, at any moment of the clip."""

    def __init__(self, videos, every_s=4.0):
        import cv2
        self.cv2, self.orb = cv2, cv2.ORB_create(600)
        self.bf, self.keys = cv2.BFMatcher(cv2.NORM_HAMMING), []
        for v in videos:
            cap = cv2.VideoCapture(str(v))
            step, i = max(1, int((cap.get(cv2.CAP_PROP_FPS) or 25.0) * every_s)), 0
            while True:
                ok, frame = cap.read()
                if not ok:
                    break
                if i % step == 0:
                    for view in (frame, cv2.flip(frame, 1)):        # datasets also ship mirrored copies
                        k = self._features(view)
                        if k is not None:
                            self.keys.append(k)
                i += 1
        print(f"scene check: {len(self.keys)} reference views from {len(videos)} test videos", flush=True)

    def _features(self, img):
        cv2 = self.cv2
        g = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY) if img.ndim == 3 else img
        g = cv2.medianBlur(cv2.resize(g, (640, 640)), 3)            # same shape for all; blur kills salt-and-pepper noise
        mask = cv2.rectangle(g * 0, (0, 80), (640, 640), 255, -1)   # ignore the top strip: channel logos, timestamps
        kp, des = self.orb.detectAndCompute(g, mask)
        if des is None or len(kp) < 30:
            return None
        return des, [k.pt for k in kp]

    def matches(self, path, need=18):
        cv2 = self.cv2
        img = cv2.imread(str(path))
        f = self._features(img) if img is not None else None
        if f is None:
            return False
        des, pts = f
        import numpy as np
        for kdes, kpts in self.keys:
            good = [m[0] for m in self.bf.knnMatch(des, kdes, k=2) if len(m) == 2 and m[0].distance < 0.75 * m[1].distance]
            if len(good) < need:
                continue
            src = np.float32([pts[m.queryIdx] for m in good])
            dst = np.float32([kpts[m.trainIdx] for m in good])
            _h, inl = cv2.findHomography(src, dst, cv2.RANSAC, 6.0)
            if inl is not None and int(inl.sum()) >= need:
                return True
        return False


def cmd_parquet(a):
    """Hugging Face object-detection parquet (columns: image, objects{bbox [x, y, w, h] in pixels, category},
    width, height) -> a YOLO dataset folder with a train/val split and data.yaml."""
    import pyarrow.parquet as pq
    out, names = Path(a.out), [n.strip() for n in a.names.split(",")]
    for sp in ("train", "val"):
        (out / "images" / sp).mkdir(parents=True, exist_ok=True)
        (out / "labels" / sp).mkdir(parents=True, exist_ok=True)
    n = Counter()
    for batch in pq.ParquetFile(a.file).iter_batches(batch_size=64):
        for row in batch.to_pylist():
            data = (row["image"] or {}).get("bytes")
            if not data:
                continue
            w, h = float(row["width"]), float(row["height"])
            lines = []
            for (x, y, bw, bh), c in zip(row["objects"]["bbox"], row["objects"]["category"]):
                if bw > 1 and bh > 1 and int(c) < len(names):
                    lines.append(f"{int(c)} {(x + bw / 2) / w:.6f} {(y + bh / 2) / h:.6f} {min(bw / w, 1):.6f} {min(bh / h, 1):.6f}")
            sp = "val" if int(hashlib.md5(str(row["image_id"]).encode()).hexdigest(), 16) % 100 < a.val * 100 else "train"
            stem = f"{a.tag}{int(row['image_id']):06d}"
            (out / "images" / sp / f"{stem}{'.png' if data[:4] == bytes([137, 80, 78, 71]) else '.jpg'}").write_bytes(data)
            (out / "labels" / sp / f"{stem}.txt").write_text("\n".join(lines))
            n[sp] += 1
            n["boxes"] += len(lines)
            n["background"] += not lines
    yaml = f"path: {out.resolve().as_posix()}\ntrain: images/train\nval: images/val\nnames:\n"
    (out / "data.yaml").write_text(yaml + "".join(f"  {i}: {c}\n" for i, c in enumerate(names)))
    print(f"wrote {n['train']} train + {n['val']} val images, {n['boxes']} boxes, {n['background']} images without any box")
    print(f"next:  python dataset_tools.py inspect --dataset {out}")


def _write_data_yaml(out):
    yaml = f"path: {out.resolve().as_posix()}\ntrain: images/train\nval: images/val\nnames:\n"
    yaml += "".join(f"  {i}: {n}\n" for i, n in enumerate(CLASSES))
    (out / "data.yaml").write_text(yaml)


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("frames", help="extract frames from videos")
    p.add_argument("--videos", required=True)
    p.add_argument("--out", default="raw")
    p.add_argument("--every", type=float, default=0.5, help="seconds between candidate frames")
    p.add_argument("--min-sharp", type=float, default=60.0, help="skip blurry frames below this sharpness")
    p.add_argument("--min-change", type=float, default=4.0, help="skip frames too similar to the last kept one")
    p.set_defaults(fn=cmd_frames)

    p = sub.add_parser("autolabel", help="pre-label normal vehicles with a pretrained YOLO")
    p.add_argument("--images", default="raw")
    p.add_argument("--weights", default="yolo26s.pt")
    p.add_argument("--conf", type=float, default=0.35)
    p.add_argument("--overwrite", action="store_true")
    p.set_defaults(fn=cmd_autolabel)

    p = sub.add_parser("split", help="train/val split by whole clip + data.yaml")
    p.add_argument("--images", default="raw")
    p.add_argument("--out", default="dataset")
    p.add_argument("--val", type=float, default=0.2)
    p.add_argument("--seed", type=int, default=0)
    p.set_defaults(fn=cmd_split)

    p = sub.add_parser("train", help="train your model (sized for a 4 GB laptop GPU)")
    p.add_argument("--data", default="dataset/data.yaml")
    p.add_argument("--weights", default="yolo26s.pt", help="starting point (transfer learning)")
    p.add_argument("--epochs", type=int, default=80)
    p.add_argument("--imgsz", type=int, default=640)
    p.add_argument("--batch", type=int, default=8, help="lower to 4 if you run out of GPU memory")
    p.add_argument("--workers", type=int, default=0,
                   help="extra data-loading processes: 1-2 is about twice as fast, but each needs ~2 GB of free RAM on "
                        "Windows and the run HANGS at epoch 1 if that is missing (close other programs first)")
    p.add_argument("--resume", help="path to an interrupted run's weights/last.pt to continue it")
    p.set_defaults(fn=cmd_train)

    p = sub.add_parser("shrink", help="downscale a dataset's images (faster epochs, far less RAM)")
    p.add_argument("--dataset", required=True)
    p.add_argument("--out", default="converted_small")
    p.add_argument("--max-side", type=int, default=960, help="longest image side in pixels")
    p.set_defaults(fn=cmd_shrink)

    p = sub.add_parser("inspect", help="report what is really inside a YOLO-format dataset you downloaded")
    p.add_argument("--dataset", required=True)
    p.set_defaults(fn=cmd_inspect)

    p = sub.add_parser("remap", help="convert a downloaded dataset's classes to yours")
    p.add_argument("--dataset", required=True)
    p.add_argument("--map", required=True, help='e.g. "Accident=damaged_vehicle,car=car" (names or ids)')
    p.add_argument("--out", default="converted")
    p.add_argument("--tag", default="ext_", help="prefix for copied file names")
    p.add_argument("--keep-partial", action="store_true", help="keep images that contain unmapped classes")
    p.add_argument("--dedupe", action="store_true", help="drop validation images that are near-copies of training images")
    p.add_argument("--near-dup", type=int, default=NEAR_DUP,
                   help="how similar counts as a near-copy, 0-64 bits (default 8). Fixed-camera footage looks alike "
                        "even when frames differ: if --dedupe removes too many, lower it")
    p.set_defaults(fn=cmd_remap)

    p = sub.add_parser("holdout", help="exclude training images that are frames of your test videos (honest evaluation)")
    p.add_argument("--dataset", required=True)
    p.add_argument("--videos", required=True, help="folder of test videos, or a comma-separated list of files")
    p.add_argument("--near-dup", type=int, default=10, help="how similar counts as the same frame, 0-64 bits")
    p.add_argument("--scenes", action="store_true",
                   help="also remove images showing the same camera VIEW as a test video (rotated / noised / other "
                        "moments of the clip). Slower; use it for public accident datasets")
    p.add_argument("--dropped", help="copy the removed images into this folder so you can look at what was removed")
    p.set_defaults(fn=cmd_holdout)

    p = sub.add_parser("parquet", help="convert a Hugging Face object-detection .parquet file to a YOLO dataset folder")
    p.add_argument("--file", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--names", default="accident", help="class names in id order, comma-separated")
    p.add_argument("--val", type=float, default=0.1)
    p.add_argument("--tag", default="hf_", help="prefix for the image file names")
    p.set_defaults(fn=cmd_parquet)

    a = ap.parse_args()
    a.fn(a)


if __name__ == "__main__":
    main()
