"""Phase 1 demo (side project, the live system does not use it): many cameras in ONE process.

accisense_core (Rust) reads every stream and hands over batches of the newest frames; YOLO runs once per batch; each
camera keeps its own ByteTrack tracker (tracking stays in Python). The accident logic is not here yet (phase 3), so this
measures how many cameras one GPU can serve, against today's one detect_accidents.py process per camera.

  venv\\Scripts\\python rust_core\\multicam.py test.mp4 test_videos\\test_video_1.mp4 --seconds 20
  venv\\Scripts\\python rust_core\\multicam.py CAM-1=rtsp://user:pass@cam1/stream CAM-2=rtsp://... --max-fps 12

Video files play at real time and loop, standing in for cameras. Prints per-camera frame rates, how stale frames were
when YOLO saw them, and GPU memory.
"""
import argparse
import json
import time
from collections import defaultdict
from pathlib import Path

import accisense_core
import numpy as np
import torch
from ultralytics import YOLO
from ultralytics.trackers.byte_tracker import BYTETracker
from ultralytics.utils import IterableSimpleNamespace
from ultralytics.utils.checks import check_yaml

CLASSES = [0, 2, 3, 5, 7]   # same as detect_accidents.py: person (riders), car, motorcycle, bus, truck


def load_yaml(path):
    try:
        from ultralytics.utils import YAML
        return YAML.load(path)
    except ImportError:   # older ultralytics
        from ultralytics.utils import yaml_load
        return yaml_load(path)


def tracker():
    return BYTETracker(IterableSimpleNamespace(**load_yaml(check_yaml("bytetrack.yaml"))))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("sources", nargs="+", help="NAME=rtsp://... or a video file (named after the file)")
    ap.add_argument("--seconds", type=float, default=20)
    ap.add_argument("--batch", type=int, default=8, help="most frames per YOLO call")
    ap.add_argument("--max-fps", type=float, default=12, help="frames per second per camera (0 = all that arrive)")
    ap.add_argument("--weights", default="yolo11s.pt")
    ap.add_argument("--imgsz", type=int, default=640)
    ap.add_argument("--size", default="1280x720", help="frames are scaled to this before YOLO")
    ap.add_argument("--hwaccel", action="store_true", help="decode on the GPU (NVDEC)")
    ap.add_argument("--json", help="also write the summary here")
    args = ap.parse_args()

    width, height = (int(v) for v in args.size.lower().split("x"))
    mgr = accisense_core.StreamManager()
    names = []
    for i, src in enumerate(args.sources):
        name, sep, url = src.partition("=")
        name, url = (name, url) if sep and "://" not in name else (f"{Path(src).stem}-{i}", src)
        mgr.add(name, url, width=width, height=height, hwaccel=args.hwaccel)
        names.append(name)

    model = YOLO(args.weights)
    gpu = torch.cuda.is_available()
    # warm up before the clock starts: the first call loads the model onto the GPU (seconds). No half=: in this
    # ultralytics it is deprecated and makes the predictor set itself up again, which cost about 5 s a call.
    model.predict([np.zeros((height, width, 3), np.uint8)] * min(args.batch, len(names)), imgsz=args.imgsz, verbose=False)
    trackers = {n: tracker() for n in names}
    done = defaultdict(int)
    staleness = defaultdict(float)
    tracked = defaultdict(int)
    batches, batch_frames = 0, 0
    if gpu:
        torch.cuda.reset_peak_memory_stats()

    print(f"{len(names)} cameras, batch up to {args.batch}, {args.max_fps or 'all'} fps each, {args.weights}")
    start = last_report = time.time()
    while time.time() - start < args.seconds:
        batch = mgr.next_batch(max_batch=args.batch, timeout_ms=200, max_fps=args.max_fps)
        if not batch:
            continue
        frames = [b[3] for b in batch]
        results = model.predict(frames, imgsz=args.imgsz, classes=CLASSES, conf=0.1, verbose=False)
        now = time.time()
        for (cam, _seq, at, frame), res in zip(batch, results):
            tracks = trackers[cam].update(res.boxes.cpu().numpy(), frame)
            tracked[cam] = len(tracks)
            done[cam] += 1
            staleness[cam] += now - at
        batches += 1
        batch_frames += len(batch)
        if now - last_report >= 5:
            last_report = now
            el = now - start
            print(f"  {el:5.1f} s  " + "  ".join(f"{n}: {done[n] / el:4.1f} fps" for n in names))

    elapsed = time.time() - start
    stats = mgr.stats()
    mgr.close()
    summary = {
        "cameras": len(names), "seconds": round(elapsed, 1), "weights": args.weights, "max_fps": args.max_fps,
        "avg_batch": round(batch_frames / max(batches, 1), 2),
        "total_fps": round(sum(done.values()) / elapsed, 1),
        "gpu_peak_mb": round(torch.cuda.max_memory_allocated() / 2**20) if gpu else None,
        "per_camera": {n: {"fps": round(done[n] / elapsed, 1), "avg_frame_age_ms": round(1000 * staleness[n] / max(done[n], 1)),
                           "tracks_now": tracked[n], "received": stats.get(n, {}).get("received"),
                           "skipped": stats.get(n, {}).get("dropped"), "status": stats.get(n, {}).get("status")} for n in names},
    }
    print(json.dumps(summary, indent=2))
    if args.json:
        Path(args.json).write_text(json.dumps(summary, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
