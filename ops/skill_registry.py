#!/usr/bin/env python3
"""技能自注册路由：从 SKILL.md frontmatter 建立候选，不依赖手工 target 表。
只读；供 audit_v2 / 后续审计使用。
"""
from __future__ import annotations

import json
import re
import sys
import os
from pathlib import Path

import yaml

ROOT = Path(os.environ.get("BRAIN_ROOT") or Path(__file__).resolve().parents[1])
SKILLS = ROOT / "skills"
SKIP_DIRS = {".history", ".archive", ".locks", "__pycache__"}

ASCII_STOP = {
    "the", "and", "for", "with", "use", "when", "this", "that", "from", "into", "your",
    "you", "are", "not", "can", "will", "its", "they", "them", "has", "have", "was", "were",
    "skill", "skills", "project", "projects", "agent", "agents", "memory", "system", "tool",
    "tools", "file", "files", "code", "test", "tests", "work", "working", "using", "user",
    "users", "data", "run", "runs", "new", "old", "current", "all", "any", "one", "two",
    "via", "per", "non", "pre", "post", "self", "also", "more", "most", "other", "than",
}
CJK_STOP = {"这个", "一个", "可以", "使用", "进行", "需要", "如果", "以及", "或者", "通过", "相关", "问题", "方法", "项目", "系统", "内容", "记录", "文件", "代码", "测试", "用户", "助手", "技能", "记忆", "当前", "现在", "今天", "以后", "之前", "已经", "没有", "不是", "就是", "什么", "怎么", "如何"}


def parse_frontmatter(text: str) -> dict:
    if not text.startswith("---"):
        return {}
    end = text.find("\n---", 3)
    if end < 0:
        return {}
    try:
        data = yaml.safe_load(text[3:end]) or {}
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def as_list(v) -> list[str]:
    if v is None:
        return []
    if isinstance(v, str):
        return [v]
    if isinstance(v, (list, tuple)):
        return [str(x) for x in v]
    return [str(v)]


def wordish(text: str) -> set[str]:
    text = text.lower()
    out = set()
    for m in re.finditer(r"[a-z][a-z0-9_+#.-]{2,}", text):
        w = m.group(0).strip(".-_")
        if w and w not in ASCII_STOP:
            out.add(w)
    for seq in re.findall(r"[\u4e00-\u9fff]{2,}", text):
        if seq in CJK_STOP:
            continue
        if len(seq) <= 4:
            out.add(seq)
        else:
            for i in range(len(seq) - 1):
                bg = seq[i:i + 2]
                if bg not in CJK_STOP:
                    out.add(bg)
    return out


def load() -> list[dict]:
    out = []
    for p in SKILLS.rglob("SKILL.md"):
        if any(part in SKIP_DIRS for part in p.relative_to(SKILLS).parts):
            continue
        text = p.read_text(encoding="utf-8", errors="replace")
        fm = parse_frontmatter(text)
        name = str(fm.get("name") or p.parent.name).strip()
        desc = str(fm.get("description") or "").strip()
        triggers = as_list(fm.get("triggers"))
        tags = as_list(fm.get("tags"))
        terms = set()
        for t in triggers + tags + [desc]:
            terms |= wordish(t)
        body = text
        if body.startswith("---"):
            end = body.find("\n---", 3)
            if end > 0:
                body = body[end + 4:]
        body_terms = wordish(body[:8000])
        ref_dir = p.parent / "references"
        if ref_dir.is_dir():
            for rp in list(ref_dir.rglob("*.md"))[:20]:
                try:
                    body_terms |= wordish(rp.read_text(encoding="utf-8", errors="replace")[:2500])
                except Exception:
                    pass
        out.append({
            "name": name,
            "path": str(p.relative_to(ROOT)),
            "description": desc,
            "triggers": triggers,
            "tags": tags,
            "terms": sorted(terms),
            "body_terms": sorted(body_terms),
        })
    return out


def score(skill: dict, text: str, text_terms: set[str]) -> float:
    low = text.lower()
    s = 0.0
    name = skill["name"].lower()
    if name and len(name) >= 4 and name in low:
        s += 8
    for trig in skill["triggers"]:
        t = trig.strip().lower()
        if t and len(t) >= 3 and t in low:
            s += 10
    for tag in skill["tags"]:
        t = tag.strip().lower()
        if t and len(t) >= 3 and t in low:
            s += 3
    overlap = len(text_terms & set(skill["terms"]))
    if overlap:
        s += min(overlap * 1.5, 6)
    return s


def candidates(text: str, top_k: int = 8, min_score: float = 3.0) -> list[dict]:
    skills = load()
    terms = wordish(text)
    scored = []
    for s in skills:
        v = score(s, text, terms)
        if v >= min_score:
            scored.append({"name": s["name"], "score": round(v, 2), "path": s["path"]})
    scored.sort(key=lambda x: (-x["score"], x["name"]))
    return scored[:top_k]


def main() -> int:
    text = " ".join(sys.argv[1:]).strip()
    if not text:
        print(json.dumps({"ok": False, "error": "text required"}, ensure_ascii=False))
        return 2
    print(json.dumps({"ok": True, "candidates": candidates(text)}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
