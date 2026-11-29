# accisense_core (phase 1, side project)

Not used by the live system. `detect_accidents.py` (one process per camera, started by the camera gateway) is unchanged.

Rust module for Python (PyO3) that reads every camera in **one** process and hands Python batches of the newest
frames, so one YOLO call serves many cameras.

- `src/lib.rs`: `StreamManager`. One ffmpeg reader per camera (RTSP over TCP, or a file played at real time and looped),
  newest frame only, reconnects with a growing wait (2 to 30 s), optional GPU decoding (`hwaccel=True`).
- `src/sched.rs`: who goes into the next batch: fresh frame, per-camera rate cap (`max_fps x (1 + priority)`),
  higher priority first, then the camera that waited longest.
- `multicam.py`: demo loop: batched YOLO11s + one ByteTrack tracker per camera (tracking stays in Python).

## Build and run

```
cd sjroad_v2\rust_core
..\venv\Scripts\python -m maturin build --release -i ..\venv\Scripts\python.exe
..\venv\Scripts\python -m pip install --force-reinstall --no-deps target\wheels\accisense_core-0.1.0-cp310-abi3-win_amd64.whl
cd ..
venv\Scripts\python rust_core\multicam.py test_videos\test_video_1.mp4 test_videos\test_video_2.mp4 --seconds 15
```

GNU Rust toolchain: keep `C:\msys64\ucrt64\bin` on PATH. Scheduler tests:
`rustc --edition 2021 --test src/sched.rs -o target/sched_test.exe && target\sched_test.exe`

## First measurements (RTX 3050 Laptop, 4 GB; 1280x720 frames; YOLO11s at 640; 12 fps cap per camera)

| Cameras | Per camera | Frame age when YOLO sees it | GPU memory (peak) |
| --- | --- | --- | --- |
| 2 | 11.0 fps | 42 ms | 121 MB |
| 4 | 10.9 fps | 61 ms | 169 MB |
| 6 | 10.7 fps | 81 ms | 221 MB |

Vehicle detection and tracking only: the damage model (YOLO26m) and the accident logic are not in this loop yet, so the
full pipeline will serve fewer cameras. For comparison, today's one-process-per-camera detector needs about 1 GB of GPU
memory per camera.

## Next

- Phase 1b: add the damage model to the batch and measure again.
- Phase 2: alert processing in Rust (replaces upload_supabase.py).
- Phase 3: accident logic and severity in Rust, checked against detect_accidents.py on test_videos/ and labels.csv
  before anything switches over.
