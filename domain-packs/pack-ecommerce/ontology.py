"""E-Commerce Domain Ontology (Shopping Guide · Operations · Document Audit).

All relations inherit ``BiTemporalEvidenceEdge`` so promo windows, price rules,
and audit criteria carry strict business validity (valid_at/invalid_at),
transaction audit time (created_at/expired_at), and evidence proof counts.
"""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import Field

from shared.contracts.bitemporal_edge import BiTemporalEvidenceEdge, DomainEntity

DOMAIN_ID = "ecommerce"


class ProductSPU(DomainEntity):
    domain_id: str = DOMAIN_ID
    entity_type: str = "ProductSPU"
    brand: str = ""
    category_path: str = ""
    selling_points: list[str] = Field(default_factory=list)
    prohibited_claims: list[str] = Field(default_factory=list, description="广告法/导购禁说红线")
    compliance_cert_types: list[str] = Field(default_factory=list, description="必需资质证照类型如3C/食品经营许可/化妆品备案")
    season_tag: str = ""
    target_audience: str = ""


class ProductSKU(DomainEntity):
    domain_id: str = DOMAIN_ID
    entity_type: str = "ProductSKU"
    spu_key: str
    category_code: str = ""
    specs: dict[str, str] = Field(default_factory=dict, description="尺码/颜色/容量等规格")
    size_chart_cm: dict[str, str] = Field(default_factory=dict, description="身高体重或衣长胸围尺码对照")
    list_price_cents: int = Field(ge=0)
    return_policy_code: str = "7d_unconditional"
    supports_7d_return: bool = True
    is_fresh_or_perishable: bool = False
    is_custom_made: bool = False
    stock_status: Literal["in_stock", "presale", "out_of_stock"] = "in_stock"


class Campaign(DomainEntity):
    domain_id: str = DOMAIN_ID
    entity_type: str = "Campaign"
    campaign_type: Literal["flash_sale", "full_reduction", "vip_exclusive", "platform_mega"]
    start_at: datetime
    end_at: datetime
    stackable_group: str = "default"
    channel_scope: list[str] = Field(default_factory=lambda: ["app_main"])
    price_protection_days: int = Field(default=0, ge=0)
    is_mutation_flagged: bool = Field(
        default=False,
        description="运营临时规则突变标记：置 True 时触发内→外飞轮 LoRA 熔断兜底",
    )


class CouponRule(DomainEntity):
    domain_id: str = DOMAIN_ID
    entity_type: str = "CouponRule"
    coupon_scope: Literal["cross_store", "store", "category", "sku", "vip_voucher"] = "store"
    threshold_cents: int = Field(ge=0)
    discount_cents: int = Field(ge=0)
    max_discount_cents: int | None = Field(default=None, ge=0)
    min_member_tier: Literal["normal", "vip", "svip", "enterprise"] = "normal"
    exclusive_with: list[str] = Field(default_factory=list)
    applicable_categories: list[str] = Field(default_factory=list)


class BuyerProfile(DomainEntity):
    domain_id: str = DOMAIN_ID
    entity_type: str = "BuyerProfile"
    tier: Literal["normal", "vip", "svip", "enterprise"] = "normal"
    height_cm: int | None = Field(default=None, ge=50, le=250)
    weight_kg: float | None = Field(default=None, gt=0.0, le=300.0)
    fit_preference: Literal["slim", "regular", "loose", ""] = ""
    size_preferences: dict[str, str] = Field(default_factory=dict)
    budget_band: str = ""
    style_tags: list[str] = Field(default_factory=list)
    sensitive_allergens: list[str] = Field(default_factory=list)


class OrderRecord(DomainEntity):
    domain_id: str = DOMAIN_ID
    entity_type: str = "OrderRecord"
    order_status: Literal["pending", "paid", "shipped", "delivered", "refunding", "closed"]
    total_paid_cents: int = Field(ge=0)
    sku_keys: list[str] = Field(default_factory=list)
    signed_at: datetime | None = None
    has_shipping_insurance: bool = False
    invoice_type: Literal["none", "personal_e", "company_normal", "vat_special"] = "none"
    channel: str = "app_main"


class AuditDocument(DomainEntity):
    """Target artifact for the high-frequency Document Audit scenario."""

    domain_id: str = DOMAIN_ID
    entity_type: str = "AuditDocument"
    doc_type: Literal[
        "return_refund_claim",
        "invoice_verification",
        "merchant_qualification",
        "shipping_insurance_claim",
        "abnormal_order_risk",
    ]
    order_key: str = ""
    claim_amount_cents: int = Field(default=0, ge=0)
    submitted_at: datetime | None = None
    hours_since_delivery: float | None = Field(default=None, ge=0.0)
    ocr_confidence: float = Field(default=1.0, ge=0.0, le=1.0)
    extracted_fields: dict[str, str] = Field(default_factory=dict)
    evidence_attachments: list[str] = Field(default_factory=list)
    missing_evidences: list[str] = Field(default_factory=list)
    recommended_action: Literal["auto_approve", "hard_reject", "manual_review", "pending"] = "pending"


class AuditRule(DomainEntity):
    """Versioned, time-bounded compliance/auditing rule."""

    domain_id: str = DOMAIN_ID
    entity_type: str = "AuditRule"
    rule_code: str
    clause_version: str = "1.0"
    applies_to_doc_type: str
    decision_criteria: str
    required_evidences: list[str] = Field(default_factory=list)
    exception_conditions: list[str] = Field(default_factory=list)
    max_auto_approve_cents: int = Field(default=50000, ge=0)
    escalation_queue: str = "manual_audit_l1"
    severity: Literal["hard_reject", "manual_review", "warning"] = "manual_review"


class OpsInsight(DomainEntity):
    """Consolidated merchandising/campaign lesson refined via Outer Flywheel."""

    domain_id: str = DOMAIN_ID
    entity_type: str = "OpsInsight"
    metric_impact: str = ""
    applicable_window: str = ""
    root_cause_tag: str = ""
    recommended_sop_action: str = ""
    validated_by_hard_metric: bool = True


class EcommerceRelationEdge(BiTemporalEvidenceEdge):
    domain_id: str = DOMAIN_ID
    relation: Literal[
        "HAS_SKU",
        "ELIGIBLE_FOR_CAMPAIGN",
        "STACKS_WITH",
        "CONFLICTS_WITH",
        "PREFERS_ATTRIBUTE",
        "GOVERNED_BY_RULE",
        "AUDITED_AGAINST",
        "SUPERSEDES_RULE",
        "DERIVED_FROM_CAMPAIGN",
    ]
