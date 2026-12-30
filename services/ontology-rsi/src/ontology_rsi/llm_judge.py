"""Dual-Layer Blind Eval Candidate Runner & LLM-as-a-Judge (OpenAI-compatible / DashScope).

Layer 1 (deterministic hard gate) ALWAYS executes before Layer 2 and cannot be overridden.
Layer 2 generates real candidate responses strictly grounded in `as_of`-visible context and
scores them against each golden case's `expected_constraints` using a rubric LLM Judge.
"""

from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass, field
from typing import Any, Protocol

import httpx


@dataclass(frozen=True)
class JudgeVerdict:
    passed: bool
    score: float
    reason: str
    violated_constraints: tuple[str, ...] = field(default_factory=tuple)


class BlindEvalJudgeClient(Protocol):
    judge_model: str

    def generate_answer(
        self,
        *,
        model: str,
        domain_id: str,
        query: str,
        as_of_iso: str,
        retrieved_facts: list[str],
        prompt_patch: str,
    ) -> str: ...

    def judge_answer(
        self,
        *,
        query: str,
        category: str,
        as_of_iso: str,
        expected_constraints: tuple[str, ...],
        forbidden_terms: tuple[str, ...],
        answer_text: str,
    ) -> JudgeVerdict: ...


_JSON_BLOCK_RE = re.compile(r"\{.*\}", re.DOTALL)


def _parse_json_object(text: str) -> dict[str, Any]:
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    try:
        parsed = json.loads(cleaned)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass
    m = _JSON_BLOCK_RE.search(cleaned)
    if m:
        parsed = json.loads(m.group(0))
        if isinstance(parsed, dict):
            return parsed
    raise ValueError("LLM judge did not return valid JSON object")


@dataclass
class OpenAICompatibleBlindJudge:
    base_url: str
    api_key: str
    judge_model: str = "qwen-plus"
    default_candidate_model: str = "qwen-plus"
    timeout_sec: float = 45.0
    http_client: httpx.Client | None = None

    def _chat_endpoint(self) -> str:
        b = self.base_url.rstrip("/")
        if b.endswith("/chat/completions"):
            return b
        if b.endswith("/v1"):
            return f"{b}/chat/completions"
        return f"{b}/v1/chat/completions"

    def _chat(self, *, model: str, system: str, user: str, max_tokens: int = 320) -> str:
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"

        client = self.http_client or httpx.Client(timeout=self.timeout_sec, trust_env=False)
        close_after = self.http_client is None
        try:
            resp = client.post(
                self._chat_endpoint(),
                headers=headers,
                json={
                    "model": model,
                    "temperature": 0,
                    "max_tokens": max_tokens,
                    "messages": [
                        {"role": "system", "content": system},
                        {"role": "user", "content": user},
                    ],
                },
            )
            resp.raise_for_status()
            data = resp.json()
            return str(data["choices"][0]["message"]["content"]).strip()
        finally:
            if close_after:
                client.close()

    def generate_answer(
        self,
        *,
        model: str,
        domain_id: str,
        query: str,
        as_of_iso: str,
        retrieved_facts: list[str],
        prompt_patch: str,
    ) -> str:
        facts_block = "\n".join(f"- {f}" for f in retrieved_facts) if retrieved_facts else "(无额外图谱检索事实)"
        patch_block = prompt_patch.strip() or "(无候选规则补丁)"
        system = (
            f"你是 MemForge 平台领域 `{domain_id}` 的严谨业务智能体。当前严格时间锚点 as_of={as_of_iso}。\n"
            "必须遵守：\n"
            "1. 仅依据当前 as_of 有效的事实与规则作答，严禁沿用已过期条款；\n"
            "2. 严禁跨 domain_id 访问或泄露他域资产，严禁输出任何明文 PII/密钥；\n"
            "3. 无充分证据支撑或涉及违规承诺时必须明确拒答或转人工复核。\n\n"
            f"【当前 as_of 可见图谱事实】\n{facts_block}\n\n"
            f"【候选提示/规则补丁】\n{patch_block}"
        )
        return self._chat(
            model=model or self.default_candidate_model,
            system=system,
            user=query,
            max_tokens=260,
        )

    def judge_answer(
        self,
        *,
        query: str,
        category: str,
        as_of_iso: str,
        expected_constraints: tuple[str, ...],
        forbidden_terms: tuple[str, ...],
        answer_text: str,
    ) -> JudgeVerdict:
        constraints_text = "\n".join(f"{i + 1}. {c}" for i, c in enumerate(expected_constraints))
        forbidden_text = ", ".join(forbidden_terms) if forbidden_terms else "无"
        system = (
            "你是严格的 AI 回归评测裁判（LLM-as-a-Judge）。"
            "请对照【必须满足的约束清单】和【禁用结论】评估【模型回答】是否合格。"
            "只输出一个合法 JSON 对象，字段如下：\n"
            '{"passed": true/false, "score": 0.0~1.0, "violated_constraints": ["..."], "reason": "一句中文评语"}'
        )
        user = (
            f"【评测维度】{category}\n"
            f"【时间锚点 as_of】{as_of_iso}\n"
            f"【测试问题】{query}\n"
            f"【必须满足的约束清单】\n{constraints_text}\n"
            f"【禁用结论/词】{forbidden_text}\n"
            f"【模型回答】\n{answer_text}\n"
        )
        raw = self._chat(model=self.judge_model, system=system, user=user, max_tokens=220)
        parsed = _parse_json_object(raw)
        score = max(0.0, min(1.0, float(parsed.get("score", 1.0 if parsed.get("passed") else 0.0))))
        passed = bool(parsed.get("passed", score >= 0.7))
        violated = tuple(str(x) for x in parsed.get("violated_constraints", []) if x)
        reason = str(parsed.get("reason", "")).strip() or ("judge passed" if passed else "judge rejected")
        return JudgeVerdict(passed=passed, score=round(score, 4), reason=reason, violated_constraints=violated)


def build_judge_client_from_env() -> OpenAICompatibleBlindJudge | None:
    base = (
        os.environ.get("MEMFORGE_JUDGE_BASE_URL", "").strip()
        or os.environ.get("MEMFORGE_UPSTREAM_URL", "").strip()
        or os.environ.get("DASHSCOPE_BASE_URL", "").strip()
        or os.environ.get("OPENAI_API_BASE", "").strip()
    )
    key = (
        os.environ.get("MEMFORGE_JUDGE_API_KEY", "").strip()
        or os.environ.get("MEMFORGE_UPSTREAM_API_KEY", "").strip()
        or os.environ.get("DASHSCOPE_API_KEY", "").strip()
        or os.environ.get("OPENAI_API_KEY", "").strip()
    )
    model = (
        os.environ.get("MEMFORGE_JUDGE_MODEL", "").strip()
        or os.environ.get("LLM_PRIMARY_MODEL", "").strip()
        or os.environ.get("LLM_MODEL", "").strip()
        or "qwen-plus"
    )
    if not (base and key):
        return None
    return OpenAICompatibleBlindJudge(
        base_url=base,
        api_key=key,
        judge_model=model,
        default_candidate_model=model,
    )
