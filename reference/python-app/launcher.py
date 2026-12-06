"""Desktop launcher for the packaged (offline) application.

* Starts the FastAPI backend in-process on 127.0.0.1 only.
* Opens the UI in Microsoft Edge "app" mode with a private profile inside the data folder
  (falls back to the default browser).
* The app window is the program: closing it stops the server. No extra control window – only when the UI could
  not be opened as its own window (no Edge), a small Hebrew window keeps the program alive and lets it be closed.
* Single instance: if the app is already running on the configured port, it only opens the UI.

Command line (also used by automated verification):
  TerrainAnalysis.exe [--port N] [--data-dir DIR] [--no-browser] [--no-window] [--backup]
"""

from __future__ import annotations

import argparse
import json
import logging
import logging.handlers
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.request
import webbrowser
from pathlib import Path

APP_TITLE = "חדר ניתוח"


def _parse(argv: list[str] | None) -> argparse.Namespace:
    p = argparse.ArgumentParser(prog="TerrainAnalysis", description="Offline terrain analysis simulator")
    p.add_argument("--port", type=int, default=None)
    p.add_argument("--data-dir", default=None)
    p.add_argument("--no-browser", action="store_true")
    p.add_argument("--no-window", action="store_true", help="headless (no control window)")
    p.add_argument("--backup", action="store_true", help="create a database backup and exit")
    return p.parse_args(argv)


def _offline_environment() -> None:
    # Never let GIS libraries reach the network (grid downloads etc.).
    os.environ["PROJ_NETWORK"] = "OFF"
    os.environ.setdefault("GDAL_HTTP_TIMEOUT", "1")
    os.environ["CPL_VSIL_CURL_ALLOWED_EXTENSIONS"] = ".none"
    os.environ.setdefault("NO_PROXY", "127.0.0.1,localhost")


def _health(port: int, timeout: float = 1.0) -> dict | None:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/v1/health", timeout=timeout) as r:  # noqa: S310
            return json.loads(r.read().decode("utf-8"))
    except Exception:
        return None


def _port_free(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        try:
            s.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _setup_logging(logs_dir: Path) -> None:
    logs_dir.mkdir(parents=True, exist_ok=True)
    from app.main import JsonFormatter

    fh = logging.handlers.RotatingFileHandler(logs_dir / "terrain-analysis.log", maxBytes=5_000_000, backupCount=3,
                                              encoding="utf-8")
    fh.setFormatter(JsonFormatter())
    root = logging.getLogger()
    root.handlers[:] = [fh]
    if sys.stderr is not None:  # console builds / dev runs
        sh = logging.StreamHandler()
        sh.setFormatter(JsonFormatter())
        root.addHandler(sh)
    root.setLevel(logging.INFO)


def _edge() -> str | None:
    for base in (os.environ.get("PROGRAMFILES(X86)"), os.environ.get("PROGRAMFILES"), os.environ.get("LOCALAPPDATA")):
        if base:
            p = Path(base) / "Microsoft" / "Edge" / "Application" / "msedge.exe"
            if p.exists():
                return str(p)
    return shutil.which("msedge")


def open_ui(url: str, data_dir: Path) -> subprocess.Popen | None:
    """Open the UI as an app window (Edge, private profile). Returns the window's process, or None when it was
    handed to the default browser (its lifetime cannot be followed)."""
    edge = _edge()
    if edge:
        profile = data_dir / "browser-profile"
        profile.mkdir(parents=True, exist_ok=True)
        return subprocess.Popen([edge, f"--app={url}", f"--user-data-dir={profile}", "--no-first-run",  # noqa: S603
                                 "--no-default-browser-check", "--disable-sync", "--window-size=1440,900"])
    webbrowser.open(url)
    return None


def _wait_for_app_window(proc: subprocess.Popen | None, profile: Path, server_thread: threading.Thread) -> bool:
    """Serve while the app window is open. Edge re-launches itself (the process we start exits at once), so the
    window is followed through its private profile: Edge holds ``<profile>/lockfile`` while it runs and removes it
    when the last window closes. False when the window cannot be followed (no Edge / never came up) – the caller
    then shows the fallback control window."""
    if proc is None:
        return False
    lock = profile / "lockfile"
    deadline = time.monotonic() + 30
    while not lock.exists():
        if time.monotonic() > deadline or not server_thread.is_alive():
            return False
        time.sleep(0.3)
    while server_thread.is_alive() and lock.exists():
        time.sleep(0.5)
    return True


def _control_window(url: str, data_dir: Path, stop: threading.Event, on_backup) -> None:
    import tkinter as tk
    from tkinter import messagebox

    root = tk.Tk()
    root.title(APP_TITLE)
    root.geometry("440x190")
    root.resizable(False, False)
    font = ("Segoe UI", 11)
    tk.Label(root, text="חדר ניתוח פועל במחשב זה (ללא רשת)", font=("Segoe UI", 12, "bold"), justify="right").pack(pady=(14, 2))
    tk.Label(root, text=url, font=("Consolas", 10), fg="#555").pack()
    tk.Label(root, text="סגירת חלון זה תעצור את המערכת", font=("Segoe UI", 9), fg="#777").pack(pady=(2, 10))
    row = tk.Frame(root)
    row.pack()

    def do_backup():
        try:
            info = on_backup()
            messagebox.showinfo(APP_TITLE, f"הגיבוי נשמר:\n{info['name']}")
        except Exception as exc:  # shown to the user, logged as well
            logging.getLogger("launcher").exception("backup failed")
            messagebox.showerror(APP_TITLE, f"הגיבוי נכשל: {exc}")

    def quit_app():
        stop.set()
        root.destroy()

    for text, cmd in (("יציאה", quit_app), ("יצירת גיבוי", do_backup), ("פתיחת הממשק", lambda: open_ui(url, data_dir))):
        tk.Button(row, text=text, font=font, width=12, command=cmd).pack(side="right", padx=4)
    root.protocol("WM_DELETE_WINDOW", quit_app)

    def poll():
        if stop.is_set():
            root.destroy()
        else:
            root.after(500, poll)

    poll()
    root.mainloop()


def main(argv: list[str] | None = None) -> int:
    args = _parse(argv)
    _offline_environment()
    if args.data_dir:
        os.environ["TA_DATA_DIR"] = args.data_dir
    if args.port:
        os.environ["TA_PORT"] = str(args.port)

    from app.config import get_settings

    get_settings.cache_clear()
    settings = get_settings()
    data_dir = settings.resolved_data_dir
    _setup_logging(settings.logs_dir)
    log = logging.getLogger("launcher")

    if args.backup:
        from app.database.migrate import upgrade_database
        from app.services.backup import create_backup

        upgrade_database()
        print(json.dumps(create_backup("manual"), ensure_ascii=False))
        return 0

    port = settings.port
    if not _port_free(port):
        running = _health(port)
        if running and running.get("status") == "ok":
            log.info("already running", extra={"status": port})
            if not args.no_browser:
                open_ui(f"http://127.0.0.1:{port}/", data_dir)
            return 0
        port = _free_port()
    url = f"http://127.0.0.1:{port}/"

    import uvicorn

    from app.main import app

    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_config=None, access_log=False)
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, name="uvicorn", daemon=True)
    thread.start()
    for _ in range(300):
        if _health(port, 0.5):
            break
        if not thread.is_alive():
            log.error("server failed to start")
            return 2
        time.sleep(0.1)
    log.info("server ready", extra={"path": url})
    if sys.stdout:
        print(f"READY {url}", flush=True)

    window = None if args.no_browser else open_ui(url, data_dir)

    stop = threading.Event()
    if not args.no_window and not args.no_browser and _wait_for_app_window(window, data_dir / "browser-profile", thread):
        log.info("app window closed – stopping")
    elif args.no_window:
        try:
            while thread.is_alive() and not stop.is_set():
                time.sleep(0.5)
        except KeyboardInterrupt:
            pass
    else:
        from app.services.backup import create_backup

        try:
            _control_window(url, data_dir, stop, lambda: create_backup("manual"))
        except Exception:  # no Tk available → keep serving until the process is stopped
            log.exception("control window unavailable; running headless")
            while thread.is_alive():
                time.sleep(0.5)
    server.should_exit = True
    thread.join(timeout=10)
    return 0


if __name__ == "__main__":
    sys.exit(main())
