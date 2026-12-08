#!/usr/bin/env python3
"""确定性的上下文路由：只在文本出现明确的项目/全局指代时给结论。"""
from __future__ import annotations

import re

PROJECT_RE = re.compile(r"这个项目|本项目|该项目|这个产品|本产品|当前项目|该项目里|这个版本|本版本|在这里")
GLOBAL_RE = re.compile(r"所有项目|所有产品|通用|跨项目|无论哪个项目|一律|所有宿主|各项目通用")


def route(text: str, context: dict | None = None) -> dict | None:
    """返回 {target, confidence, evidence}；None 表示交给 LLM/needs_review。"""
    t = str(text or "")
    context = context or {}
    scope = str(context.get("scope") or "").strip()
    if GLOBAL_RE.search(t):
        return {
            "target": "global",
            "confidence": 0.82,
            "evidence": "文本明确使用跨项目/通用措辞",
            "route": "global",
        }
    if PROJECT_RE.search(t):
        if scope:
            return {
                "target": f"scope:{scope}",
                "confidence": 0.82,
                "evidence": "文本用当前项目指代，session cwd 命中 scope",
                "route": "project",
            }
        return {
            "target": "needs_review",
            "confidence": 0.55,
            "evidence": "文本用当前项目指代，但会话没有可解析的 active scope",
            "route": "needs_review",
        }
    return None
