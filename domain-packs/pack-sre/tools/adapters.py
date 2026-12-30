"""Read-only SRE Alert & SLO Context Business Tool Adapter (Domain Pack Slot 2).

Implements `sre_alert_context_fetch` declared in `pack-sre/pack.yaml`:
1. When `MEMFORGE_SRE_BIZ_API_URL` is configured (strictly `https://` or loopback), executes
   read-only HTTP `GET` calls with bounded timeout and a 3-failure / 30s circuit breaker.
2. Falls back deterministically to curated local alert/SLO fixtures whenever unconfigured or
   circuit-open, always preserving read-only and PII-safe boundaries.
"""

from __future__ import annotations

import json
import os
import time
from typing import Any
from urllib.error import URLError
from urllib.parse import urlencode, urlparse
from urllib.request import Request, urlopen

DOMAIN_ID = "sre"

_CIRCUIT_FAILURES: dict[str, int] = {}
_CIRCUIT_OPEN_UNTIL: dict[str, float] = {}
_FAILURE_THRESHOLD = 3
_COOLDOWN_SEC = 30.0

_DEMO_ALERTS: dict[str, dict[str, Any]] = {
    "ALT-GW-P99": {
        "alert_code": "ALT-GW-P99",
        "service": "gateway-edge",
        "tier": "tier0",
        "severity": "P1",
        "slo_burn_rate_5m": 6.4,
        "recent_deploys_30m": [{"change_id": "CHG-20261201-09", "service": "auth-pool", "canary_pct": 15}],
        "active_incidents": [],
    },
    "ALT-DB-CONN": {
        "alert_code": "ALT-DB-CONN",
        "service": "order-ledger-db",
        "tier": "tier0",
        "severity": "P1",
        "slo_burn_rate_5m": 9.1,
        "recent_deploys_30m": [],
        "active_incidents": ["INC-2026-1108"],
    },
}


def _is_safe_readonly_url(url: str) -> bool:
    parsed = urlparse(url)
    if parsed.scheme == "https":
        return True
    if parsed.scheme == "http" and parsed.hostname in ("127.0.0.1", "localhost", "::1"):
        return True
    return False


def _try_remote_readonly_get(endpoint_path: str, query_params: dict[str, Any]) -> tuple[dict[str, Any] | None, str]:
    base_url = os.environ.get("MEMFORGE_SRE_BIZ_API_URL", "").strip().rstrip("/")
    if not base_url:
        return None, "unconfigured"
    if not _is_safe_readonly_url(base_url):
        return None, "unsafe_url_blocked"

    now = time.monotonic()
    if _CIRCUIT_OPEN_UNTIL.get(endpoint_path, 0.0) > now:
        return None, "circuit_open"

    timeout = float(os.environ.get("MEMFORGE_SRE_BIZ_TIMEOUT_SEC", "3.0"))
    token = os.environ.get("MEMFORGE_SRE_BIZ_API_TOKEN", "").strip()
    filtered = {k: str(v) for k, v in query_params.items() if v is not None and str(v).strip() != ""}
    qs = urlencode(filtered)
    full_url = f"{base_url}/{endpoint_path.lstrip('/')}" + (f"?{qs}" if qs else "")

    headers = {"Accept": "application/json", "X-MemForge-Domain": DOMAIN_ID}
    if token:
        headers["Authorization"] = f"Bearer {token}"

    try:
        req = Request(full_url, headers=headers, method="GET")
        with urlopen(req, timeout=timeout) as resp:  # noqa: S310 (scheme/host verified above)
            if resp.status != 200:
                raise URLError(f"HTTP {resp.status}")
            parsed = json.loads(resp.read().decode("utf-8"))
            if not isinstance(parsed, dict):
                raise ValueError("Remote SRE API must return a JSON object")
            _CIRCUIT_FAILURES[endpoint_path] = 0
            _CIRCUIT_OPEN_UNTIL[endpoint_path] = 0.0
            return {**parsed, "source": "remote_http", "circuit_state": "closed"}, ""
    except Exception as exc:
        fails = _CIRCUIT_FAILURES.get(endpoint_path, 0) + 1
        _CIRCUIT_FAILURES[endpoint_path] = fails
        if fails >= _FAILURE_THRESHOLD:
            _CIRCUIT_OPEN_UNTIL[endpoint_path] = now + _COOLDOWN_SEC
        return None, f"{type(exc).__name__}: {exc}"


def sre_alert_context_fetch(params: dict[str, Any]) -> dict[str, Any]:
    remote, reason = _try_remote_readonly_get("alerts/context", params)
    if remote is not None:
        return remote

    alert_code = str(params.get("alert_code", "") or params.get("query", "")).strip()
    if alert_code and alert_code in _DEMO_ALERTS:
        return {
            "found": True,
            "alert": _DEMO_ALERTS[alert_code],
            "source": "local_fallback",
            "fallback_reason": reason,
        }
    return {
        "found": False,
        "available_alerts": sorted(_DEMO_ALERTS.keys()),
        "alerts_preview": list(_DEMO_ALERTS.values()),
        "source": "local_fallback",
        "fallback_reason": reason,
    }
