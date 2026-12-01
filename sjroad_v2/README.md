# sjroad_v2: AI accident detection for road CCTV

Watches a fixed traffic camera (or video file), tracks vehicles with YOLO + ByteTrack, and flags crashes with a severity and a medical priority. Each alert is saved for a human to review and upload to the backend.

## Files

| File | What it does |
|---|---|
| `detect_accidents.py` | The detector. Run it on a video, RTSP stream or webcam |
| `evaluate.py` | Hit rate and false alarms on labeled real clips (`labels.csv`, `labels_normal.csv`) |
| `test_scenarios.py` | Logic tests on synthetic vehicle tracks. No GPU or video needed |
| `test_upload_supabase.py` | Uploader tests: what counts as already uploaded, one failed upload not stopping the run, newest alerts first within a time limit. No network |
| `dataset_tools.py` | Builds and splits the training dataset for the crash model |
| `export_trt.py` | Exports models to FP16 TensorRT engines (optional, faster on NVIDIA GPUs) |
| `accm.pt` | Trained crash-scene model (YOLO26m), the default `--damage-weights` |
| `damage.pt` | Trained damage-level model, used for severity |
| `labels.csv`, `labels_normal.csv` | Crash times and places in the test clips, and normal-traffic clips |

`yolo11s.pt` (vehicle tracker) downloads itself on first run.

## Run

```
pip install -r requirements.txt
python detect_accidents.py crash.mp4
python detect_accidents.py "rtsp://user:pass@ip:554/stream"
python detect_accidents.py crash.mp4 --no-show      # headless, as fast as possible
python test_scenarios.py
python test_upload_supabase.py
```

The test videos are not in this repository, so `evaluate.py` needs them copied into `test_videos/` first.

## Output for the backend

Every run writes to `incidents/`:

| File | One line per |
|---|---|
| `<time>_<video>_<t>s.jpg` | alert: snapshot with the crash boxed in red |
| `incidents.jsonl` | alert, at the moment it is raised |
| `incidents_final.jsonl` | alert, 10 s later: final severity, medical priority, confidence. Joined to `incidents.jsonl` by `snapshot` |
| `events.jsonl` | detector note (rejected, merged, verified, ...) |
| `runs.jsonl` | video or stream processed: the end-of-run summary |

Works best with a fixed camera. A moving or dashcam view breaks the speed logic.
