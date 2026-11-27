"""FP16 TensorRT engines on TensorRT 11 without nvidia-modelopt (no Python 3.14 build): Ultralytics writes the FP16
ONNX itself, and the step that would call ModelOpt is pointed at that file. argv: weights..."""
import sys
from pathlib import Path
from ultralytics import YOLO
import ultralytics.utils.export.engine as eng

eng.modelopt_quantize_onnx = lambda onnx_file, *a, **k: str(Path(onnx_file).with_suffix(".fp16.onnx"))
for w in sys.argv[1:]:
    f = Path(YOLO(w).export(format="onnx", quantize=16, dynamic=True, imgsz=640, device=0))
    f.replace(f.with_suffix(".fp16.onnx"))
    print("EXPORTED", YOLO(w).export(format="engine", quantize=16, dynamic=True, imgsz=640, batch=1, device=0), flush=True)
