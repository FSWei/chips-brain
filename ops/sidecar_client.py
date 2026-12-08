#!/usr/bin/env python3
"""brain-sidecar 客户端：按需启动、健康检查、lease、audit。
DSH/Hermes adapter 只依赖这里的协议，不 require sidecar 内部。
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(os.environ.get("BRAIN_ROOT") or Path(__file__).resolve().parents[1])
SIDECAR = ROOT / "ops" / "brain_sidecar.py"
RUNTIME = ROOT / ".brain" / "runtime" / "sidecar.json"


class SidecarError(RuntimeError):
    pass


def _runtime() -> dict | None:
    try:
        return json.loads(RUNTIME.read_text(encoding="utf-8"))
    except Exception:
        return None


def _req(method: str, path: str, payload: dict | None = None, timeout: float = 30, token: str | None = None) -> dict:
    rt = _runtime()
    if not rt:
        raise SidecarError("runtime_missing")
    data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        f"http://127.0.0.1:{int(rt['port'])}{path}",
        data=data,
        method=method,
        headers={"content-type": "application/json", "authorization": "Bearer " + (token or rt["token"])},
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def health(timeout: float = 2) -> dict | None:
    try:
        return _req("GET", "/health", timeout=timeout)
    except Exception:
        return None


def ensure(timeout: float = 6) -> dict:
    h = health()
    if h:
        return h
    if os.environ.get("BRAIN_SIDECAR_NO_AUTOSTART", "").lower() in ("1", "true", "yes"):
        raise SidecarError("not_running")
    flags = 0
    if os.name == "nt":
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    subprocess.Popen(
        [sys.executable, str(SIDECAR), "--serve"],
        cwd=str(ROOT),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=flags,
    )
    deadline = time.time() + timeout
    while time.time() < deadline:
        time.sleep(0.15)
        h = health(timeout=0.5)
        if h:
            return h
    raise SidecarError("start_timeout")


def lease(lease_id: str | None = None) -> dict:
    ensure()
    return _req("POST", "/v1/lease", {"lease": lease_id or ""})


def release(lease_id: str) -> dict:
    return _req("POST", "/v1/release", {"lease": lease_id})


def audit(entries: list[dict], catalog: list[str] | None = None) -> dict:
    ensure()
    return _req("POST", "/v1/audit", {"entries": entries[:20], "catalog": (catalog or [])[:80]}, timeout=60)


def review(text: str, file: str = "MEMORY.md", context: dict | None = None) -> dict:
    ensure()
    return _req("POST", "/v1/review", {"text": str(text or "")[:2000], "file": file, "context": context or {}}, timeout=30)


def context(text: str, context: dict | None = None) -> dict:
    ensure()
    return _req("POST", "/v1/context", {"text": str(text or "")[:2000], "context": context or {}}, timeout=30)


def shutdown() -> dict:
    return _req("POST", "/v1/shutdown", {})


if __name__ == "__main__":
    print(json.dumps(ensure(), ensure_ascii=False, indent=2))
