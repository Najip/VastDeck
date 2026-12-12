"""
title: VastDeck: trim old tool output
author: VastDeck
description: Cuts the output of earlier tool calls down before the chat is sent to the model, so long tasks fit the model's context. The newest results stay whole. Set by VastDeck.
version: 1.0.0
"""

from pydantic import BaseModel, Field

MARK = "VastDeck trimmed"


def _cut(text: str, limit: int) -> str:
    """The start and the end of a long text, with a line in between saying what is gone."""
    if limit <= 0 or len(text) <= limit or MARK in text:
        return text
    head = max(limit * 7 // 10, 1)
    tail = max(limit - head, 0)
    gone = len(text) - head - tail
    note = f"\n[… {MARK} {gone} characters of this earlier tool output. Run the tool again if you need them. …]\n"
    return text[:head] + note + (text[-tail:] if tail else "")


class Filter:
    class Valves(BaseModel):
        priority: int = Field(default=0, description="Order among filters (lower runs first).")
        keep_recent: int = Field(default=2, ge=0, description="How many of the newest tool results stay whole.")
        old_max_chars: int = Field(default=1500, ge=0, description="Older tool results are cut to this many characters (0: not cut).")
        max_chars: int = Field(default=0, ge=0, description="Even the newest tool results are cut to this many characters (0: not cut).")

    def __init__(self):
        self.valves = self.Valves()

    def inlet(self, body: dict) -> dict:
        messages = body.get("messages")
        if not isinstance(messages, list):
            return body
        tools = [i for i, m in enumerate(messages) if isinstance(m, dict) and m.get("role") == "tool"]
        keep = self.valves.keep_recent
        recent = set(tools[-keep:]) if keep > 0 else set()
        for i in tools:
            limit = self.valves.max_chars if i in recent else self.valves.old_max_chars
            if limit <= 0:
                continue
            m = messages[i]
            content = m.get("content")
            if isinstance(content, str):
                m["content"] = _cut(content, limit)
            elif isinstance(content, list):
                # Text parts only; pictures and other parts stay as they are.
                for part in content:
                    if isinstance(part, dict) and isinstance(part.get("text"), str):
                        part["text"] = _cut(part["text"], limit)
        return body
