"""Internal Engineering & R&D Asset Ontology (CodeGraph · Rules · ADRs · Incidents)."""

from __future__ import annotations

from typing import Literal

from pydantic import Field

from shared.contracts.bitemporal_edge import BiTemporalEvidenceEdge, DomainEntity

DOMAIN_ID = "engineering"


class Repository(DomainEntity):
    domain_id: str = DOMAIN_ID
    entity_type: str = "Repository"
    default_branch: str = "main"
    primary_language: str = ""
    owner_team: str = ""


class ServiceModule(DomainEntity):
    domain_id: str = DOMAIN_ID
    entity_type: str = "ServiceModule"
    repo_key: str
    path_prefix: str
    frozen_do_not_refactor: bool = False


class ApiEndpoint(DomainEntity):
    domain_id: str = DOMAIN_ID
    entity_type: str = "ApiEndpoint"
    service_key: str
    method: str
    route: str
    deprecated: bool = False


class ArchitectureDecision(DomainEntity):
    domain_id: str = DOMAIN_ID
    entity_type: str = "ArchitectureDecision"
    adr_code: str
    status: Literal["proposed", "accepted", "superseded", "deprecated"] = "accepted"
    rationale: str = ""


class CodingRule(DomainEntity):
    domain_id: str = DOMAIN_ID
    entity_type: str = "CodingRule"
    rule_code: str
    severity: Literal["must", "should", "forbid"] = "must"
    scope_glob: str = "**/*"
    verification_cmd: str = ""


class IncidentRecord(DomainEntity):
    domain_id: str = DOMAIN_ID
    entity_type: str = "IncidentRecord"
    severity: Literal["P0", "P1", "P2", "P3"] = "P2"
    root_cause: str = ""
    mitigation_lesson: str = ""


class ReusableSkill(DomainEntity):
    domain_id: str = DOMAIN_ID
    entity_type: str = "ReusableSkill"
    skill_name: str
    trigger_boundary: str = ""
    steps_markdown: str = ""


class EngineeringRelationEdge(BiTemporalEvidenceEdge):
    domain_id: str = DOMAIN_ID
    relation: Literal[
        "CONTAINS_MODULE",
        "EXPOSES_API",
        "CALLS_API",
        "GOVERNED_BY_ADR",
        "ENFORCES_RULE",
        "CAUSED_BY_MODULE",
        "PREVENTED_BY_RULE",
        "SUPERSEDES_ADR",
    ]
