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

Watch the whole scanner work (every camera's AI view tiled in one window, q to quit):

```
venv\Scripts\python rust_core\pipeline.py A=test_videos\test_video_1.mp4 B=test_videos\test_video_6.mp4 C=test_videos\test_video_2.mp4 --show --no-clips --no-sound
```

Video files play in real time like a camera, so a frame the GPU is too slow for is skipped. To check every frame instead
(like `detect_accidents.py --no-show`, on the video's own clock, no rate cap), add `--every-frame`. One camera,
RTX 3050: test_video_1 27.5 fps (22.4 in real-time mode), test_video_4 and test_video_6 25.5 fps, 0 frames skipped,
all crashes caught (test_video_4's motorcycle crash is missed below ~30 fps of video). Live cameras are unaffected.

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

## Status (30 Nov 2026)

Everything below runs; the live system still uses detect_accidents.py + upload_supabase.py.

| Part | File | Check |
| --- | --- | --- |
| Streams + scheduler | src/lib.rs, src/sched.rs | 4 scheduler tests; gathers each batch across cameras (`gather_ms`) |
| Crash engine, severity, triage | src/engine.rs | `parity.py`: identical alerts and notes to the Python engine on all 17 labelled clips, ~15x faster |
| Alert upload | uploader/ (`accisense-upload.exe`) | dry run builds the same row as upload_supabase.py |
| Whole scanner | pipeline.py | 3 file cameras ~10 fps each; over RTSP (local MediaMTX): crash caught, impact sound counted, AI-vision clip saved, AI view streamed, survived a 6 s camera drop |
| Gateway | gateway/app/src/scan.rs | `sjroad_v2\gateway\scanner.txt` containing `rust` runs pipeline.py + the Rust uploader instead of one detector per camera (off by default) |

## Frame rate matters (measured)

Tracking needs frames close together. Replaying the crash clips with every Nth frame:

| Clip | 30 fps | 15 fps | 10 fps |
| --- | --- | --- | --- |
| test_video_1 (cars) | caught | caught | caught |
| test_video_6 (car hits motorcycle) | caught | caught (tracker match_thresh 0.9) | 2 of 3 frame offsets |
| test_video_4 (car stops on a motorcycle) | caught | missed | missed |

So pipeline.py runs quiet cameras at 10 fps and gives a camera where two vehicles are close 3x that (30 fps) for 3 s.
On the RTX 3050 laptop that is about one camera at full rate: motorcycle crashes like test_video_4 need a GPU with room
for every camera at full rate (or TensorRT models, not yet checked for accuracy).

## Speed-ups tried and rejected (30 Nov 2026, RTX 3050 Laptop)

| Idea | Result | Kept? |
| --- | --- | --- |
| TensorRT FP16 vehicle model (yolo11s.engine), evaluate.py on labels.csv | 34/43 crashes instead of 35 (misses test.mp4) | no |
| TensorRT FP16 damage model (accm.engine) | 34/43 and 1 false alarm (test_video_5) | no |
| Skip damage-model looks when no vehicle braked hard and no site is open (`AccidentEngine.damage_wanted`, `parity.py --gate`) | 42% fewer looks, but loses the 334 s crash in test_video_14; skipping every other such look still loses it (damage sites must start before the brake) | no (method kept for experiments) |
| Damage model on its own thread (results 1-3 frames late) | Accuracy unchanged (`parity.py --lag 1/2/3`: all 17 clips identical), but no speed gain: one camera `--every-frame`, alternating runs, 35-39 fps with and without; the GPU is the limit, a thread only shares it | no |
| GPU video decoding (`--hwaccel`), 3 file cameras for 40 s | CPU 25% to 15%, but AI throughput 30.5 to 24.7 frames/s: decoding competes with the models on this GPU | off by default |

The quiet-camera cap (`--max-fps 10`, 3x for 3 s when two vehicles are close) stays the main way to fit more cameras.
On a bigger GPU, GPU decoding and TensorRT are worth re-checking with evaluate.py.

## Next

- Run pipeline.py on the real cameras through the gateway (scanner.txt) before switching for good.
