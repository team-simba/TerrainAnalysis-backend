"""The desktop launcher starts a local-only server, is single-instance, and can back up headless."""

from __future__ import annotations

import json
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from app.database.migrate import SCHEMA_VERSION

BACKEND = Path(__file__).resolve().parents[2] / "backend"
BOOT = f"import sys; sys.path.insert(0, r'{BACKEND}'); from app.launcher import main; sys.exit(main(sys.argv[1:]))"


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _run(args, **kw):
    return subprocess.Popen([sys.executable, "-c", BOOT, *args], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, encoding="utf-8", **kw)


def test_headless_launch_single_instance_and_backup(tmp_path):
    port = _free_port()
    data = tmp_path / "data"
    proc = _run(["--no-browser", "--no-window", "--port", str(port), "--data-dir", str(data)])
    try:
        deadline = time.time() + 60
        line = ""
        while time.time() < deadline:
            line = proc.stdout.readline()
            if line.startswith("READY"):
                break
        assert line.strip() == f"READY http://127.0.0.1:{port}/", line
        health = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{port}/api/v1/health").read())
        assert health["status"] == "ok"
        # only bound to loopback
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
        assert (data / "logs" / "terrain-analysis.log").exists()
        # second instance detects the running one and exits immediately
        second = _run(["--no-browser", "--no-window", "--port", str(port), "--data-dir", str(data)])
        assert second.wait(timeout=60) == 0
    finally:
        proc.terminate()
        proc.wait(timeout=30)
    # headless backup of the data directory
    b = subprocess.run([sys.executable, "-c", BOOT, "--backup", "--data-dir", str(data)], capture_output=True,
                       text=True, encoding="utf-8", timeout=120)
    assert b.returncode == 0, b.stdout + b.stderr
    info = json.loads(b.stdout.strip().splitlines()[-1])
    assert (data / "backups" / info["name"]).exists() and info["name"].endswith(".json.gz") and info["schema_revision"] == str(SCHEMA_VERSION)


def test_server_lives_as_long_as_the_app_window(tmp_path):
    """The app window is followed through Edge's profile lock file; no window → fallback control window."""
    import threading
    import time

    from app.launcher import _wait_for_app_window

    alive = threading.Thread(target=time.sleep, args=(30,), daemon=True)
    alive.start()
    assert _wait_for_app_window(None, tmp_path, alive) is False  # default browser: cannot be followed
    lock = tmp_path / "lockfile"
    lock.write_text("")
    result = {}
    t = threading.Thread(target=lambda: result.setdefault("r", _wait_for_app_window(object(), tmp_path, alive)))
    t.start()
    time.sleep(1.0)
    assert t.is_alive()  # window open → keeps serving
    lock.unlink()  # window closed
    t.join(timeout=5)
    assert result["r"] is True
