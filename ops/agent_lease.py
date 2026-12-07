#!/usr/bin/env python3
"""Host adapter 的 lease CLI：DSH/Hermes 可在 session start/end 调用。
不依赖宿主运行时；只走 sidecar 协议。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

ROOT = Path(os.environ.get("BRAIN_ROOT") or Path(__file__).resolve().parents[1])
sys.path.insert(0, str(ROOT / "ops"))
import sidecar_client as sc  # noqa: E402


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["start", "stop", "status"])
    ap.add_argument("--id", required=False, default="")
    ap.add_argument("--agent", default="generic")
    args = ap.parse_args()
    lid = args.id or f"{args.agent}:default"
    if args.action == "status":
        print(json.dumps({"ok": True, "health": sc.health()}, ensure_ascii=False))
        return 0
    if args.action == "start":
        print(json.dumps({"ok": True, "action": "start", "lease": sc.lease(lid)}, ensure_ascii=False))
        return 0
    print(json.dumps({"ok": True, "action": "stop", "release": sc.release(lid)}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
