"""Builds the downloads into gateway\\dist (and copies them to the dashboard's downloads folder if it is next door):
  AcciSense-Camera-Relay-Mac.zip     for a teammate's Mac next to a far camera (mac-relay\\; the DMG app replaces it)
  AcciSense-Gateway-Windows.zip      accisense-gateway.exe + README.txt
  AcciSense-Relay-Windows.zip        "AcciSense Relay.exe" (app\\target\\release\\accisense-relay.exe) + README.txt, for a teammate's PC
Run from sjroad_v2:  venv\\Scripts\\python.exe gateway\\make_zips.py
The Mac script gets Unix permissions (rwxr-xr-x) and LF line endings in the zip, which a zip made by Windows lacks."""
import shutil
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
DIST = HERE / "dist"


def add(z, path, name, executable=False):
    data = path.read_bytes()
    if path.suffix in (".command", ".txt", ".md"):
        data = data.replace(b"\r\n", b"\n")
        if executable:
            assert b"\r" not in data, f"{path.name} still has CR line endings"
    info = zipfile.ZipInfo(name, date_time=(2026, 11, 29, 12, 0, 0))
    info.compress_type = zipfile.ZIP_DEFLATED
    info.create_system = 3                                   # Unix: macOS reads the permissions below
    info.external_attr = (0o100755 if executable else 0o100644) << 16
    z.writestr(info, data)


def main():
    DIST.mkdir(exist_ok=True)
    mac = DIST / "AcciSense-Camera-Relay-Mac.zip"
    with zipfile.ZipFile(mac, "w") as z:
        add(z, HERE / "mac-relay" / "Start AcciSense Relay.command", "AcciSense Camera Relay/Start AcciSense Relay.command", executable=True)
        add(z, HERE / "mac-relay" / "README.txt", "AcciSense Camera Relay/README.txt")
    win = DIST / "AcciSense-Gateway-Windows.zip"
    with zipfile.ZipFile(win, "w") as z:
        add(z, HERE / "accisense-gateway.exe", "AcciSense Gateway/accisense-gateway.exe")
        info = zipfile.ZipInfo("AcciSense Gateway/README.txt", date_time=(2026, 11, 29, 12, 0, 0))
        z.writestr(info, (
            "AcciSense Camera Gateway (Windows)\r\n\r\n"
            "Put accisense-gateway.exe in the sjroad_v2\\gateway folder (next to the accident detector) and double-click it.\r\n"
            "The window walks through setup: Supabase key, MediaMTX, Tailscale (install, sign in, Funnel).\r\n"
            "It then streams every camera to the dashboard and scans them for accidents. Keep the window open.\r\n\r\n"
            "Run anywhere else, it still streams the cameras but cannot scan them (no detector there).\r\n"
            "Windows SmartScreen may warn the first time (the exe is not signed): More info > Run anyway.\r\n"))
    relay = DIST / "AcciSense-Relay-Windows.zip"
    with zipfile.ZipFile(relay, "w") as z:
        add(z, HERE / "app" / "target" / "release" / "accisense-relay.exe", "AcciSense Relay/AcciSense Relay.exe")
        info = zipfile.ZipInfo("AcciSense Relay/README.txt", date_time=(2026, 11, 29, 12, 0, 0))
        z.writestr(info, (HERE / "relay-windows-README.txt").read_text(encoding="utf-8").replace(chr(10), chr(13) + chr(10)))
    for path in (mac, win, relay):
        names = zipfile.ZipFile(path).namelist()
        assert not any(n.endswith(("supabase.env", "gateway_state.json", "mediamtx.log", "camera.txt")) for n in names), names
        print(f"{path.name}: {path.stat().st_size / 1e6:.1f} MB  {names}")
    site = HERE.parents[1] / "FrontEnd (sjroad_v2)" / "downloads"
    if site.parent.exists():
        site.mkdir(exist_ok=True)
        for path in (mac, win, relay):
            shutil.copy2(path, site / path.name)
        print(f"copied to {site}")


if __name__ == "__main__":
    main()
