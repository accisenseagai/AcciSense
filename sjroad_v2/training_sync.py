"""Collects the incidents operators answered in the dashboard ("Real accident" / "False alarm") as test and training
material. The camera gateway runs it every 10 minutes (primary gateway only); by hand:  venv\\Scripts\\python training_sync.py

  training/incidents/real/<id>.mp4          the incident's clip (10 s before to 15 s after the crash)
  training/incidents/false_alarm/<id>.mp4
  labels_reviewed_real.csv                  crash set rows   (evaluate.py --labels labels_reviewed_real.csv)
  labels_reviewed_false.csv                 no-accident rows (evaluate.py --labels labels_reviewed_false.csv)

It also asks the dashboard's Training page "Is this a vehicle?" about boxes the vehicle detector was unsure of in the
15 s camera samples (training/samples), and collects the answers into training/vehicles/labels.csv.

After each run the new clips are also backed up to Google Drive (drive_sync.py), once this PC has signed in there.

The CSVs are rebuilt from the answers every run, so a changed or removed answer moves or drops the clip. Answers
are not trained on automatically: retraining runs on a schedule and goes live only when the test sets improve.
"""
import csv
import json
import sys
import time
from pathlib import Path
from urllib.parse import quote

import requests

from upload_supabase import CLIP_PRE_S, HERE, Supabase, load_env

OUT = HERE / "training" / "incidents"
VERDICTS = {"real": ("labels_reviewed_real.csv", "vehicle"), "false_alarm": ("labels_reviewed_false.csv", "normal")}


def download(db, ref, path):
    """clips/<name> from Storage (service key) -> path, written whole or not at all."""
    bucket, _, name = ref.partition("/")
    r = db.s.get(f"{db.url}/storage/v1/object/{bucket}/{quote(name)}", timeout=300, stream=True)
    if not r.ok:
        return f"HTTP {r.status_code}"
    part = path.with_suffix(".part")
    with open(part, "wb") as fh:
        for chunk in r.iter_content(1 << 20):
            fh.write(chunk)
    part.replace(path)
    return ""


def main():
    url, key = load_env()
    db = Supabase(url, key, dry_run=False)
    rows = db.get("incidents", "select=id,camera_id,verdict,clip_ref,t_event,location&verdict=not.is.null"
                               "&clip_ref=not.is.null&is_test=is.false&order=id.asc")
    wanted = {}
    for row in rows:
        if row["verdict"] in VERDICTS:
            wanted[OUT / row["verdict"] / f"{row['id']}.mp4"] = row
    for folder in VERDICTS:
        (OUT / folder).mkdir(parents=True, exist_ok=True)
    # answers that changed or were removed: their old copy goes
    for old in OUT.glob("*/*.mp4"):
        if old not in wanted:
            old.unlink()
            print(f"removed {old.parent.name}/{old.name} (answer changed)")
    added = 0
    for path, row in wanted.items():
        if path.exists():
            continue
        error = download(db, row["clip_ref"], path)
        if error:
            print(f"! {row['id']}: clip {row['clip_ref']}: {error}")
            continue
        added += 1
        print(f"collected {row['id']} as {'a real accident' if row['verdict'] == 'real' else 'a false alarm'}")
    for verdict, (name, kind) in VERDICTS.items():
        with open(HERE / name, "w", newline="", encoding="utf-8") as fh:
            w = csv.writer(fh)
            w.writerow(["video", "crash_s", "crash_xy", "type", "note"])
            for path, row in wanted.items():
                if row["verdict"] != verdict or not path.exists():
                    continue
                # the clip starts CLIP_PRE_S before the crash (or at the start of the stream, when that came sooner)
                crash = min(float(row.get("t_event") or CLIP_PRE_S), CLIP_PRE_S) if verdict == "real" else ""
                w.writerow([path.relative_to(HERE).as_posix(), crash, "", kind,
                            f"{row['id']} {row.get('camera_id') or ''} {row.get('location') or ''}, answered in the dashboard".strip()])
    counts = {v: sum(1 for r in wanted.values() if r["verdict"] == v) for v in VERDICTS}
    print(f"training set: {counts['real']} real accident(s), {counts['false_alarm']} false alarm(s); {added} new")
    ask_vehicle_checks(db)
    collect_vehicle_answers(db)


# ---------------------------------------------------------------- "Is this a vehicle?" (the dashboard's Training page)
SAMPLES = HERE / "training" / "samples"
VEHICLES = HERE / "training" / "vehicles"
ASK_PER_RUN = 6            # samples looked at per run (every 10 min): a few new questions, never a flood
ASK_PER_FRAME = 3
ASK_CONF = (0.15, 0.5)     # boxes the detector is unsure about: the live scanner (0.35 at 640 px) misses or doubts them
COCO = {2: "car", 3: "motorcycle", 5: "bus", 7: "truck"}


def upload_jpeg(db, name, image):
    import cv2
    ok, data = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 88])
    if not ok:
        return False
    r = db.s.post(f"{db.url}/storage/v1/object/training/{quote(name)}", data=data.tobytes(), timeout=60,
                  headers={"Content-Type": "image/jpeg", "x-upsert": "true"})
    if not r.ok:
        print(f"! training/{name}: HTTP {r.status_code} {r.text[:120]}")
    return r.ok


def ask_vehicle_checks(db):
    """New 15 s samples -> a few questions about the boxes the vehicle detector was unsure of. Runs on the CPU, so the
    live scanners keep the GPU."""
    done_file = SAMPLES / ".asked.json"
    done = set(json.loads(done_file.read_text())) if done_file.exists() else set()
    new = sorted((p for p in SAMPLES.glob("*/*.mp4") if p.stem not in done), key=lambda p: p.stat().st_mtime)
    new = [p for p in new if time.time() - p.stat().st_mtime > 60][:ASK_PER_RUN]   # skip one still being written
    if not new:
        return
    import cv2
    import numpy as np
    from ultralytics import YOLO
    model = YOLO(str(HERE / "yolo11s.pt") if (HERE / "yolo11s.pt").exists() else "yolo11s.pt")
    asked = 0
    for sample in new:
        done.add(sample.stem)
        cap = cv2.VideoCapture(str(sample))
        cap.set(cv2.CAP_PROP_POS_FRAMES, max(0, int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) // 2))
        ok, frame = cap.read()
        cap.release()
        if not ok:
            continue
        h, w = frame.shape[:2]
        r = model.predict(frame, imgsz=1280, conf=ASK_CONF[0], classes=list(COCO), device="cpu", verbose=False)[0]
        boxes = [(float(c), [float(v) for v in b], int(k)) for b, c, k in zip(r.boxes.xyxy.tolist(), r.boxes.conf.tolist(), r.boxes.cls.tolist())]
        doubtful = sorted([b for b in boxes if b[0] < ASK_CONF[1]], key=lambda b: b[0])[:ASK_PER_FRAME]
        if not doubtful:
            continue
        gray = cv2.cvtColor(cv2.resize(frame, (160, 90), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
        night = float(np.median(gray[:18])) < 48     # same dark-sky rule as the detector (NIGHT_SKY)
        camera = sample.parent.name
        if not upload_jpeg(db, f"{sample.stem}.jpg", frame):
            continue
        rows = []
        for n, (conf, (x1, y1, x2, y2), cls) in enumerate(doubtful):
            bw, bh = x2 - x1, y2 - y1
            # the spot with context: three times the box (at least 200 px), box drawn, at most 480 px wide
            side = max(200.0, 3 * max(bw, bh))
            cx, cy = (x1 + x2) / 2, (y1 + y2) / 2
            X1, Y1 = int(max(0, cx - side / 2)), int(max(0, cy - side / 2))
            X2, Y2 = int(min(w, cx + side / 2)), int(min(h, cy + side / 2))
            crop = frame[Y1:Y2, X1:X2].copy()
            cv2.rectangle(crop, (int(x1 - X1), int(y1 - Y1)), (int(x2 - X1), int(y2 - Y1)), (0, 220, 255), 2)
            scale = 480 / max(crop.shape[:2])
            if scale < 1:
                crop = cv2.resize(crop, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
            elif scale > 1.5:
                crop = cv2.resize(crop, None, fx=min(scale, 3), fy=min(scale, 3), interpolation=cv2.INTER_CUBIC)
            item = f"{sample.stem}_{n}"
            if not upload_jpeg(db, f"{item}.jpg", crop):
                continue
            why = [w_ for w_, on in (("night", night), ("far away", bw < 0.04 * w), ("unsure", conf < 0.3)) if on]
            rows.append({"id": item, "kind": "vehicle_check", "camera_id": camera, "image_ref": f"training/{item}.jpg",
                         "frame_ref": f"training/{sample.stem}.jpg", "box": [round(v, 1) for v in (x1, y1, x2, y2)],
                         "guess": COCO[cls], "confidence": round(conf, 3), "note": ", ".join(why) or None})
        if rows:
            db.insert("training_items", rows, "id")
            asked += len(rows)
    done_file.write_text(json.dumps(sorted(done)))
    if asked:
        print(f"asked {asked} new vehicle question(s) on the Training page")


def collect_vehicle_answers(db):
    """Answered questions -> training/vehicles/labels.csv (frame, box, the detector's guess, the answer), the material for
    fine-tuning the vehicle detector on these cameras (yes = a box to learn, no = a hard negative)."""
    rows = db.get("training_items", "select=id,camera_id,frame_ref,box,guess,confidence,answer,answer_class"
                                    "&kind=eq.vehicle_check&answer=in.(yes,no)&order=id.asc")
    VEHICLES.mkdir(parents=True, exist_ok=True)
    frames = VEHICLES / "frames"
    frames.mkdir(exist_ok=True)
    for row in rows:
        local = frames / row["frame_ref"].split("/")[-1]
        if not local.exists():
            download(db, row["frame_ref"], local)
    with open(VEHICLES / "labels.csv", "w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(["frame", "x1", "y1", "x2", "y2", "detector_guess", "confidence", "answer", "vehicle_type", "camera", "item"])
        for row in rows:
            w.writerow([f"frames/{row['frame_ref'].split('/')[-1]}", *row["box"], row["guess"], row["confidence"], row["answer"],
                        row["answer_class"] or (row["guess"] if row["answer"] == "yes" else ""), row["camera_id"], row["id"]])
    yes = sum(1 for r in rows if r["answer"] == "yes")
    print(f"vehicle answers: {yes} vehicle(s), {len(rows) - yes} not a vehicle")


def backup_to_drive():
    """New clips and labels -> Google Drive (drive_sync.py), once this PC has signed in there. A Drive problem never
    fails the training sync itself: the clips stay here and go up on the next run."""
    import drive_sync
    if not drive_sync.TOKEN.exists():
        return
    try:
        drive_sync.sync(quiet=True)
    except Exception as error:      # network, expired sign-in, quota: report it, retry next time
        print(f"! Google Drive backup skipped: {error}")


if __name__ == "__main__":
    try:
        main()
    except (requests.RequestException, SystemExit) as error:
        print(f"! training sync failed: {error}")
        sys.exit(1)
    backup_to_drive()
