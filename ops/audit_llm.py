#!/usr/bin/env python3
"""分层 LLM 审计兜底：L1 初审，L2 只复审低置信条目。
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
PROMPTS = ROOT / ".brain" / "prompts"
SCOPES = ROOT / "memories" / "scopes"
_SKILLS = None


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
    c.setdefault("model", "deepseek-chat")
    c.setdefault("max_entries_per_call", 10)
    c.setdefault("l2_enabled", False)
    c.setdefault("l2_entries_per_call", 5)
    c.setdefault("max_input_chars", 12000)
    c.setdefault("max_tokens", 1600)
    c.setdefault("l2_max_tokens", 3000)
    c.setdefault("l2_confidence", 0.7)
    c.setdefault("max_calls_per_day", 30)
    c.setdefault("max_entries_per_day", 500)
    c.setdefault("max_output_tokens_per_day", 180000)
    c.setdefault("cache_ttl_days", 30)
    c.setdefault("timeout_ms", 30000)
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


def cache_key(rows: list[dict], c: dict, layer: str, extra: str = "") -> str:
    payload = json.dumps(
        [{"id": r["id"], "text": r["text"][:120], "c": r.get("candidates", [])[:8]} for r in rows],
        ensure_ascii=False,
        sort_keys=True,
    )
    raw = "|".join([payload, layer, c["model"], extra])
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]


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


def load_prompt(name: str, fallback_system: str) -> tuple[str, str]:
    p = PROMPTS / name
    try:
        raw = p.read_text(encoding="utf-8")
        system = raw.split("## System", 1)[1].split("## User", 1)[0].strip()
        template = raw.split("## User", 1)[1].strip()
        return system, template
    except Exception:
        return fallback_system, "{{PAYLOAD}}"


def skills() -> list[dict]:
    global _SKILLS
    if _SKILLS is None:
        try:
            import skill_registry
            _SKILLS = skill_registry.load()
        except Exception:
            _SKILLS = []
    return _SKILLS


def skill_context(cands: list[str]) -> list[dict]:
    by_name = {s["name"]: s for s in skills()}
    out = []
    for name in cands[:5]:
        s = by_name.get(name)
        out.append({
            "name": name,
            "description": redact(str((s or {}).get("description") or ""))[:220],
            "triggers": [redact(str(t))[:80] for t in ((s or {}).get("triggers") or [])[:5]],
        })
    return out


def scope_context(text: str) -> list[dict]:
    out = []
    try:
        for p in sorted(SCOPES.glob("*.md")):
            code = p.stem
            if code.lower() in text.lower():
                out.append({"scope": code, "summary": redact(p.read_text(encoding="utf-8", errors="replace"))[:600]})
                if len(out) >= 2:
                    break
    except Exception:
        pass
    return out


def prompt_l1(rows: list[dict], c: dict, catalog_names: list[str]) -> tuple[str, str, int]:
    items = []
    for r in rows:
        cands = [x["name"] for x in (r.get("candidates") or [])[:8]]
        if not cands:
            cands = catalog_names[:60]
        items.append({"id": r["id"], "text": redact(r["text"])[:120], "candidates": cands})
    system, template = load_prompt(
        "audit-l1.md",
        "你是记忆归属审计器（L1）。只从 candidates 选技能名，或 global/needs_review。输出 {\"entries\":[{\"id\",\"target\",\"confidence\"}]}。",
    )
    payload = json.dumps({
        "catalog": catalog_names[:200],
        "entries": items,
        "rule": "target 必须来自该条 candidates 或 catalog；否则 needs_review",
    }, ensure_ascii=False)
    user = template.replace("{{PAYLOAD}}", payload)
    return system, user, len(system) + len(user)


def prompt_l2(rows: list[dict], c: dict, catalog_names: list[str]) -> tuple[str, str, int]:
    items = []
    for r in rows:
        cands = [x["name"] for x in (r.get("candidates") or [])[:8]]
        if not cands:
            cands = catalog_names[:20]
        items.append({
            "id": r["id"],
            "text": redact(r["text"])[:140],
            "candidates": skill_context(cands),
            "scopes": scope_context(r["text"]),
        })
    system, template = load_prompt(
        "audit-l2.md",
        "你是记忆归属复审。结合候选技能描述和项目作用域，选技能名或 global/needs_review。只输出 JSON。",
    )
    payload = json.dumps({
        "catalog": catalog_names[:200],
        "entries": items,
        "rule": "target 必须来自 candidates 或 catalog；证据不足选 needs_review",
    }, ensure_ascii=False)
    user = template.replace("{{PAYLOAD}}", payload)
    return system, user, len(system) + len(user)


def entries_from_parsed(parsed: dict) -> list[dict]:
    if isinstance(parsed, dict) and isinstance(parsed.get("entries"), list):
        return [x for x in parsed["entries"] if isinstance(x, dict) and x.get("id")]
    if isinstance(parsed, dict):
        return [{"id": str(k), "target": str(v), "confidence": 0} for k, v in parsed.items() if isinstance(v, str)]
    return []


def call_llm(system: str, user: str, c: dict, max_tokens: int | None = None) -> tuple[dict, dict]:
    body = json.dumps({
        "model": c["model"],
        "temperature": 0,
        "max_tokens": int(max_tokens or c["max_tokens"]),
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


def _usage_add(total: dict, usage: dict) -> None:
    for k in ("prompt_tokens", "completion_tokens", "total_tokens"):
        total[k] = int(total.get(k) or 0) + int(usage.get(k) or 0)


def _validate(target: str, row: dict, catalog: set[str]) -> str:
    v = str(target or "needs_review")
    if v in ("global", "needs_review"):
        return v
    if v in catalog:
        return v
    return "needs_review"


def classify_unknown(rows: list[dict], catalog_names: list[str]) -> dict:
    c = cfg()
    result = {
        "used": False, "reason": "no_unknown", "predictions": {}, "confidence": {},
        "usage": {}, "cached": 0, "batch": 0, "l1_batches": 0, "l2_batches": 0,
    }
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
    catalog = set(catalog_names)
    preds, conf, evidence = {}, {}, {}
    l1_rows = []
    # ---- L1
    for i in range(0, len(rows), int(c["max_entries_per_call"])):
        if b["calls"] >= int(c["max_calls_per_day"]):
            result["reason"] = "budget_exhausted"
            break
        batch = rows[i:i + int(c["max_entries_per_call"])]
        system, user, chars = prompt_l1(batch, c, catalog_names)
        k = cache_key(batch, c, "l1")
        cached = read_cache(k, c)
        if cached:
            result["cached"] += 1
            preds.update(cached.get("predictions") or {})
            conf.update(cached.get("confidence") or {})
            for r in batch:
                if preds.get(r["id"]) in (None, "needs_review") or float(conf.get(r["id"], 0)) < float(c["l2_confidence"]):
                    l1_rows.append(r)
            continue
        if chars > int(c["max_input_chars"]):
            result["reason"] = "input_too_large"
            continue
        try:
            parsed, meta = call_llm(system, user, c)
        except Exception as e:
            result["reason"] = "llm_error:" + str(e)[:120]
            continue
        batch_preds, batch_conf = {}, {}
        for item in entries_from_parsed(parsed):
            rid = str(item.get("id"))
            if rid not in {r["id"] for r in batch}:
                continue
            v = _validate(item.get("target"), next(r for r in batch if r["id"] == rid), catalog)
            cf = float(item.get("confidence") or 0)
            batch_preds[rid] = v
            batch_conf[rid] = cf
        for r in batch:
            v = batch_preds.get(r["id"], "needs_review")
            cf = batch_conf.get(r["id"], 0)
            preds[r["id"]] = v
            conf[r["id"]] = cf
            if v == "needs_review" or cf < float(c["l2_confidence"]):
                l1_rows.append(r)
        write_cache(k, {"predictions": batch_preds, "confidence": batch_conf, "usage": meta.get("usage", {})})
        result["used"] = True
        result["reason"] = "ok"
        result["batch"] += 1
        result["l1_batches"] += 1
        _usage_add(result["usage"], meta.get("usage") or {})
        b["calls"] += 1
        b["entries"] += len(batch)
        b["output_tokens"] += int((meta.get("usage") or {}).get("completion_tokens") or 0)
        save_budget(b)
    # ---- L2 only low-confidence rows
    if not c.get("l2_enabled"):
        result["predictions"] = preds
        result["confidence"] = conf
        result["evidence"] = evidence
        result["l2_skipped"] = "disabled"
        return result
    seen = set()
    low = []
    for r in l1_rows:
        if r["id"] not in seen:
            seen.add(r["id"])
            low.append(r)
    for i in range(0, len(low), int(c["l2_entries_per_call"])):
        if b["calls"] >= int(c["max_calls_per_day"]):
            result["reason"] = "budget_exhausted"
            break
        batch = low[i:i + int(c["l2_entries_per_call"])]
        system, user, chars = prompt_l2(batch, c, catalog_names)
        k = cache_key(batch, c, "l2", user)
        cached = read_cache(k, c)
        if cached:
            result["cached"] += 1
            preds.update(cached.get("predictions") or {})
            conf.update(cached.get("confidence") or {})
            evidence.update(cached.get("evidence") or {})
            continue
        if chars > int(c["max_input_chars"]):
            result["reason"] = "input_too_large"
            continue
        try:
            parsed, meta = call_llm(system, user, c, max_tokens=int(c["l2_max_tokens"]))
        except Exception as e:
            result["reason"] = "llm_error:" + str(e)[:120]
            continue
        batch_preds, batch_conf, batch_ev = {}, {}, {}
        for item in entries_from_parsed(parsed):
            rid = str(item.get("id"))
            if rid not in {r["id"] for r in batch}:
                continue
            v = _validate(item.get("target"), next(r for r in batch if r["id"] == rid), catalog)
            batch_preds[rid] = v
            batch_conf[rid] = float(item.get("confidence") or 0)
            batch_ev[rid] = str(item.get("evidence") or "")[:200]
        for r in batch:
            preds[r["id"]] = batch_preds.get(r["id"], preds.get(r["id"], "needs_review"))
            conf[r["id"]] = batch_conf.get(r["id"], conf.get(r["id"], 0))
            if batch_ev.get(r["id"]):
                evidence[r["id"]] = batch_ev[r["id"]]
        write_cache(k, {"predictions": batch_preds, "confidence": batch_conf, "evidence": batch_ev, "usage": meta.get("usage", {})})
        result["used"] = True
        result["reason"] = "ok"
        result["batch"] += 1
        result["l2_batches"] += 1
        _usage_add(result["usage"], meta.get("usage") or {})
        b["calls"] += 1
        b["entries"] += len(batch)
        b["output_tokens"] += int((meta.get("usage") or {}).get("completion_tokens") or 0)
        save_budget(b)
    result["predictions"] = preds
    result["confidence"] = conf
    result["evidence"] = evidence
    return result
