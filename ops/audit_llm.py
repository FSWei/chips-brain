#!/usr/bin/env python3
"""批量 LLM 审计兜底：只处理确定性路由未命中的条目。
安全边界：批量、截断、缓存、每日预算、无 key 跳过、只读不写。
"""
from __future__ import annotations

import hashlib
import json
import os
import time
import urllib.request
from datetime import date
from pathlib import Path

ROOT = Path(os.environ.get("BRAIN_ROOT") or Path(__file__).resolve().parents[1])
CACHE = ROOT / ".brain" / "cache" / "audit-llm"
BUDGET = ROOT / ".brain" / "cache" / "audit-llm-budget.json"


def redact(text: str) -> str:
    """发外部模型前去掉凭据/URL/IP/邮箱/绝对路径；只保留分类所需语义。"""
    import re
    text = re.sub(r"https?://\S+", "<URL>", text)
    text = re.sub(r"\b\d{1,3}(?:\.\d{1,3}){3}\b", "<IP>", text)
    text = re.sub(r"[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}", "<EMAIL>", text)
    text = re.sub(r"(?i)(token|key|password|secret|api[_-]?key)\s*[:=]\s*\S+", r"\1=<REDACTED>", text)
    text = re.sub(r"[A-Za-z]:\\[^\s]+", "<PATH>", text)
    return text



def _read_key_file() -> str:
    candidates = [os.environ.get("BRAIN_LLM_KEY_FILE"), str(ROOT / ".brain" / "secrets" / "llm.key"), str(ROOT / ".brain" / "llm.key")]
    for raw in candidates:
        if not raw:
            continue
        try:
            v = Path(raw).read_text(encoding="utf-8").strip()
            if v:
                return v
        except Exception:
            pass
    return ""


def cfg() -> dict:
    import yaml
    rules = yaml.safe_load((ROOT / ".brain" / "rules.yaml").read_text(encoding="utf-8")) or {}
    c = dict((rules.get("llm") or {}))
    c.update((rules.get("audit_llm") or {}))
    c.setdefault("base_url", "https://api.deepseek.com/v1")
    c.setdefault("model", "deepseek-flash")
    c.setdefault("max_entries_per_call", 10)
    c.setdefault("max_input_chars", 8000)
    c.setdefault("max_tokens", 2000)
    c.setdefault("max_calls_per_day", 10)
    c.setdefault("max_entries_per_day", 200)
    c.setdefault("max_output_tokens_per_day", 40000)
    c.setdefault("cache_ttl_days", 30)
    c.setdefault("timeout_ms", 20000)
    c["base_url"] = (os.environ.get("BRAIN_LLM_BASE_URL") or c["base_url"]).rstrip("/")
    c["model"] = os.environ.get("BRAIN_LLM_MODEL") or c["model"]
    c["key"] = (
        os.environ.get(c.get("api_key_env") or "BRAIN_LLM_KEY")
        or os.environ.get("DEEPSEEK_API_KEY")
        or _read_key_file()
        or ""
    )
    return c


def load_budget() -> dict:
    if BUDGET.exists():
        try:
            return json.loads(BUDGET.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {}


def save_budget(b: dict) -> None:
    BUDGET.parent.mkdir(parents=True, exist_ok=True)
    BUDGET.write_text(json.dumps(b, ensure_ascii=False, indent=2), encoding="utf-8")


def key_for(rows: list[dict], c: dict) -> str:
    payload = json.dumps([{"id": r["id"], "text": r["text"][:120], "c": r.get("candidates", [])[:8]} for r in rows], ensure_ascii=False, sort_keys=True)
    return hashlib.sha256((payload + "|" + c["model"]).encode("utf-8")).hexdigest()[:24]


def read_cache(k: str, c: dict) -> dict | None:
    p = CACHE / f"{k}.json"
    if not p.exists():
        return None
    if time.time() - p.stat().st_mtime > int(c["cache_ttl_days"]) * 86400:
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return None


def write_cache(k: str, v: dict) -> None:
    CACHE.mkdir(parents=True, exist_ok=True)
    (CACHE / f"{k}.json").write_text(json.dumps(v, ensure_ascii=False, indent=2), encoding="utf-8")


def prompt(rows: list[dict], c: dict, catalog_names: list[str]) -> tuple[str, str, int]:
    items = []
    for r in rows:
        cands = [x["name"] for x in (r.get("candidates") or [])[:8]]
        if not cands:
            cands = catalog_names[:60]
        items.append({"id": r["id"], "text": redact(r["text"])[:120], "candidates": cands})
    system = "你是记忆归属审计器。对每条只在候选里选一个技能名，或 global(真正跨项目全局)、needs_review(不确定)。只输出 JSON 对象，不要解释。"
    user = json.dumps({
        "catalog": catalog_names[:200],
        "entries": items,
        "rule": "target 必须来自该条 candidates 或 catalog；否则 needs_review",
    }, ensure_ascii=False)
    return system, user, len(system) + len(user)


def _predictions_from_parsed(parsed: dict) -> dict:
    """兼容两种模型输出：{"id":"target"} 或 {"entries":[{"id","target"}]}。"""
    if isinstance(parsed, dict) and isinstance(parsed.get("entries"), list):
        out = {}
        for item in parsed["entries"]:
            if isinstance(item, dict) and item.get("id"):
                out[str(item["id"])] = str(item.get("target") or item.get("prediction") or "needs_review")
        return out
    if isinstance(parsed, dict):
        return {str(k): str(v) for k, v in parsed.items() if isinstance(v, (str, int, float))}
    return {}


def call_llm(system: str, user: str, c: dict) -> tuple[dict, dict]:
    body = json.dumps({
        "model": c["model"],
        "temperature": 0,
        "max_tokens": int(c["max_tokens"]),
        "response_format": {"type": "json_object"},
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
    }).encode("utf-8")
    req = urllib.request.Request(
        c["base_url"] + "/chat/completions",
        data=body,
        headers={"content-type": "application/json", "authorization": "Bearer " + c["key"]},
        method="POST",
    )
    t0 = time.time()
    with urllib.request.urlopen(req, timeout=float(c["timeout_ms"]) / 1000) as resp:
        raw = resp.read().decode("utf-8", "replace")
    data = json.loads(raw)
    if data.get("error"):
        raise RuntimeError(str(data["error"])[:200])
    choice = data.get("choices", [{}])[0] or {}
    content = (choice.get("message") or {}).get("content", "") or ""
    usage = data.get("usage") or {}
    if not content.strip():
        raise RuntimeError(f"empty_content finish={choice.get('finish_reason')} usage={usage}")
    try:
        parsed = json.loads(content.strip().removeprefix("```json").removeprefix("```").removesuffix("```").strip())
    except Exception as e:
        raise RuntimeError(f"bad_json_content={content[:120]!r} usage={usage} err={e}")
    return parsed, {"usage": usage, "elapsed_s": round(time.time() - t0, 2)}


def classify_unknown(rows: list[dict], catalog_names: list[str]) -> dict:
    c = cfg()
    result = {"used": False, "reason": "no_unknown", "predictions": {}, "usage": {}, "cached": 0, "batch": 0}
    if not rows:
        return result
    if not c["key"]:
        result["reason"] = "no_key"
        return result
    today = date.today().isoformat()
    b = load_budget()
    if b.get("date") != today:
        b = {"date": today, "calls": 0, "entries": 0, "output_tokens": 0}
    if b["calls"] >= int(c["max_calls_per_day"]) or b["entries"] >= int(c["max_entries_per_day"]) or b["output_tokens"] >= int(c["max_output_tokens_per_day"]):
        result["reason"] = "budget_exhausted"
        return result
    for i in range(0, len(rows), int(c["max_entries_per_call"])):
        batch = rows[i:i + int(c["max_entries_per_call"])]
        if b["calls"] >= int(c["max_calls_per_day"]):
            result["reason"] = "budget_exhausted"
            break
        k = key_for(batch, c)
        cached = read_cache(k, c)
        if cached:
            result["cached"] += 1
            result["predictions"].update(cached.get("predictions") or {})
            continue
        system, user, chars = prompt(batch, c, catalog_names)
        if chars > int(c["max_input_chars"]):
            result["reason"] = "input_too_large"
            continue
        try:
            parsed, meta = call_llm(system, user, c)
        except Exception as e:
            result["reason"] = "llm_error:" + str(e)[:100]
            continue
        valid = set(catalog_names)
        pred_map = _predictions_from_parsed(parsed)
        preds = {}
        for r in batch:
            v = str(pred_map.get(r["id"], "needs_review"))
            if v not in valid and v not in ("global", "needs_review"):
                v = "needs_review"
            allowed = {x["name"] for x in (r.get("candidates") or [])[:8]}
            if v not in allowed and v != "needs_review" and v != "global":
                # LLM 可选 catalog，但只接受候选或 catalog 中真实存在的技能
                if v not in valid:
                    v = "needs_review"
            preds[r["id"]] = v
        write_cache(k, {"predictions": preds, "usage": meta.get("usage", {}), "elapsed_s": meta.get("elapsed_s")})
        result["used"] = True
        result["reason"] = "ok"
        result["batch"] += 1
        result["predictions"].update(preds)
        usage = meta.get("usage") or {}
        result["usage"] = usage
        b["calls"] += 1
        b["entries"] += len(batch)
        b["output_tokens"] += int(usage.get("completion_tokens") or 0)
        save_budget(b)
    return result
