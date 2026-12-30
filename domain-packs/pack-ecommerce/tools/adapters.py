"""Read-only E-Commerce Business Tool Adapters (Domain Pack Slot 2 Reference Implementation).

Provides deterministic, read-only local reference implementations for the two
`business-adapter` tools declared in `pack-ecommerce/pack.yaml`:
- `ecom_catalog_pricing_lookup`
- `ecom_document_evidence_fetch`

In production, swap the backing data source to your internal catalog/OMS read replica
while preserving the exact input/output contract and PII-redacted boundaries.
"""

from __future__ import annotations

from typing import Any

DOMAIN_ID = "ecommerce"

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


def ecom_catalog_pricing_lookup(params: dict[str, Any]) -> dict[str, Any]:
    sku_key = str(params.get("sku_key", "")).strip()
    if sku_key and sku_key in _DEMO_CATALOG:
        return {"found": True, "sku": _DEMO_CATALOG[sku_key]}
    return {"found": False, "available_skus": sorted(_DEMO_CATALOG.keys())}


def ecom_document_evidence_fetch(params: dict[str, Any]) -> dict[str, Any]:
    doc_id = str(params.get("doc_id", "")).strip() or "DOC-DEMO-001"
    return {
        "doc_id": doc_id,
        "doc_type": str(params.get("doc_type", "return_refund_claim")),
        "sku_key": str(params.get("sku_key", "SKU-FRESH-001")),
        "hours_since_delivery": float(params.get("hours_since_delivery", 36.0)),
        "claim_amount_cents": int(params.get("claim_amount_cents", 19900)),
        "evidence_attachments": ["appearance_intact_photo.jpg"],
        "ocr_confidence": 0.97,
        "redacted": True,
    }
