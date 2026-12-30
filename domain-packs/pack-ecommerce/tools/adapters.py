"""Read-only E-Commerce Business Tool Adapters (Domain Pack Slot 2 Production-Ready Adapter).

Implements the two read-only `business-adapter` tools declared in `pack-ecommerce/pack.yaml`:
- `ecom_catalog_pricing_lookup`
- `ecom_document_evidence_fetch`

Behavior:
1. When `MEMFORGE_ECOM_BIZ_API_URL` is configured (must be `https://` or loopback), executes
   strict read-only HTTP `GET` calls with bounded timeout (`MEMFORGE_ECOM_BIZ_TIMEOUT_SEC`,
   default 3.0s) and an in-process circuit breaker (3 consecutive failures -> 30s open).
2. Falls back deterministically to curated local catalog/evidence fixtures whenever no
   remote business API is configured or the circuit breaker opens, always tagging
   `source: "remote_http" | "local_fallback"` and preserving PII-safe boundaries.
"""

from __future__ import annotations

import json
import os
import time
from typing import Any
from urllib.error import URLError
from urllib.parse import urlencode, urlparse
from urllib.request import Request, urlopen

DOMAIN_ID = "ecommerce"

_CIRCUIT_FAILURES: dict[str, int] = {}
_CIRCUIT_OPEN_UNTIL: dict[str, float] = {}
_FAILURE_THRESHOLD = 3
_COOLDOWN_SEC = 30.0

_DEMO_CATALOG: dict[str, dict[str, Any]] = {
    "SKU-DOWN-M": {
        "sku_key": "SKU-DOWN-M",
        "spu_key": "SPU-DOWN-2026",
        "name": "轻薄修身鹅绒羽绒服 (M码/黑色)",
        "category_code": "apparel",
        "list_price_cents": 79900,
        "stock_status": "in_stock",
        "supports_7d_return": True,
        "size_guide": {"M": "168-174cm / 58-65kg (修身)", "L": "173-178cm / 65-73kg (标准)"},
    },
    "SKU-FRESH-001": {
        "sku_key": "SKU-FRESH-001",
        "spu_key": "SPU-FRESH-001",
        "name": "智利车厘子 2kg 生鲜礼盒",
        "category_code": "fresh_produce",
        "list_price_cents": 19900,
        "stock_status": "in_stock",
        "is_fresh_or_perishable": True,
        "supports_7d_return": False,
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
    base_url = os.environ.get("MEMFORGE_ECOM_BIZ_API_URL", "").strip().rstrip("/")
    if not base_url:
        return None, "unconfigured"
    if not _is_safe_readonly_url(base_url):
        return None, "unsafe_url_blocked"

    now = time.monotonic()
    if _CIRCUIT_OPEN_UNTIL.get(endpoint_path, 0.0) > now:
        return None, "circuit_open"

    timeout = float(os.environ.get("MEMFORGE_ECOM_BIZ_TIMEOUT_SEC", "3.0"))
    token = os.environ.get("MEMFORGE_ECOM_BIZ_API_TOKEN", "").strip()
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
                raise ValueError("Remote business API must return a JSON object")
            _CIRCUIT_FAILURES[endpoint_path] = 0
            _CIRCUIT_OPEN_UNTIL[endpoint_path] = 0.0
            return {**parsed, "source": "remote_http", "circuit_state": "closed"}, ""
    except Exception as exc:
        fails = _CIRCUIT_FAILURES.get(endpoint_path, 0) + 1
        _CIRCUIT_FAILURES[endpoint_path] = fails
        if fails >= _FAILURE_THRESHOLD:
            _CIRCUIT_OPEN_UNTIL[endpoint_path] = now + _COOLDOWN_SEC
        return None, f"{type(exc).__name__}: {exc}"


def ecom_catalog_pricing_lookup(params: dict[str, Any]) -> dict[str, Any]:
    remote, reason = _try_remote_readonly_get("catalog/pricing", params)
    if remote is not None:
        return remote

    sku_key = str(params.get("sku_key", "") or params.get("query", "")).strip()
    if sku_key and sku_key in _DEMO_CATALOG:
        return {
            "found": True,
            "sku": _DEMO_CATALOG[sku_key],
            "source": "local_fallback",
            "fallback_reason": reason,
        }
    return {
        "found": False,
        "available_skus": sorted(_DEMO_CATALOG.keys()),
        "catalog_preview": list(_DEMO_CATALOG.values()),
        "source": "local_fallback",
        "fallback_reason": reason,
    }


def ecom_document_evidence_fetch(params: dict[str, Any]) -> dict[str, Any]:
    remote, reason = _try_remote_readonly_get("audit/evidence", params)
    if remote is not None:
        return remote

    doc_id = str(params.get("doc_id", "") or params.get("query", "")).strip() or "DOC-DEMO-001"
    return {
        "doc_id": doc_id,
        "doc_type": str(params.get("doc_type", "return_refund_claim")),
        "sku_key": str(params.get("sku_key", "SKU-FRESH-001")),
        "hours_since_delivery": float(params.get("hours_since_delivery", 36.0)),
        "claim_amount_cents": int(params.get("claim_amount_cents", 19900)),
        "evidence_attachments": ["appearance_intact_photo.jpg"],
        "ocr_confidence": 0.97,
        "redacted": True,
        "source": "local_fallback",
        "fallback_reason": reason,
    }
