"""vtype_experiment.py - one vehicle-type classifier candidate (loop experiment, not part of the repo yet).

    venv\\Scripts\\python.exe vtype_experiment.py NAME IMGSZ EPOCHS MIN_PER_CLASS [BASE]

Copies vehicle_types/data to vehicle_types/exp_NAME with train classes oversampled (files repeated) up to
MIN_PER_CLASS, trains BASE (default yolo11n-cls.pt) and prints the same test score as vehicle_types.py score.
Test crops are never touched.
"""
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SRC = HERE / "vehicle_types" / "data"


def build(dst, min_per_class):
    if dst.exists():
        shutil.rmtree(dst)
    for split in ("train", "val", "test"):
        for d in (SRC / split).iterdir():
            out = dst / split / d.name
            out.mkdir(parents=True)
            files = sorted(d.glob("*.jpg"))
            for f in files:
                shutil.copy2(f, out / f.name)
            if split == "train" and files:
                k = 0
                while len(files) * (k + 1) < min_per_class:   # repeat the class until it has enough examples
                    k += 1
                    for f in files:
                        shutil.copy2(f, out / f"{f.stem}__r{k}.jpg")


def score(weights, imgsz):
    from ultralytics import YOLO
    model = YOLO(weights)
    right = total = 0
    per = {}
    for d in sorted((SRC / "test").iterdir()):
        for f in d.glob("*.jpg"):
            got = model.names[int(model.predict(str(f), imgsz=imgsz, verbose=False)[0].probs.top1)]
            total += 1
            right += got == d.name
            a, b = per.get(d.name, (0, 0))
            per[d.name] = (a + (got == d.name), b + 1)
    print(f"SCORE {weights}: {right}/{total} ({100 * right / max(total, 1):.1f}%)")
    for k, (a, b) in per.items():
        if b:
            print(f"  {k:12s} {a:3d}/{b:3d}")


if __name__ == "__main__":
    name, imgsz, epochs, min_n = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
    base = sys.argv[5] if len(sys.argv) > 5 else "yolo11n-cls.pt"
    dst = HERE / "vehicle_types" / f"exp_{name}"
    build(dst, min_n)
    from ultralytics import YOLO
    model = YOLO(base)
    model.train(data=str(dst), epochs=epochs, imgsz=imgsz, batch=32, workers=0, patience=15, device=0, seed=0,
                project=str((HERE / "runs" / "classify").resolve()), name=f"vtype_{name}", exist_ok=True)
    score(str(Path(model.trainer.save_dir) / "weights" / "best.pt"), imgsz)
