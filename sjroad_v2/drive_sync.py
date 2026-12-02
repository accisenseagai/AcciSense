"""drive_sync.py - keep a copy of the test and training clips in Google Drive ("AcciSense clips").

    python drive_sync.py login      # once per PC: opens the browser to sign in to the Google account
    python drive_sync.py            # upload what is new or changed (training_sync.py runs this after each sync)
    python drive_sync.py --dry-run  # list what would be uploaded
    python drive_sync.py pull       # another PC: download the clips (and labels) that are missing here

Setup (once): in Google Cloud Console, enable the "Google Drive API", set up the OAuth consent screen (External,
Testing, add your Google account as a test user), create an OAuth client ID of type "Desktop app", download its JSON
and save it here as drive_credentials.json. Then run the login. drive_credentials.json and drive_token.json stay on
this PC (both are git-ignored).

Access: the "drive.file" scope only, so this app sees nothing in the Drive except the files it made itself. The
clips show real streets, people and plates: share the "AcciSense clips" folder with the team only, never by link.
What goes up (same layout as here, so the label CSVs keep working):
    training/incidents/**   the clips operators marked real / false alarm       test_videos/**   normal_videos/**
    training/samples/**     15 s camera samples                                 labels*.csv
    training/vehicles/**    "Is this a vehicle?" frames + labels.csv
Not uploaded: cache/ (rebuilt by evaluate.py), models, incidents_live/ (raw live output).
"""
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
CREDENTIALS = HERE / "drive_credentials.json"
TOKEN = HERE / "drive_token.json"
STATE = HERE / "drive_state.json"          # Drive folder ids + what was uploaded (path -> [file id, size])
SCOPES = ["https://www.googleapis.com/auth/drive.file"]
ROOT_NAME = "AcciSense clips"
TREES = ["training/incidents", "training/samples", "training/vehicles", "test_videos", "normal_videos"]
FOLDER = "application/vnd.google-apps.folder"


def credentials(interactive=False):
    from google.auth.transport.requests import Request
    from google.oauth2.credentials import Credentials
    creds = Credentials.from_authorized_user_file(str(TOKEN), SCOPES) if TOKEN.exists() else None
    if creds and creds.expired and creds.refresh_token:
        creds.refresh(Request())
    elif not (creds and creds.valid):
        if not interactive:
            raise SystemExit("not signed in to Google Drive: run  python drive_sync.py login")
        if not CREDENTIALS.exists():
            raise SystemExit(f"missing {CREDENTIALS.name}: see the setup at the top of drive_sync.py")
        from google_auth_oauthlib.flow import InstalledAppFlow
        creds = InstalledAppFlow.from_client_secrets_file(str(CREDENTIALS), SCOPES).run_local_server(port=0)
    TOKEN.write_text(creds.to_json())
    return creds


def service(interactive=False):
    from googleapiclient.discovery import build
    return build("drive", "v3", credentials=credentials(interactive), cache_discovery=False)


def load_state():
    return json.loads(STATE.read_text()) if STATE.exists() else {"folders": {}, "files": {}}


def up(rel):
    """'training/incidents/real/x.mp4' -> 'training/incidents/real'; 'labels.csv' -> '' (the root folder)"""
    return rel.rsplit("/", 1)[0] if "/" in rel else ""


def folder_id(drive, state, rel):
    """Drive folder for a relative path ('' = the root folder), created on first use."""
    if rel in state["folders"]:
        return state["folders"][rel]
    parent = None if rel == "" else folder_id(drive, state, up(rel))
    name = ROOT_NAME if rel == "" else Path(rel).name
    meta = {"name": name, "mimeType": FOLDER, **({"parents": [parent]} if parent else {})}
    state["folders"][rel] = drive.files().create(body=meta, fields="id").execute()["id"]
    return state["folders"][rel]


def local_files():
    out = [p for t in TREES for p in sorted((HERE / t).rglob("*")) if p.is_file() and not p.name.endswith(".part")]
    return out + sorted(HERE.glob("labels*.csv"))


def sync(dry_run=False, quiet=False):
    from googleapiclient.http import MediaFileUpload
    state = load_state()
    todo = []
    for p in local_files():
        rel = p.relative_to(HERE).as_posix()
        had = state["files"].get(rel)
        if not had or had[1] != p.stat().st_size:
            todo.append((p, rel, had))
    if dry_run or not todo:
        print(f"Google Drive: {len(todo)} file(s) to upload" + ("".join(f"\n  {r}" for _p, r, _h in todo[:50]) if dry_run else ""))
        return 0
    lock = HERE / "drive_sync.lock"     # training_sync.py runs every 10 min; the first upload (~2 GB) takes longer
    import time
    if lock.exists() and time.time() - lock.stat().st_mtime < 3 * 3600:
        print("Google Drive: an upload is still running, skipped this time")
        return 0
    lock.write_text(str(time.time()))
    drive, sent, mb = service(), 0, 0.0
    try:
        for p, rel, had in todo:
            media = MediaFileUpload(str(p), resumable=p.stat().st_size > 5 << 20)
            if had:     # changed (a label CSV rebuilt): new contents for the same Drive file
                drive.files().update(fileId=had[0], media_body=media).execute()
                fid = had[0]
            else:
                parent = folder_id(drive, state, up(rel))
                fid = drive.files().create(body={"name": p.name, "parents": [parent]}, media_body=media, fields="id").execute()["id"]
            state["files"][rel] = [fid, p.stat().st_size]
            sent += 1
            mb += p.stat().st_size / 1e6
            if sent % 25 == 0:
                STATE.write_text(json.dumps(state))     # a long first upload can be stopped and picked up again
                if not quiet:
                    print(f"  {sent}/{len(todo)} uploaded ({mb:.0f} MB)", flush=True)
    finally:
        STATE.write_text(json.dumps(state))
        lock.unlink(missing_ok=True)
    print(f"Google Drive: uploaded {sent} file(s), {mb:.0f} MB, to '{ROOT_NAME}'")
    return sent


def pull():
    """Download the files this app uploaded (from this PC's state or the Drive folder tree) that are missing here."""
    import io
    from googleapiclient.http import MediaIoBaseDownload
    drive, state, got = service(), load_state(), 0
    root = state["folders"].get("") or next((f["id"] for f in drive.files().list(
        q=f"name='{ROOT_NAME}' and mimeType='{FOLDER}' and trashed=false", fields="files(id)").execute()["files"]), None)
    if not root:
        raise SystemExit(f"no '{ROOT_NAME}' folder in this Google account's Drive (made by this app)")
    stack = [(root, "")]
    while stack:
        fid, rel = stack.pop()
        token = None
        while True:
            res = drive.files().list(q=f"'{fid}' in parents and trashed=false", fields="nextPageToken, files(id,name,mimeType,size)",
                                     pageToken=token).execute()
            for f in res["files"]:
                path = f"{rel}/{f['name']}" if rel else f["name"]
                if f["mimeType"] == FOLDER:
                    stack.append((f["id"], path))
                    continue
                dst = HERE / path
                if dst.exists() and dst.stat().st_size == int(f.get("size", -1)):
                    continue
                dst.parent.mkdir(parents=True, exist_ok=True)
                part = dst.with_name(dst.name + ".part")
                with io.FileIO(part, "wb") as fh:
                    dl, done = MediaIoBaseDownload(fh, drive.files().get_media(fileId=f["id"])), False
                    while not done:
                        _status, done = dl.next_chunk()
                part.replace(dst)
                got += 1
            token = res.get("nextPageToken")
            if not token:
                break
    print(f"Google Drive: downloaded {got} file(s)")


if __name__ == "__main__":
    arg = sys.argv[1] if len(sys.argv) > 1 else ""
    if arg == "login":
        service(interactive=True)
        print(f"signed in; the clips go to '{ROOT_NAME}' in this account's Google Drive")
    elif arg == "pull":
        pull()
    else:
        sync(dry_run=arg == "--dry-run")
