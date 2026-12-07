#!/usr/bin/env python3
"""通用 brain 注入开关（不修改配置文件）：
- 状态文件 .brain/runtime/injection.json
- --host 支持 dsh（默认）、codex、claude-code、doubao、copilot 等
只影响 system prompt 注入；写入/审计/scope/sidecar 不变。
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path

ROOT = Path(os.environ.get("BRAIN_ROOT") or Path(__file__).resolve().parents[1])
if not ROOT.exists():
    ROOT = Path(__file__).resolve().parents[1]
FILE = ROOT / ".brain" / "runtime" / "injection.json"


def load() -> dict:
    try:
        data = json.loads(FILE.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def enabled(data: dict, host: str) -> bool:
    hosts = data.get("hosts") if isinstance(data.get("hosts"), dict) else {}
    if isinstance(hosts.get(host), bool):
        return hosts[host]
    if isinstance(data.get("enabled"), bool):
        return data["enabled"]
    return True


def save(data: dict) -> None:
    FILE.parent.mkdir(parents=True, exist_ok=True)
    FILE.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["on", "off", "status"])
    ap.add_argument("--host", default="dsh")
    args = ap.parse_args()
    data = load()
    if args.action == "status":
        state = enabled(data, args.host)
        print(json.dumps({"ok": True, "host": args.host, "enabled": state, "file": str(FILE)}, ensure_ascii=False))
        return 0
    hosts = data.get("hosts") if isinstance(data.get("hosts"), dict) else {}
    hosts[args.host] = args.action == "on"
    data["hosts"] = hosts
    data["updated"] = __import__("datetime").datetime.now().isoformat()
    save(data)
    print(json.dumps({"ok": True, "host": args.host, "enabled": args.action == "on", "file": str(FILE)}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
