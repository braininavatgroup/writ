#!/usr/bin/env python3
"""The Conductor Preview button runs `python3 site/preview.py PORT`; this fails the Check when it stops serving the real page."""
from __future__ import annotations

from pathlib import Path
import contextlib
import os
import socket
import subprocess
import sys
import time
import unittest
import urllib.request

ROOT = Path(__file__).resolve().parent
PREVIEW = [sys.executable, str(ROOT / "preview.py")]


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


@contextlib.contextmanager
def running(port: int, *, port_arg: bool = True):
    env = {**os.environ, "PORT": str(port)}
    proc = subprocess.Popen(PREVIEW + ([str(port)] if port_arg else []), env=env,
                            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    try:
        deadline = time.monotonic() + 15
        while True:
            if proc.poll() is not None:
                raise AssertionError(f"preview exited {proc.returncode}: {proc.stderr.read().decode()}")
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=0.5):
                    break
            except OSError:
                if time.monotonic() > deadline:
                    raise AssertionError("preview never listened")
                time.sleep(0.1)
        yield proc
        assert proc.poll() is None, "preview stopped while it should run until stopped"
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        if proc.stderr:
            proc.stderr.close()


def get(port: int, path: str, host: str | None = None) -> tuple[int, bytes]:
    request = urllib.request.Request(f"http://127.0.0.1:{port}{path}")
    if host:
        request.add_header("Host", host)
    with urllib.request.urlopen(request, timeout=5) as response:
        return response.status, response.read()


class PreviewTests(unittest.TestCase):
    def test_serves_the_real_pages(self) -> None:
        port = free_port()
        with running(port):
            for path, source in (("/", "index.html"), ("/privacy/", "privacy/index.html"),
                                 ("/eula/", "eula/index.html"), ("/site.css", "site.css")):
                status, body = get(port, path)
                self.assertEqual(status, 200, path)
                self.assertEqual(body, (ROOT / "public" / source).read_bytes(), path)
            self.assertIn(b"Download Writ", get(port, "/")[1])

    def test_answers_through_a_tailscale_host(self) -> None:
        port = free_port()
        with running(port):
            status, body = get(port, "/", host="mac.tail1234.ts.net")
            self.assertEqual(status, 200)
            self.assertIn(b"Download Writ", body)

    def test_reads_the_port_from_the_environment(self) -> None:
        port = free_port()
        with running(port, port_arg=False):
            self.assertEqual(get(port, "/")[0], 200)

    def test_rejects_a_missing_port(self) -> None:
        env = {k: v for k, v in os.environ.items() if k != "PORT"}
        result = subprocess.run(PREVIEW, env=env, capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 2)


if __name__ == "__main__":
    unittest.main()
