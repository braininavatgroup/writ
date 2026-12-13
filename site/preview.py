#!/usr/bin/env python3
"""Serve site/public for a Conductor Preview button.

Usage: python3 site/preview.py PORT   (PORT may instead come from $PORT)

Binds 127.0.0.1 only, reads only the checked-in page, needs no credentials and
accepts any Host header, so a Tailscale serve host (*.ts.net) can front it.
Runs until stopped. site/test_preview.py starts it in the Check.
"""
from __future__ import annotations

import functools
import http.server
import os
import sys
from pathlib import Path

PUBLIC = Path(__file__).resolve().parent / "public"


def main(argv: list[str]) -> int:
    raw = argv[-1] if argv else os.environ.get("PORT", "")
    if not raw.isdigit() or not 0 < int(raw) < 65536:
        print("usage: python3 site/preview.py PORT (or set PORT)", file=sys.stderr)
        return 2
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(PUBLIC))
    with http.server.ThreadingHTTPServer(("127.0.0.1", int(raw)), handler) as server:
        print(f"Serving {PUBLIC} at http://127.0.0.1:{raw}/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
