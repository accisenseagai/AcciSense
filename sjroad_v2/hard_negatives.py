"""hard_negatives.py - turn the live false alarms operators marked in the dashboard into training and test material.

    python hard_negatives.py split        # labels_fa_train.csv / labels_fa_test.csv / labels_cam010_normal_test.csv
    python hard_negatives.py frames       # accident_ds_neg/: CAM frames the crash-scene model wrongly fires on (no labels)
    python hard_negatives.py train        # fine-tune the crash-scene model on them (-> runs/detect/accm_neg*/weights)
    python hard_negatives.py profile      # camera_profiles.json: cameras whose motion alerts need the model to agree

Why a split by TIME: the false alarms of one camera are the same street, the same parked tricycles and the same stalls
all day. A model trained on some of a morning's frames and tested on the rest of that morning has seen the test scenes.
So everything before SPLIT_AT is training material and everything after it is only ever used to measure:
  labels_fa_test.csv             false alarms raised after SPLIT_AT (by the detector code of that time)
  labels_cam010_normal_test.csv  the 15 s camera samples (normal traffic, never flagged) after SPLIT_AT
CAM-009's reviewed false alarms are left out of training: labels_cam009.csv already tests those same evenings.

The frames: in each training clip, the moments where the crash-scene model (SCAN_WEIGHTS) reports an "accident" box
with at least FIRE_CONF become background images (an image with an empty label file = "nothing to find here"), plus a
few random moments per clip and from the normal-traffic samples, so the model also sees the street at rest.
"""
import csv
import datetime as dt
import json
import random
import sys
from pathlib import Path

import cv2
import numpy as np

import detect_accidents as da

HERE = Path(__file__).resolve().parent
SPLIT_AT = dt.datetime(2026, 12, 1, 10, 0)     # local time; the detector code of 1 Dec 09:20 went live after this
TRAIN_CAMERAS = {"CAM-010"}
FIRE_CONF = 0.30          # an accident box at least this sure = a frame the model got wrong
PER_CLIP_FIRE = 6         # at most this many "fired" frames per clip, at least MIN_GAP_S apart
PER_CLIP_RANDOM = 2       # plus this many random frames per clip
MIN_GAP_S = 1.0
SAMPLE_EVERY_S = 3.0      # normal-traffic samples: one frame every this many seconds
OUT = HERE / "accident_ds_neg"


def alert_index():
    """training clip name -> live alert record (matched by file size: the training clip is the uploaded clip)."""
    by_size = {}
    for f in (HERE / "incidents_live").glob("*/incidents.jsonl"):
        for line in f.read_text(encoding="utf-8").splitlines():
            if line.strip():
                r = json.loads(line)
                p = f.parent / r.get("clip", "")
                if r.get("clip") and p.exists():
                    r["camera"] = f.parent.name
                    by_size.setdefault(p.stat().st_size, []).append(r)
    out = {}
    for clip in (HERE / "training" / "incidents" / "false_alarm").glob("*.mp4"):
        hit = by_size.get(clip.stat().st_size, [])
        if len(hit) == 1:
            out[clip.stem] = hit[0]
    return out


def sample_time(p):
    return dt.datetime.strptime("_".join(p.stem.split("_")[1:3]), "%Y%m%d_%H%M%S")


def cmd_split():
    idx = alert_index()
    rows = list(csv.DictReader(open(HERE / "labels_reviewed_false.csv", newline="")))
    train, test, skipped = [], [], 0
    for r in rows:
        rec = idx.get(Path(r["video"]).stem)
        if rec is None:
            skipped += 1
            continue
        when = dt.datetime.fromtimestamp(rec["t_event"])
        if when >= SPLIT_AT:
            test.append(r)
        elif rec["camera"] in TRAIN_CAMERAS:
            train.append(r)
    fields = ["video", "crash_s", "crash_xy", "type", "note"]
    for name, sel in (("labels_fa_train.csv", train), ("labels_fa_test.csv", test)):
        with open(HERE / name, "w", newline="") as fh:
            w = csv.DictWriter(fh, fields)
            w.writeheader()
            w.writerows(sel)
    samples = sorted((HERE / "training" / "samples").glob("*/*.mp4"))
    later = [p for p in samples if sample_time(p) >= SPLIT_AT]
    with open(HERE / "labels_cam010_normal_test.csv", "w", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(fields)
        for p in later:
            w.writerow([p.relative_to(HERE).as_posix(), "", "", "normal",
                        f"no accident: {p.parent.name} 15 s sample {sample_time(p):%d %b %H:%M} (never flagged)"])
    print(f"false alarms: {len(train)} train (before {SPLIT_AT:%d %b %H:%M}, {', '.join(sorted(TRAIN_CAMERAS))}), "
          f"{len(test)} test (after), {skipped} not matched to a live alert")
    print(f"normal samples: {len(later)} test clips after the split, {len(samples) - len(later)} before (training)")


def fired_frames(video, fps, n_frames):
    """Frame numbers where the crash-scene model reported an accident box >= FIRE_CONF (from evaluate.py's cache)."""
    m = Path(da.SCAN_WEIGHTS)
    cache = HERE / "cache" / f"{video.stem}_dmg_{m.stem}_{int(m.stat().st_mtime)}_s{da.IMGSZ}.npz"
    if not cache.exists():
        return None
    boxes = np.load(cache, allow_pickle=True)["boxes"]
    hits = [k for k, b in enumerate(boxes) if b is not None and any(float(x[4]) >= FIRE_CONF for x in b)]
    picked, last = [], -1e9
    for k in hits:
        if k - last >= MIN_GAP_S * fps:
            picked.append(k)
            last = k
    if len(picked) > PER_CLIP_FIRE:
        picked = [picked[i] for i in np.linspace(0, len(picked) - 1, PER_CLIP_FIRE).round().astype(int)]
    return picked


def grab(video, frame_numbers, prefix, out):
    cap, saved = cv2.VideoCapture(str(video)), []
    for k in sorted(set(frame_numbers)):
        cap.set(cv2.CAP_PROP_POS_FRAMES, k)
        ok, frame = cap.read()
        if not ok:
            continue
        name = f"{prefix}_{k:05d}.jpg"
        cv2.imwrite(str(out / "images" / name), frame, [cv2.IMWRITE_JPEG_QUALITY, 92])
        (out / "labels" / name.replace(".jpg", ".txt")).write_text("")
        saved.append((out / "images" / name).resolve().as_posix())
    return saved


def cmd_frames():
    rng = random.Random(0)
    (OUT / "images").mkdir(parents=True, exist_ok=True)
    (OUT / "labels").mkdir(parents=True, exist_ok=True)
    files, n_fired, missing = [], 0, 0
    for r in csv.DictReader(open(HERE / "labels_fa_train.csv", newline="")):
        v = HERE / r["video"]
        cap = cv2.VideoCapture(str(v))
        fps, n = cap.get(cv2.CAP_PROP_FPS) or 25.0, int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        cap.release()
        fired = fired_frames(v, fps, n)
        if fired is None:
            missing += 1
            fired = []
        n_fired += len(fired)
        rand = rng.sample(range(n), min(PER_CLIP_RANDOM, n))
        files += grab(v, fired + rand, v.stem, OUT)
    for p in sorted((HERE / "training" / "samples").glob("*/*.mp4")):
        if sample_time(p) >= SPLIT_AT:
            continue
        cap = cv2.VideoCapture(str(p))
        fps, n = cap.get(cv2.CAP_PROP_FPS) or 25.0, int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        cap.release()
        files += grab(p, range(0, n, max(1, round(SAMPLE_EVERY_S * fps))), p.stem, OUT)
    (OUT / "train.txt").write_text("\n".join(files))
    base = HERE / "accident_ds"
    yaml = (f"# holdout_plus + {len(files)} CAM-010 background frames before {SPLIT_AT:%d %b %H:%M} (hard_negatives.py)\n"
            f"path: {HERE.as_posix()}\ntrain:\n  - accident_ds/holdout_train.txt\n  - accident_ds_web/holdout_train.txt\n"
            f"  - accident_ds_neg/train.txt\nval: accident_ds/holdout_val.txt\nnames:\n  0: accident\n")
    (base / "holdout_plus_neg.yaml").write_text(yaml)
    print(f"{len(files)} background frames ({n_fired} where the model fired wrongly) -> {OUT}; "
          f"{missing} clips had no scan cache (run evaluate.py --labels labels_fa_train.csv first)")


SCAN_V2 = "accm_v2.pt"    # the crash-scene model fine-tuned on these cameras' false alarms (hard_negatives.py train)
SCAN_V2_THRESHOLDS = {"DMG_PEAK_CONF": 0.60, "DMG_KEEP_CONF": 0.40, "CORROB_CONF": 0.40, "CORROB_LOOKS": 2}
                          # it is less sure of every crash than accm.pt, so it gets lower thresholds (swept on the
                          # crash clips + the false alarms before the split; measured on the ones after it)
PROFILE_MIN_FA = 10       # a camera with at least this many reviewed false alarms...
PROFILE_MAX_REAL = 0.10   # ...of which at most this share of its reviewed alerts were real, gets 'corroborate'


def cmd_profile():
    """camera_profiles.json from the operators' verdicts: which cameras raise so many false alarms from vehicle motion
    that a motion alert there must be confirmed by the crash-scene model (detect_accidents.py CORROB_*). Rebuilt from
    scratch each run, so a camera whose verdicts change loses or gains its profile."""
    import re
    counts = {}
    for name, verdict in (("labels_reviewed_false.csv", "false"), ("labels_reviewed_real.csv", "real")):
        if not (HERE / name).exists():
            continue
        for r in csv.DictReader(open(HERE / name, newline="")):
            m = re.search(r"CAM-\d+", r.get("note") or "")
            if m:
                counts.setdefault(m[0], {"false": 0, "real": 0})[verdict] += 1
    prof = {}
    for cam, c in sorted(counts.items()):
        share = c["real"] / max(1, c["real"] + c["false"])
        if c["false"] >= PROFILE_MIN_FA and share <= PROFILE_MAX_REAL:
            prof[cam] = {"corroborate": True, "false_alarms": c["false"], "real": c["real"],
                         "scan_weights": SCAN_V2, "thresholds": SCAN_V2_THRESHOLDS,
                         "why": f"{c['false']} alerts marked false alarm and {c['real']} real by operators"}
    (HERE / da.PROFILES_FILE).write_text(json.dumps(prof, indent=2))
    print(f"{da.PROFILES_FILE}: " + (", ".join(f"{k} ({v['why']})" for k, v in prof.items()) or "no camera needs one")
          + " | verdicts per camera: " + ", ".join(f"{k} {v['false']} false / {v['real']} real" for k, v in counts.items()))


def cmd_train():
    """Fine-tune the current crash-scene model on holdout_plus + the background frames: low learning rate, few epochs,
    so it keeps what it knows about crashes and only learns what this street looks like when nothing happened."""
    from ultralytics import YOLO
    epochs = int(sys.argv[2]) if len(sys.argv) > 2 else 12
    model = YOLO(da.SCAN_WEIGHTS)
    model.train(data=str(HERE / "accident_ds" / "holdout_plus_neg.yaml"), epochs=epochs, imgsz=640, batch=4, workers=1,
                lr0=0.002, lrf=0.1, warmup_epochs=1, close_mosaic=3, patience=50, device=0, seed=0,
                project=str((HERE / "runs" / "detect").resolve()), name="accm_neg", exist_ok=False)
    print(f"\ndone: {model.trainer.save_dir}\\weights\\best.pt -> copy to accm_v2.pt, then\n"
          "  python scan_cache.py --weights accm_v2.pt --labels labels.csv labels_normal.csv labels_cam009.csv "
          "labels_fa_test.csv labels_cam010_normal_test.csv\n  python evaluate.py --damage-weights accm_v2.pt --labels ...")


if __name__ == "__main__":
    {"split": cmd_split, "frames": cmd_frames, "train": cmd_train, "profile": cmd_profile}[sys.argv[1] if len(sys.argv) > 1 else "split"]()
