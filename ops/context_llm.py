#!/usr/bin/env python3
"""上下文归属 LLM：global / project / needs_review。只读判断，不写记忆。"""
from __future__ import annotations

import hashlib
import json
import os
import time
from pathlib import Path

ROOT = Path(os.environ.get("BRAIN_ROOT") or Path(__file__).resolve().parents[1])
CACHE = ROOT / ".brain" / "cache" / "context-llm"
PROMPT = ROOT / ".brain" / "prompts" / "context-route.md"
sys_path = str(ROOT / "ops")
import sys
if sys_path not in sys.path:
    sys.path.insert(0, sys_path)
import audit_llm as al  # noqa: E402


def _load_prompt() -> tuple[str, str]:
    try:
        raw = PROMPT.read_text(encoding="utf-8")
        system = raw.split("## System", 1)[1].split("## User", 1)[0].strip()
        template = raw.split("## User", 1)[1].strip()
        return system, template
    except Exception:
        return (
            "判断条目是 global 还是 project；只输出 {decision,scope,confidence,evidence} JSON。",
            "{{PAYLOAD}}",
        )


def _key(text: str, context: dict) -> str:
    raw = json.dumps({"text": text, "context": context}, ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]


def _redact_context(context: dict) -> dict:
    out = {}
    for k in ("host", "cwd", "scope", "topic"):
        v = context.get(k)
        if v:
            out[k] = al.redact(str(v))[:300]
    recent = context.get("recent_user") or []
    if isinstance(recent, list) and recent:
        out["recent_user"] = [al.redact(str(x))[:240] for x in recent[-2:]]
    return out


def classify(text: str, context: dict | None = None) -> dict:
    c = al.cfg()
    if not c.get("key"):
        return {"ok": False, "reason": "no_key", "decision": "needs_review", "target": "needs_review"}
    text = al.redact(str(text or ""))[:2000]
    context = _redact_context(context or {})
    key = _key(text, context)
    CACHE.mkdir(parents=True, exist_ok=True)
    p = CACHE / f"{key}.json"
    try:
        if p.exists() and time.time() - p.stat().st_mtime < 30 * 86400:
            return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        pass
    system, template = _load_prompt()
    payload = json.dumps({"text": text, "context": context}, ensure_ascii=False)
    user = template.replace("{{PAYLOAD}}", payload)
    try:
        parsed, meta = al.call_llm(system, user, c, max_tokens=500)
    except Exception as e:
        return {"ok": False, "reason": "llm_error:" + str(e)[:120], "decision": "needs_review", "target": "needs_review"}
    decision = str(parsed.get("decision") or "needs_review").strip().lower()
    scope = str(parsed.get("scope") or "").strip()
    try:
        confidence = float(parsed.get("confidence") or 0)
    except Exception:
        confidence = 0
    if decision == "project" and not scope:
        decision = "needs_review"
    if decision not in ("global", "project", "needs_review"):
        decision = "needs_review"
    target = "global" if decision == "global" else (f"scope:{scope}" if decision == "project" else "needs_review")
    out = {
        "ok": True,
        "decision": decision,
        "target": target,
        "scope": scope,
        "confidence": confidence,
        "evidence": str(parsed.get("evidence") or "")[:200],
        "usage": meta.get("usage") or {},
    }
    try:
        p.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass
    return out
