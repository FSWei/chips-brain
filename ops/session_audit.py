#!/usr/bin/env python3
"""session-end 确定性审计：不调用 LLM，不启动 sidecar。
- 5 分钟 debounce（--force 可跳过）
- 跑 eval_runner --strict
- 写 .brain/reports/session-audit-latest.json
- 只读；不改 MEMORY/CONTRACT
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(os.environ.get("BRAIN_ROOT") or Path(__file__).resolve().parents[1])
RUNTIME = ROOT / ".brain" / "runtime"
REPORTS = ROOT / ".brain" / "reports"
DEBOUNCE = 300


def ensure_dir(p: Path) -> None:
    p.mkdir(parents=True, exist_ok=True)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args()
    ensure_dir(RUNTIME)
    ensure_dir(REPORTS)
    if not (ROOT / "ops" / "eval_runner.py").exists():
        if not args.quiet:
            print(json.dumps({"ok": True, "skipped": "eval_runner_missing"}, ensure_ascii=True))
        return 0
    state_file = RUNTIME / "session-audit.json"
    lock = RUNTIME / "session-audit.lock"
    if not args.force:
        try:
            st = json.loads(state_file.read_text(encoding="utf-8"))
            if time.time() - float(st.get("at") or 0) < DEBOUNCE:
                if not args.quiet:
                    print(json.dumps({"ok": True, "skipped": "debounce"}, ensure_ascii=False))
                return 0
        except Exception:
            pass
    try:
        lock.mkdir()
    except FileExistsError:
        try:
            if time.time() - lock.stat().st_mtime > 3600:
                lock.rmdir()
                lock.mkdir()
            else:
                return 0
        except Exception:
            return 0
    try:
        out = REPORTS / "eval-session-latest.json"
        py = sys.executable
        p = subprocess.run(
            [py, str(ROOT / "ops" / "eval_runner.py"), "--strict", "--out", str(out)],
            cwd=str(ROOT), capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=120, env={**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"},
        )
        data = {}
        try:
            data = json.loads(out.read_text(encoding="utf-8"))
        except Exception:
            pass
        m = data.get("metrics") or {}
        report = {
            "ok": p.returncode == 0,
            "returncode": p.returncode,
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "coverage": m.get("coverage") or {},
            "content_audit": {k: m.get("content_audit", {}).get(k) for k in ("hits", "total", "accuracy", "global_purity")},
            "injection": m.get("injection_real") or {},
            "stderr_tail": (p.stderr or "")[-500:],
        }
        (REPORTS / "session-audit-latest.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        state_file.write_text(json.dumps({"at": time.time(), "rc": p.returncode}, ensure_ascii=False), encoding="utf-8")
        if not args.quiet:
            print(json.dumps(report, ensure_ascii=True))
        return 0 if p.returncode == 0 else 1
    except Exception as e:
        err = {"ok": False, "error": str(e)[:300], "ts": time.strftime("%Y-%m-%dT%H:%M:%S%z")}
        (REPORTS / "session-audit-latest.json").write_text(json.dumps(err, ensure_ascii=False, indent=2), encoding="utf-8")
        if not args.quiet:
            print(json.dumps(err, ensure_ascii=True))
        return 1
    finally:
        try:
            lock.rmdir()
        except Exception:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
