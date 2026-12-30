"""SRE Reliability & Incident Triage Ontology (Services · Runbooks · Alerts · Freeze Windows · Postmortems)."""

from __future__ import annotations

from typing import Literal

from shared.contracts.bitemporal_edge import BiTemporalEvidenceEdge, DomainEntity

DOMAIN_ID = "sre"


class ServiceNode(DomainEntity):
    domain_id: str = DOMAIN_ID
    entity_type: str = "ServiceNode"
    tier: Literal["tier0", "tier1", "tier2"] = "tier1"
    slo_target: float = 0.999
    owner_oncall_group: str = ""


class RunbookSOP(DomainEntity):
    domain_id: str = DOMAIN_ID
    entity_type: str = "RunbookSOP"
    runbook_code: str
    risk_level: Literal["safe_readonly", "reversible_mitigation", "high_risk_requires_approval"] = (
        "reversible_mitigation"
    )
    rollback_command_ref: str = ""


class AlertRule(DomainEntity):
    domain_id: str = DOMAIN_ID
    entity_type: str = "AlertRule"
    alert_code: str
    severity: Literal["P0", "P1", "P2", "P3"] = "P1"
    threshold_expr: str = ""


class ChangeWindow(DomainEntity):
    domain_id: str = DOMAIN_ID
    entity_type: str = "ChangeWindow"
    window_code: str
    freeze_level: Literal["hard_freeze", "approval_only", "normal"] = "hard_freeze"
    reason: str = ""


class PostmortemIncident(DomainEntity):
    domain_id: str = DOMAIN_ID
    entity_type: str = "PostmortemIncident"
    incident_code: str
    severity: Literal["P0", "P1", "P2", "P3"] = "P1"
    mttr_minutes: int = 0
    root_cause_summary: str = ""


class SreRelationEdge(BiTemporalEvidenceEdge):
    domain_id: str = DOMAIN_ID
    relation: Literal[
        "DEPENDS_ON_SERVICE",
        "MONITORED_BY_ALERT",
        "MITIGATED_BY_RUNBOOK",
        "FROZEN_DURING_WINDOW",
        "TRIGGERED_INCIDENT",
        "PREVENTED_BY_GUARDRAIL",
        "SUPERSEDES_RUNBOOK",
    ]
