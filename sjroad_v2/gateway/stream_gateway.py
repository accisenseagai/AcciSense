"""AcciSense stream gateway: keeps MediaMTX pulling every camera an admin gave an RTSP address in the dashboard,
and tells the dashboard where to watch each one and whether it is up.

Every few seconds it:
  1. reads cameras and their RTSP addresses from Supabase (service key, from ../supabase.env, like upload_supabase.py),
  2. adds, changes or removes the matching MediaMTX paths through MediaMTX's local API (127.0.0.1:9997),
  3. writes each camera's browser address (https://<gateway>/<stream name>/index.m3u8) and live/offline status,
  4. checks in, so Settings > Integrations shows the gateway as running.

MediaMTX forgets API changes when it restarts; the next pass puts them back.
Stream names are "<camera id>-<random>": the HLS port is public through the tunnel, and only signed-in staff can
read the random part (cameras.stream_url). Names are kept in gateway_state.json next to this script.

Run:  python stream_gateway.py            (keeps running; Ctrl+C stops)
      python stream_gateway.py --once     (one pass, then exit: for testing)
"""
import argparse
import hashlib
import json
import os
import re
import secrets
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote, unquote

import requests

HERE = Path(__file__).resolve().parent
STATE_FILE = HERE / "gateway_state.json"
API = os.environ.get("MEDIAMTX_API", "http://127.0.0.1:9997")


def load_env():
    env_file = HERE.parent / "supabase.env"
    if env_file.exists():
        for line in env_file.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                key, value = line.split("=", 1)
                os.environ.setdefault(key.strip(), value.strip().strip('"'))
    url, key = os.environ.get("SUPABASE_URL", "").rstrip("/"), os.environ.get("SUPABASE_SERVICE_KEY", "")
    if not url or not key:
        raise SystemExit("Set SUPABASE_URL and SUPABASE_SERVICE_KEY (environment or sjroad_v2/supabase.env).")
    return url, key


class Supabase:
    def __init__(self, url, key):
        self.url = url
        self.s = requests.Session()
        self.s.headers["apikey"] = key
        if key.startswith("eyJ"):          # legacy JWT keys also go in Authorization; sb_secret_ keys must not
            self.s.headers["Authorization"] = f"Bearer {key}"

    def get(self, table, query):
        r = self.s.get(f"{self.url}/rest/v1/{table}?{query}", timeout=15)
        r.raise_for_status()
        return r.json()

    def patch(self, table, query, body):
        r = self.s.patch(f"{self.url}/rest/v1/{table}?{query}", json=body, headers={"Prefer": "return=minimal"}, timeout=15)
        r.raise_for_status()


class MediaMTX:
    def __init__(self, base):
        self.base = base.rstrip("/")
        self.s = requests.Session()

    def call(self, method, path, body=None):
        r = self.s.request(method, f"{self.base}{path}", json=body, timeout=10)
        if r.status_code >= 400:
            raise RuntimeError(f"MediaMTX {method} {path}: HTTP {r.status_code} {r.text.strip()[:200]}")
        return r.json() if r.content and "json" in r.headers.get("Content-Type", "") else None

    def configured(self):
        return {item["name"]: item for item in self.call("GET", "/v3/config/paths/list?itemsPerPage=1000")["items"]}

    def available(self):
        return {item["name"]: bool(item.get("available", item.get("ready"))) for item in self.call("GET", "/v3/paths/list?itemsPerPage=1000")["items"]}


def load_state():
    try:
        return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        return {"streams": {}}


def save_state(state):
    STATE_FILE.write_text(json.dumps(state, indent=2), encoding="utf-8")


def now_iso():
    return datetime.now(timezone.utc).isoformat()


RTSP_URL = re.compile(r"^(rtsps?)://(?:(.*)@)?([^@/]+)(/.*)?$", re.I)


def normalize_rtsp(url):
    """Percent-encode the username and password, so a password typed as-is ("p@ss#1") still works.
    Already-encoded credentials stay as they are. The host is whatever follows the last "@"."""
    match = RTSP_URL.match(url.strip())
    if not match or match.group(2) is None:
        return url.strip()
    scheme, userinfo, host, path = match.groups()
    user, sep, password = userinfo.partition(":")
    encode = lambda part: quote(unquote(part), safe="")
    return f"{scheme}://{encode(user)}{sep}{encode(password) if sep else ''}@{host}{path or ''}"


def fingerprint(conf):
    return hashlib.sha256(json.dumps(conf, sort_keys=True).encode()).hexdigest()[:16]


def link_stats(mtx, name, state):
    """The camera's own connection, from MediaMTX's RTSP counters: state, last error, bitrate and packet loss
    since the previous reading."""
    try:
        source = mtx.call("GET", f"/v3/paths/static-sources/get/{quote(name)}") or {}
    except RuntimeError:
        source = {}
    counters = source.get("typeSpecific") or {}
    now = {"t": time.time(), "bytes": counters.get("inboundBytes", 0), "packets": counters.get("inboundRTPPackets", 0),
           "lost": counters.get("inboundRTPPacketsLost", 0)}
    before = state.setdefault("link_counters", {}).get(name)
    state["link_counters"][name] = now
    stats = {"state": source.get("state") or "unknown", "error": source.get("lastError") or None, "checked_at": now_iso()}
    # counters restart with MediaMTX: only compare readings that went forward
    if before and now["t"] > before["t"] and now["bytes"] >= before["bytes"] and now["packets"] >= before["packets"]:
        stats["kbps"] = round((now["bytes"] - before["bytes"]) * 8 / 1000 / (now["t"] - before["t"]))
        got, lost = now["packets"] - before["packets"], max(0, now["lost"] - before["lost"])
        stats["loss_pct"] = round(100 * lost / (got + lost), 1) if got + lost else 0.0
    return stats


def check_public(gateway):
    """Does the address saved in the dashboard reach this PC's MediaMTX? Every MediaMTX answer carries
    "Server: mediamtx", so a wrong address (another site, a typo, Funnel off) is caught even when it answers."""
    result = {"url": gateway, "ok": False, "error": None, "checked_at": now_iso()}
    try:
        response = requests.get(gateway + "/", timeout=8, allow_redirects=False)
        if response.headers.get("Server", "").lower() == "mediamtx":
            result["ok"] = True
        else:
            result["error"] = f"It answers (HTTP {response.status_code}), but not as this gateway. Check the address, or run: tailscale funnel --bg 8888"
    except requests.exceptions.SSLError:
        result["error"] = "Its HTTPS certificate is not valid. With Tailscale, turn on HTTPS for the tailnet."
    except requests.RequestException:
        result["error"] = "Nothing answers at this address. Check it, and that Tailscale Funnel is on (tailscale funnel --bg 8888)."
    return result


def sync(db, mtx, state, log):
    settings = (db.get("alert_settings", "select=stream_gateway_url&id=eq.1") or [{}])[0]
    gateway = (settings.get("stream_gateway_url") or "").rstrip("/")
    cameras = {c["id"]: c for c in db.get("cameras", "select=id,stream_url,status&removed_at=is.null")}
    sources = {s["camera_id"]: s for s in db.get("camera_sources", "select=camera_id,rtsp_url,rtsp_tcp") if s["camera_id"] in cameras}

    streams = state["streams"]                     # camera id -> stream name (MediaMTX path)
    for cam in sources:
        streams.setdefault(cam, f"{cam}-{secrets.token_hex(6)}")

    # 1. MediaMTX paths: add new cameras, update changed ones, remove cameras that lost their RTSP address.
    # MediaMTX hides passwords when it lists its config, so what was sent is remembered as a fingerprint instead.
    applied = state.setdefault("applied", {})      # stream name -> fingerprint of the settings last sent
    configured = mtx.configured()
    wanted = {}
    for cam, src in sources.items():
        wanted[streams[cam]] = {"source": normalize_rtsp(src["rtsp_url"]), "sourceOnDemand": False,   # always pulling: status is real
                                "rtspTransport": "tcp" if src.get("rtsp_tcp", True) else "automatic"}
    for name, conf in wanted.items():
        sent = fingerprint(conf)
        if name not in configured:                 # new, or MediaMTX restarted and forgot it
            mtx.call("POST", f"/v3/config/paths/add/{quote(name)}", conf)
            log(f"added {name}")
        elif applied.get(name) != sent:
            mtx.call("PATCH", f"/v3/config/paths/patch/{quote(name)}", conf)
            log(f"updated {name}")
        applied[name] = sent
    for cam in [c for c in streams if c not in sources]:
        name = streams.pop(cam)
        applied.pop(name, None)
        if name in configured:
            mtx.call("DELETE", f"/v3/config/paths/delete/{quote(name)}")
            log(f"removed {name}")

    # 2. the dashboard: where to watch, and whether the camera is up (a "maintenance" status set by hand is kept)
    up = mtx.available()
    for cam, camera in cameras.items():
        change = {}
        if cam in sources:
            url = f"{gateway}/{streams[cam]}/index.m3u8" if gateway else None
            if url and camera.get("stream_url") != url:
                change["stream_url"] = url
            status = "live" if up.get(streams[cam]) else "offline"
            if camera.get("status") in ("live", "offline", None) and camera.get("status") != status:
                change["status"] = status
        elif gateway and (camera.get("stream_url") or "").startswith(gateway + "/"):
            change["stream_url"] = None              # its RTSP address was removed: stop pointing at the gateway
            change["link_stats"] = None
        if change:
            db.patch("cameras", f"id=eq.{quote(cam)}", change)
            log(f"{cam}: {change}")

    # 3. camera link health for the dashboard's signal bars, written every 30 s (not logged: it changes every time)
    written = state.setdefault("link_written", {})
    for cam in sources:
        if time.time() - written.get(cam, 0) >= 30:
            db.patch("cameras", f"id=eq.{quote(cam)}", {"link_stats": link_stats(mtx, streams[cam], state)})
            written[cam] = time.time()
    for cam in [c for c in written if c not in sources]:
        written.pop(cam)

    # 4. the public address, checked when it changes and once a minute
    checkin = {"stream_gateway_seen_at": now_iso()}
    last = state.get("public_check") or {}
    if gateway and (last.get("url") != gateway or time.time() - state.get("public_checked", 0) >= 60):
        check = check_public(gateway)
        if check["ok"] != last.get("ok") or check["url"] != last.get("url"):
            log(f"public address {gateway}: {'reachable' if check['ok'] else check['error']}")
        state["public_check"], state["public_checked"] = check, time.time()
        checkin["stream_gateway_check"] = check
    elif not gateway and last:
        state.pop("public_check", None)
        checkin["stream_gateway_check"] = None
    db.patch("alert_settings", "id=eq.1", checkin)
    save_state(state)
    if not gateway and sources:
        log("no gateway address yet: set it in the dashboard, Settings > Integrations > Camera gateway")
    return len(sources), sum(1 for cam in sources if up.get(streams[cam]))


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--once", action="store_true", help="one pass, then exit")
    parser.add_argument("--interval", type=float, default=10, help="seconds between passes (default 10)")
    args = parser.parse_args()

    db, mtx, state = Supabase(*load_env()), MediaMTX(API), load_state()
    log = lambda text: print(f"{time.strftime('%H:%M:%S')}  {text}", flush=True)
    log(f"stream gateway: Supabase {db.url}, MediaMTX API {API}")
    last = None
    while True:
        try:
            total, live = sync(db, mtx, state, log)
            if (total, live) != last:
                log(f"{live} of {total} cameras streaming")
                last = (total, live)
        except requests.ConnectionError as error:
            target = "MediaMTX" if API in str(error) or "9997" in str(error) else "Supabase"
            log(f"cannot reach {target}: {'is mediamtx running?' if target == 'MediaMTX' else 'check the internet connection'}")
        except Exception as error:       # keep running: a bad pass is retried on the next one
            log(f"error: {error}")
        if args.once:
            break
        time.sleep(args.interval)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(0)
