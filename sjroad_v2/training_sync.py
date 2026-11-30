"""Collects the incidents operators answered in the dashboard ("Real accident" / "False alarm") as test and training
material. The camera gateway runs it every 10 minutes (primary gateway only); by hand:  venv\\Scripts\\python training_sync.py

  training/incidents/real/<id>.mp4          the incident's clip (10 s before to 15 s after the crash)
  training/incidents/false_alarm/<id>.mp4
  labels_reviewed_real.csv                  crash set rows   (evaluate.py --labels labels_reviewed_real.csv)
  labels_reviewed_false.csv                 no-accident rows (evaluate.py --labels labels_reviewed_false.csv)

The CSVs are rebuilt from the answers every run, so a changed or removed answer moves or drops the clip. Answers
are not trained on automatically: retraining runs on a schedule and goes live only when the test sets improve.
"""
import csv
import sys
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


if __name__ == "__main__":
    try:
        main()
    except (requests.RequestException, SystemExit) as error:
        print(f"! training sync failed: {error}")
        sys.exit(1)
