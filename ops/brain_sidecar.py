#!/usr/bin/env python3
"""brain-sidecar：按需启动的本地 LLM broker（P1 骨架）。
- 只绑 127.0.0.1；
- key 只在 sidecar 环境；
- 无 key -> degraded，不崩溃；
- 空闲/无 lease 自动退出；
- 只接受 health/lease/release/audit/shutdown。
不修改 MEMORY/CONTRACT。
"""
from __future__ import annotations

import argparse
import json
import os
import secrets
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(os.environ.get("BRAIN_ROOT") or Path(__file__).resolve().parents[1])
RUNTIME = ROOT / ".brain" / "runtime" / "sidecar.json"
VERSION = "1"
IDLE_SECONDS = int(os.environ.get("BRAIN_SIDECAR_IDLE", "120"))
LEASE_TTL = int(os.environ.get("BRAIN_SIDECAR_LEASE_TTL", "3600"))
MAX_BODY = 1024 * 1024
TOKEN = secrets.token_urlsafe(32)
STARTED = time.time()


def _llm_configured() -> bool:
    if os.environ.get("BRAIN_LLM_KEY") or os.environ.get("DEEPSEEK_API_KEY"):
        return True
    candidates = [os.environ.get("BRAIN_LLM_KEY_FILE"), str(ROOT / ".brain" / "secrets" / "llm.key"), str(ROOT / ".brain" / "llm.key")]
    for raw in candidates:
        if not raw:
            continue
        try:
            if Path(raw).read_text(encoding="utf-8").strip():
                return True
        except Exception:
            pass
    return False


def health_state() -> dict:
    return {
        "ok": True,
        "service": "brain-sidecar",
        "version": VERSION,
        "pid": os.getpid(),
        "uptime_s": round(time.time() - STARTED, 1),
        "llm_configured": _llm_configured(),
        "leases": len(State.leases),
    }


class State:
    lock = threading.Lock()
    leases: dict[str, float] = {}
    last = time.time()
    shutdown = False


class Handler(BaseHTTPRequestHandler):
    server_version = "brain-sidecar/" + VERSION

    def log_message(self, *args):
        return

    def _send(self, code: int, payload: dict):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _auth(self) -> bool:
        h = self.headers.get("authorization", "")
        return h == "Bearer " + TOKEN

    def _body(self) -> dict:
        n = int(self.headers.get("content-length", "0"))
        if n <= 0 or n > MAX_BODY:
            raise ValueError("bad_body")
        return json.loads(self.rfile.read(n).decode("utf-8"))

    def do_GET(self):
        if urlparse(self.path).path == "/health":
            self._send(200, health_state())
            return
        self._send(404, {"ok": False, "error": "not_found"})

    def do_POST(self):
        p = urlparse(self.path).path
        try:
            body = self._body()
        except Exception as e:
            self._send(400, {"ok": False, "error": "bad_body", "detail": str(e)})
            return
        if not self._auth():
            self._send(401, {"ok": False, "error": "unauthorized"})
            return
        State.last = time.time()
        if p == "/v1/lease":
            lid = str(body.get("lease") or secrets.token_hex(8))
            with State.lock:
                State.leases[lid] = time.time()
            self._send(200, {"ok": True, "lease": lid, "leases": len(State.leases)})
            return
        if p == "/v1/release":
            lid = str(body.get("lease") or "")
            with State.lock:
                State.leases.pop(lid, None)
            self._send(200, {"ok": True, "leases": len(State.leases)})
            return
        if p == "/v1/audit":
            try:
                sys.path.insert(0, str(ROOT / "ops"))
                import audit_llm  # noqa: E402
                entries = body.get("entries") or []
                if not isinstance(entries, list) or len(entries) > 20:
                    self._send(400, {"ok": False, "error": "entries_required_<=20"})
                    return
                catalog = body.get("catalog") or []
                res = audit_llm.classify_unknown(entries, catalog)
                self._send(200, {"ok": True, "result": res})
            except Exception as e:
                self._send(500, {"ok": False, "error": "audit_failed", "detail": str(e)[:200]})
            return
        if p == "/v1/context":
            try:
                sys.path.insert(0, str(ROOT / "ops"))
                import context_llm  # noqa: E402
                text = str(body.get("text") or "")[:2000]
                if not text.strip():
                    self._send(400, {"ok": False, "error": "text_required"})
                    return
                res = context_llm.classify(text, body.get("context") or {})
                self._send(200, {"ok": True, "result": res})
            except Exception as e:
                self._send(500, {"ok": False, "error": "context_failed", "detail": str(e)[:200]})
            return
        if p == "/v1/review":
            try:
                sys.path.insert(0, str(ROOT / "ops"))
                import audit_llm  # noqa: E402
                import skill_registry  # noqa: E402
                text = str(body.get("text") or "")[:2000]
                if not text.strip():
                    self._send(400, {"ok": False, "error": "text_required"})
                    return
                skills = skill_registry.load()
                names = [s["name"] for s in skills]
                cands = skill_registry.candidates(text, top_k=8)
                context = body.get("context") or {}
                bits = []
                for k in ("host", "cwd", "scope", "topic"):
                    v = str(context.get(k) or "").strip()
                    if v:
                        bits.append(f"{k}={v[:200]}")
                recent = context.get("recent_user") or []
                if isinstance(recent, list) and recent:
                    bits.append("recent_user=" + " | ".join(str(x)[:160] for x in recent[-2:]))
                ctx_note = ("[session context] " + "; ".join(bits)) if bits else ""
                entry_text = (ctx_note + "\n" + text).strip()[:2200]
                entry = {"id": "write", "text": entry_text, "candidates": cands}
                res = audit_llm.classify_unknown([entry], names)
                target = (res.get("predictions") or {}).get("write", "needs_review")
                conf = (res.get("confidence") or {}).get("write", 0)
                ev = (res.get("evidence") or {}).get("write", "")
                self._send(200, {
                    "ok": True,
                    "target": target,
                    "confidence": conf,
                    "evidence": ev,
                    "needs_review": target in ("needs_review", None),
                    "reason": res.get("reason"),
                    "usage": res.get("usage") or {},
                })
            except Exception as e:
                self._send(500, {"ok": False, "error": "review_failed", "detail": str(e)[:200]})
            return
        if p == "/v1/shutdown":
            State.shutdown = True
            self._send(200, {"ok": True, "bye": True})
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return
        self._send(404, {"ok": False, "error": "not_found"})


def idle_loop(server):
    while not State.shutdown:
        time.sleep(2)
        with State.lock:
            idle = not State.leases and (time.time() - State.last > IDLE_SECONDS)
        if idle:
            State.shutdown = True
            server.shutdown()
            return


def write_runtime(port: int):
    RUNTIME.parent.mkdir(parents=True, exist_ok=True)
    RUNTIME.write_text(json.dumps({"port": port, "token": TOKEN, "pid": os.getpid(), "version": VERSION}, ensure_ascii=False), encoding="utf-8")


def clear_runtime():
    try:
        if RUNTIME.exists():
            data = json.loads(RUNTIME.read_text(encoding="utf-8"))
            if int(data.get("pid") or 0) == os.getpid():
                RUNTIME.unlink()
    except Exception:
        pass


def existing_health() -> bool:
    try:
        if not RUNTIME.exists():
            return False
        data = json.loads(RUNTIME.read_text(encoding="utf-8"))
        import urllib.request
        req = urllib.request.Request(f"http://127.0.0.1:{int(data['port'])}/health")
        with urllib.request.urlopen(req, timeout=1) as r:
            return r.status == 200
    except Exception:
        return False


def serve():
    if existing_health():
        print(json.dumps({"ok": True, "already_running": True}, ensure_ascii=False))
        return 0
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    write_runtime(port)
    print(json.dumps({"ok": True, "port": port, "pid": os.getpid(), "version": VERSION}, ensure_ascii=False))
    threading.Thread(target=idle_loop, args=(srv,), daemon=True).start()
    try:
        srv.serve_forever(poll_interval=0.5)
    finally:
        srv.server_close()
        clear_runtime()
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--serve", action="store_true")
    args = ap.parse_args()
    if args.serve:
        return serve()
    print(json.dumps({"ok": False, "error": "use --serve"}, ensure_ascii=False))
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
