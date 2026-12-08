#!/usr/bin/env python3
"""写前/写后复审 CLI：stdin 读一条内容，走 sidecar /v1/review；只返回建议，不写文件。"""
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
    try:
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--file", default="MEMORY.md")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()
    text = sys.stdin.read()
    try:
        r = sc.review(text, args.file)
        out = r if isinstance(r, dict) else {"ok": False, "error": "bad_response"}
    except Exception as e:
        out = {"ok": False, "error": str(e)[:200], "needs_review": True}
    print(json.dumps(out, ensure_ascii=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
