#!/usr/bin/env bash
# Caches + scans everything the before/after comparison needs (GPU), one step at a time (this PC runs out of RAM
# when two GPU jobs overlap). Run from sjroad_v2:  bash run_eval_v2.sh
set -e
PY=venv/Scripts/python
SETS="labels.csv labels_normal.csv labels_cam009.csv labels_live_real.csv labels_fa_test.csv labels_cam010_normal_test.csv eval_fa_train_cached.csv"
[ -f accm_v2.pt ] || cp runs/detect/accm_neg/weights/best.pt accm_v2.pt
echo "== tracking + old crash-scene model scans for clips not cached yet"
$PY scan_cache.py --track --weights accm.pt --labels labels_fa_test.csv labels_cam010_normal_test.csv labels_live_real.csv
echo "== new crash-scene model scans"
$PY scan_cache.py --weights accm_v2.pt --labels $SETS
echo "== done"
