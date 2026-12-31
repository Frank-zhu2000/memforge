"""Zero-dependency Python client SDK for MemForge (`memforge_sdk`).

Uses pure Python 3.11+ stdlib (`urllib.request`) so any business service, LangChain
chain, or OpenAI Agents SDK app can connect to MemForge in 3 lines with zero dependency
conflicts.
"""

from __future__ import annotations

import json
import time
import uuid
from dataclasses import dataclass
from typing import Any
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen


class MemForgeApiError(RuntimeError):
    """Raised when MemForge Proxy or Ontology-RSI returns a non-2xx HTTP status."""

    def __init__(self, status: int, url: str, body: Any) -> None:
        self.status = status
        self.url = url
        self.body = body
        super().__init__(f"MemForge API HTTP {status} on {url}: {body}")


@dataclass(frozen=True)
class ChatProxyResponse:
    data: dict[str, Any]
    trace_id: str
    route_mode: str


class MemForgeClient:
    """Domain-agnostic HTTP client covering MemForge Proxy & Ontology-RSI."""

    def __init__(
        self,
        *,
        proxy_url: str = "http://127.0.0.1:8787",
        ontology_rsi_url: str = "http://127.0.0.1:8790",
        api_key: str = "",
        bearer_token: str = "",
        admin_token: str = "",
        default_domain_id: str = "",
        default_role_id: str = "",
        default_scenario_id: str = "",
        default_team_id: str = "",
        timeout_sec: float = 30.0,
    ) -> None:
        self._proxy_base = proxy_url.rstrip("/")
        self._ontology_base = ontology_rsi_url.rstrip("/")
        self._api_key = api_key.strip()
        self._bearer_token = bearer_token.strip()
        self._admin_token = admin_token.strip()
        self._default_domain_id = default_domain_id.strip()
        self._default_role_id = default_role_id.strip()
        self._default_scenario_id = default_scenario_id.strip()
        self._default_team_id = default_team_id.strip()
        self._timeout_sec = max(0.5, float(timeout_sec))

    def _resolve_domain(self, domain_id: str | None) -> str:
        resolved = (domain_id or self._default_domain_id).strip()
        if not resolved:
            raise ValueError("domain_id is required (pass explicitly or configure default_domain_id)")
        return resolved

    def _headers(
        self,
        *,
        domain_id: str | None = None,
        role_id: str | None = None,
        scenario_id: str | None = None,
        team_id: str | None = None,
        session_id: str | None = None,
        trace_id: str | None = None,
        traceparent: str | None = None,
        inject_context: bool | None = None,
        extra: dict[str, str] | None = None,
    ) -> dict[str, str]:
        hdrs: dict[str, str] = {"Content-Type": "application/json", **(extra or {})}
        if self._api_key:
            hdrs["X-MemForge-Api-Key"] = self._api_key
        if self._bearer_token and "Authorization" not in hdrs:
            hdrs["Authorization"] = f"Bearer {self._bearer_token}"
        if domain_id:
            hdrs["X-MemForge-Domain"] = domain_id
        r = role_id or self._default_role_id
        s = scenario_id or self._default_scenario_id
        t = team_id or self._default_team_id
        if r:
            hdrs["X-MemForge-Role"] = r
        if s:
            hdrs["X-MemForge-Scenario"] = s
        if t:
            hdrs["X-MemForge-Team-Id"] = t
        if session_id:
            hdrs["X-MemForge-Session-Id"] = session_id
        if trace_id:
            hdrs["X-MemForge-Trace-Id"] = trace_id
        if traceparent:
            hdrs["traceparent"] = traceparent
        if inject_context is not None:
            hdrs["X-MemForge-Inject-Context"] = "true" if inject_context else "false"
        return hdrs

    def _request_json(
        self,
        method: str,
        url: str,
        *,
        headers: dict[str, str] | None = None,
        payload: dict[str, Any] | None = None,
    ) -> tuple[dict[str, Any], dict[str, str]]:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
        req = Request(url, data=data, headers=headers or {}, method=method)
        try:
            with urlopen(req, timeout=self._timeout_sec) as resp:  # noqa: S310
                raw = resp.read().decode("utf-8")
                parsed = json.loads(raw) if raw.strip() else {}
                resp_headers = {k.lower(): v for k, v in resp.headers.items()}
                return (parsed if isinstance(parsed, dict) else {"data": parsed}), resp_headers
        except HTTPError as exc:
            err_raw = exc.read().decode("utf-8", errors="replace")
            try:
                err_body: Any = json.loads(err_raw)
            except Exception:
                err_body = err_raw
            raise MemForgeApiError(exc.code, url, err_body) from exc

    def list_domains(self) -> dict[str, Any]:
        body, _ = self._request_json("GET", f"{self._proxy_base}/v1/domains", headers=self._headers())
        return body

    def chat_completions(
        self,
        payload: dict[str, Any],
        *,
        domain_id: str | None = None,
        role_id: str | None = None,
        scenario_id: str | None = None,
        session_id: str | None = None,
        trace_id: str | None = None,
        inject_context: bool | None = None,
    ) -> ChatProxyResponse:
        dom = self._resolve_domain(domain_id)
        tid = trace_id or str(uuid.uuid4())
        hdrs = self._headers(
            role_id=role_id,
            scenario_id=scenario_id,
            session_id=session_id,
            trace_id=tid,
            inject_context=inject_context,
        )
        body, resp_h = self._request_json(
            "POST",
            f"{self._proxy_base}/v1/domains/{quote(dom, safe='')}/chat/completions",
            headers=hdrs,
            payload=payload,
        )
        return ChatProxyResponse(
            data=body,
            trace_id=resp_h.get("x-memforge-trace-id", tid),
            route_mode=resp_h.get("x-memforge-route-mode", "base"),
        )

    def put_memory(
        self,
        *,
        layer: str,
        slot_tag: str,
        title: str,
        content: str,
        domain_id: str | None = None,
        visibility: str = "team",
        allowed_roles: list[str] | None = None,
        source_trace_id: str | None = None,
    ) -> dict[str, Any]:
        dom = self._resolve_domain(domain_id)
        body_payload: dict[str, Any] = {
            "layer": layer,
            "slot_tag": slot_tag,
            "title": title,
            "content": content,
            "visibility": visibility,
        }
        if allowed_roles is not None:
            body_payload["allowed_roles"] = allowed_roles
        if source_trace_id:
            body_payload["source_trace_id"] = source_trace_id
        body, _ = self._request_json(
            "POST",
            f"{self._proxy_base}/v1/domains/{quote(dom, safe='')}/memory",
            headers=self._headers(),
            payload=body_payload,
        )
        return body

    def assemble_memory(
        self,
        *,
        domain_id: str | None = None,
        role_id: str | None = None,
        as_of: str | None = None,
        include_cross_domains: list[str] | None = None,
    ) -> dict[str, Any]:
        dom = self._resolve_domain(domain_id)
        payload: dict[str, Any] = {}
        if as_of:
            payload["as_of"] = as_of
        if include_cross_domains:
            payload["include_cross_domains"] = include_cross_domains
        body, _ = self._request_json(
            "POST",
            f"{self._proxy_base}/v1/domains/{quote(dom, safe='')}/memory/assemble",
            headers=self._headers(role_id=role_id),
            payload=payload,
        )
        return body

    def report_reward(
        self,
        *,
        signal_id: str,
        reward_score: float,
        domain_id: str | None = None,
        trace_id: str | None = None,
        turn_id: str | None = None,
        hard_verified: bool = True,
        lora_slot_id: str | None = None,
        campaign_mutation_flagged: bool | None = None,
        correction_text: str | None = None,
    ) -> dict[str, Any]:
        dom = self._resolve_domain(domain_id)
        payload: dict[str, Any] = {
            "signal_id": signal_id,
            "reward_score": reward_score,
            "hard_verified": hard_verified,
        }
        if trace_id:
            payload["trace_id"] = trace_id
        if turn_id:
            payload["turn_id"] = turn_id
        if lora_slot_id:
            payload["lora_slot_id"] = lora_slot_id
        if campaign_mutation_flagged is not None:
            payload["campaign_mutation_flagged"] = campaign_mutation_flagged
        if correction_text:
            payload["correction_text"] = correction_text
        body, _ = self._request_json(
            "POST",
            f"{self._proxy_base}/v1/domains/{quote(dom, safe='')}/rewards",
            headers=self._headers(),
            payload=payload,
        )
        return body

    def call_tool(
        self,
        *,
        tool_id: str,
        args: dict[str, Any] | None = None,
        domain_id: str | None = None,
        role_id: str | None = None,
    ) -> dict[str, Any]:
        dom = self._resolve_domain(domain_id)
        payload: dict[str, Any] = {"domain_id": dom, "tool_id": tool_id, "args": args or {}}
        if role_id or self._default_role_id:
            payload["role_id"] = role_id or self._default_role_id
        body, _ = self._request_json(
            "POST",
            f"{self._proxy_base}/v3/tools/call",
            headers=self._headers(domain_id=dom, role_id=role_id),
            payload=payload,
        )
        return body

    def trigger_refine(
        self,
        *,
        evidence_summary: str,
        domain_id: str | None = None,
        page_id: str | None = None,
        delta_ops: list[dict[str, Any]] | None = None,
        async_mode: bool = True,
        is_manual_refine: bool = True,
        hard_verified: bool = True,
    ) -> dict[str, Any]:
        dom = self._resolve_domain(domain_id)
        payload: dict[str, Any] = {
            "evidence_summary": evidence_summary,
            "async": async_mode,
            "is_manual_refine": is_manual_refine,
            "hard_verified": hard_verified,
        }
        if page_id:
            payload["page_id"] = page_id
        if delta_ops is not None:
            payload["delta_ops"] = delta_ops
        body, _ = self._request_json(
            "POST",
            f"{self._proxy_base}/v1/domains/{quote(dom, safe='')}/refine",
            headers=self._headers(),
            payload=payload,
        )
        return body

    def wait_for_job(self, job_id: str, *, poll_interval_sec: float = 0.2, timeout_sec: float = 30.0) -> dict[str, Any]:
        deadline = time.monotonic() + max(0.5, timeout_sec)
        while time.monotonic() < deadline:
            body, _ = self._request_json(
                "GET",
                f"{self._proxy_base}/v1/jobs/{quote(job_id, safe='')}",
                headers=self._headers(),
            )
            if body.get("status") in ("succeeded", "failed"):
                return body
            time.sleep(max(0.02, poll_interval_sec))
        raise TimeoutError(f"Timed out waiting for MemForge job '{job_id}'")

    def query_ontology(
        self,
        *,
        query: str,
        domain_id: str | None = None,
        as_of: str | None = None,
        max_hops: int = 3,
        top_k: int = 10,
    ) -> dict[str, Any]:
        dom = self._resolve_domain(domain_id)
        payload: dict[str, Any] = {"query": query, "max_hops": max_hops, "top_k": top_k}
        if as_of:
            payload["as_of"] = as_of
        body, _ = self._request_json(
            "POST",
            f"{self._ontology_base}/v1/domains/{quote(dom, safe='')}/query",
            headers={"Content-Type": "application/json"},
            payload=payload,
        )
        return body

    def run_hygiene(
        self,
        *,
        domain_id: str | None = None,
        dry_run: bool = True,
        stale_days: int = 90,
        dedup_threshold: float = 0.8,
        as_of: str | None = None,
    ) -> dict[str, Any]:
        dom = self._resolve_domain(domain_id)
        payload: dict[str, Any] = {
            "dry_run": dry_run,
            "stale_days": stale_days,
            "dedup_threshold": dedup_threshold,
        }
        if as_of:
            payload["as_of"] = as_of
        body, _ = self._request_json(
            "POST",
            f"{self._ontology_base}/v1/domains/{quote(dom, safe='')}/hygiene",
            headers={"Content-Type": "application/json"},
            payload=payload,
        )
        return body

    def reload_domains(self, *, admin_token: str | None = None) -> dict[str, Any]:
        token = (admin_token if admin_token is not None else self._admin_token).strip()
        hdrs = {"X-MemForge-Admin-Token": token} if token else {}
        body, _ = self._request_json("POST", f"{self._proxy_base}/api/panel/domains/reload", headers=hdrs)
        return body


class MemForgeRewardCallback:
    """Lightweight Agent/LangChain-compatible callback emitting external hard rewards."""

    def __init__(self, client: MemForgeClient, *, domain_id: str | None = None, default_signal_id: str) -> None:
        self._client = client
        self._domain_id = domain_id
        self._default_signal_id = default_signal_id

    def on_verification_result(
        self,
        *,
        passed: bool,
        trace_id: str,
        signal_id: str | None = None,
        correction_text: str | None = None,
        lora_slot_id: str | None = None,
    ) -> dict[str, Any]:
        return self._client.report_reward(
            domain_id=self._domain_id,
            signal_id=signal_id or self._default_signal_id,
            reward_score=1.0 if passed else -1.0,
            trace_id=trace_id,
            hard_verified=True,
            lora_slot_id=lora_slot_id,
            correction_text=correction_text,
        )
