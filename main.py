"""Portable Windows desktop launcher for Work Process Tracker.

Zero-install architecture compatible with Windows 11 and Windows 10:
- Stores SQLite database right next to the executable in `data/work_tracker.db`
  (automatically falls back to %LOCALAPPDATA% if launched from a read-only dir).
- Starts a local loopback HTTP server on an ephemeral free port (no firewall prompt).
- Opens a clean standalone desktop app window via Edge `--app` (built into Win11
  and Win10) or Chrome `--app`, with automatic default-browser fallback.
- Shuts down cleanly when the app window closes (no lingering background process).
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import webbrowser
from pathlib import Path

from app.database import TrackerDatabase
from app.server import TrackerHTTPServer


def resolve_app_base_dir() -> Path:
    """Return directory containing the .exe (frozen) or main.py (source)."""
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


def resolve_data_dir() -> Path:
    """Prefer portable `<app_dir>/data`; fallback to `%LOCALAPPDATA%` if read-only."""
    portable = resolve_app_base_dir() / "data"
    try:
        portable.mkdir(parents=True, exist_ok=True)
        probe = portable / ".write_test"
        probe.write_text("ok", encoding="utf-8")
        probe.unlink(missing_ok=True)
        return portable
    except OSError:
        local_app = Path(os.environ.get("LOCALAPPDATA", tempfile.gettempdir()))
        fallback = local_app / "WorkProcessTracker" / "data"
        fallback.mkdir(parents=True, exist_ok=True)
        return fallback


def find_chromium_app_browser() -> Path | None:
    """Locate Microsoft Edge (preferred on Win11/Win10) or Google Chrome."""
    candidates: list[Path] = []

    if os.name == "nt":
        try:
            import winreg

            for exe_name in ("msedge.exe", "chrome.exe"):
                for hive in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
                    try:
                        with winreg.OpenKey(
                            hive,
                            rf"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{exe_name}",
                        ) as key:
                            val, _ = winreg.QueryValueEx(key, "")
                            if val:
                                candidates.append(Path(val))
                    except OSError:
                        pass
        except ImportError:
            pass

        env_pf86 = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
        env_pf = os.environ.get("ProgramFiles", r"C:\Program Files")
        env_local = os.environ.get("LOCALAPPDATA", "")

        candidates.extend(
            [
                Path(env_pf86) / "Microsoft" / "Edge" / "Application" / "msedge.exe",
                Path(env_pf) / "Microsoft" / "Edge" / "Application" / "msedge.exe",
                Path(env_local) / "Microsoft" / "Edge" / "Application" / "msedge.exe",
                Path(env_pf) / "Google" / "Chrome" / "Application" / "chrome.exe",
                Path(env_pf86) / "Google" / "Chrome" / "Application" / "chrome.exe",
                Path(env_local) / "Google" / "Chrome" / "Application" / "chrome.exe",
            ]
        )

    for exe in ("msedge", "chrome", "chromium"):
        found = shutil.which(exe)
        if found:
            candidates.append(Path(found))

    for path in candidates:
        if path.is_file():
            return path
    return None


def launch_desktop_window(url: str, data_dir: Path) -> subprocess.Popen | None:
    """Open URL as a standalone desktop app window; fallback to default browser."""
    browser = find_chromium_app_browser()
    if browser is not None:
        profile_dir = data_dir / "browser_profile"
        profile_dir.mkdir(parents=True, exist_ok=True)
        args = [
            str(browser),
            f"--app={url}",
            f"--user-data-dir={profile_dir}",
            "--window-size=1480,920",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-extensions",
        ]
        creationflags = 0
        if os.name == "nt":
            creationflags = subprocess.CREATE_NO_WINDOW
        try:
            return subprocess.Popen(args, creationflags=creationflags)
        except OSError:
            pass

    webbrowser.open(url)
    return None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Work Process Tracker")
    parser.add_argument("--port", type=int, default=0, help="Port to bind (0 = auto)")
    parser.add_argument("--db", type=str, default=None, help="Custom SQLite database path")
    parser.add_argument("--headless", action="store_true", help="Run HTTP server without opening window")
    args = parser.parse_args(argv)

    data_dir = resolve_data_dir()
    db_path = Path(args.db) if args.db else (data_dir / "work_tracker.db")
    db = TrackerDatabase(db_path)

    server = TrackerHTTPServer(("127.0.0.1", args.port), db)
    actual_port = server.server_address[1]
    url = f"http://127.0.0.1:{actual_port}/"

    server_thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.3}, daemon=True)
    server_thread.start()

    if not getattr(sys, "frozen", False):
        print(f"Work Process Tracker running at {url}")
        print(f"Database: {db_path}")

    proc: subprocess.Popen | None = None
    try:
        if args.headless:
            while not server.shutdown_event.is_set():
                time.sleep(0.5)
        else:
            proc = launch_desktop_window(url, data_dir)
            # Monitor both browser process exit and UI heartbeat lifecycle
            while True:
                time.sleep(0.5)
                if server.should_exit_from_lifecycle(idle_timeout_seconds=25.0):
                    break
                if proc is not None and proc.poll() is not None:
                    # Wait briefly in case browser handed off to an existing process
                    time.sleep(1.5)
                    if not server.ever_connected or (time.monotonic() - server.last_heartbeat) > 5.0:
                        break
    except KeyboardInterrupt:
        pass
    finally:
        server.shutdown()
        server.server_close()
        db.close()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
