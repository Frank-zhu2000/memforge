"""Dual-mode ATIF Ledger Reader (Local JSONL WAL + Remote ClickHouse HTTP JSONEachRow).

Consumes strictly the 3 training-relevant tables defined in `shared/contracts/atif_ledger.sql`:
- `atif_trajectories`
- `decision_gate_logs`
- `external_reward_events`
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Protocol

import httpx


def parse_ledger_ts(raw: str) -> datetime:
    """Parse ClickHouse DateTime64 ('YYYY-MM-DD HH:MM:SS.mmm') or ISO-8601 into UTC datetime."""
    cleaned = raw.strip()
    if "T" not in cleaned and " " in cleaned:
        cleaned = cleaned.replace(" ", "T", 1)
    if cleaned.endswith("Z"):
        cleaned = cleaned[:-1] + "+00:00"
    dt = datetime.fromisoformat(cleaned)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


class AtifLedgerReader(Protocol):
    def read_trajectories(self, *, domain_id: str, since: datetime) -> list[dict[str, Any]]: ...
    def read_decision_gates(self, *, domain_id: str, since: datetime) -> list[dict[str, Any]]: ...
    def read_external_rewards(self, *, domain_id: str, since: datetime) -> list[dict[str, Any]]: ...


class JsonlAtifLedgerReader:
    """Reads rows written by `@memforge/ledger`'s `JsonlAtifSink` (`<dir>/<table>.jsonl`)."""

    def __init__(self, ledger_dir: Path) -> None:
        self._dir = ledger_dir.resolve()

    def _read_table(self, table: str, *, domain_id: str, ts_field: str, since: datetime) -> list[dict[str, Any]]:
        path = self._dir / f"{table}.jsonl"
        if not path.is_file():
            return []
        rows: list[dict[str, Any]] = []
        for line in path.read_text(encoding="utf-8").splitlines():
            stripped = line.strip()
            if not stripped:
                continue
            row = json.loads(stripped)
            if row.get("domain_id") != domain_id:
                continue
            ts_raw = row.get(ts_field)
            if isinstance(ts_raw, str) and parse_ledger_ts(ts_raw) < since:
                continue
            rows.append(row)
        return rows

    def read_trajectories(self, *, domain_id: str, since: datetime) -> list[dict[str, Any]]:
        return self._read_table("atif_trajectories", domain_id=domain_id, ts_field="as_of_ts", since=since)

    def read_decision_gates(self, *, domain_id: str, since: datetime) -> list[dict[str, Any]]:
        return self._read_table("decision_gate_logs", domain_id=domain_id, ts_field="created_at", since=since)

    def read_external_rewards(self, *, domain_id: str, since: datetime) -> list[dict[str, Any]]:
        return self._read_table("external_reward_events", domain_id=domain_id, ts_field="event_ts", since=since)


class ClickHouseHttpLedgerReader:
    """Reads ATIF Ledger tables directly from ClickHouse HTTP interface via JSONEachRow.

    Pushes `(domain_id, as_of_ts)` partition filters and trajectory-reward JOINs directly
    into ClickHouse SQL while respecting `X-ClickHouse-User` / `X-ClickHouse-Key` auth.
    """

    def __init__(
        self,
        *,
        url: str,
        database: str = "memforge",
        username: str = "default",
        password: str = "",
        timeout_sec: float = 20.0,
        client: httpx.Client | None = None,
    ) -> None:
        self._url = url.rstrip("/")
        self._database = database
        self._username = username
        self._password = password
        self._timeout = timeout_sec
        self._client = client

    @classmethod
    def from_env(cls, *, url: str | None = None) -> ClickHouseHttpLedgerReader:
        import os

        resolved_url = (url or os.environ.get("MEMFORGE_CLICKHOUSE_URL", "")).strip()
        if not resolved_url:
            raise ValueError("ClickHouse URL is required (pass --clickhouse-url or set MEMFORGE_CLICKHOUSE_URL)")
        return cls(
            url=resolved_url,
            database=os.environ.get("MEMFORGE_CLICKHOUSE_DATABASE", "memforge").strip() or "memforge",
            username=os.environ.get("MEMFORGE_CLICKHOUSE_USER", "default").strip() or "default",
            password=os.environ.get("MEMFORGE_CLICKHOUSE_PASSWORD", ""),
        )

    def _headers(self) -> dict[str, str]:
        headers = {"Content-Type": "text/plain; charset=utf-8"}
        if self._username:
            headers["X-ClickHouse-User"] = self._username
        if self._password:
            headers["X-ClickHouse-Key"] = self._password
        return headers

    def _make_client(self) -> tuple[httpx.Client, bool]:
        if self._client is not None:
            return self._client, False
        is_local = "127.0.0.1" in self._url or "localhost" in self._url
        return httpx.Client(timeout=self._timeout, trust_env=not is_local), True

    def ping(self) -> bool:
        client, close_after = self._make_client()
        try:
            resp = client.get(f"{self._url}/ping")
            return resp.status_code == 200
        except Exception:
            return False
        finally:
            if close_after:
                client.close()

    def _query_json_rows(self, sql: str, params: dict[str, str]) -> list[dict[str, Any]]:
        query_params = {
            "database": self._database,
            **{f"param_{k}": v for k, v in params.items()},
        }
        client, close_after = self._make_client()
        try:
            resp = client.post(
                self._url,
                params=query_params,
                headers=self._headers(),
                content=f"{sql} FORMAT JSONEachRow".encode("utf-8"),
            )
            resp.raise_for_status()
            rows: list[dict[str, Any]] = []
            for line in resp.text.splitlines():
                stripped = line.strip()
                if stripped:
                    rows.append(json.loads(stripped))
            return rows
        finally:
            if close_after:
                client.close()

    @staticmethod
    def _fmt_ch_utc(dt: datetime) -> str:
        u = dt.astimezone(timezone.utc)
        return u.strftime("%Y-%m-%d %H:%M:%S.") + f"{u.microsecond // 1000:03d}"

    def read_trajectories(self, *, domain_id: str, since: datetime) -> list[dict[str, Any]]:
        sql = (
            "SELECT * FROM atif_trajectories "
            "WHERE domain_id = {domain_id:String} "
            "AND as_of_ts >= parseDateTime64BestEffort({since:String}, 3, 'UTC') "
            "ORDER BY as_of_ts ASC"
        )
        return self._query_json_rows(sql, {"domain_id": domain_id, "since": self._fmt_ch_utc(since)})

    def read_decision_gates(self, *, domain_id: str, since: datetime) -> list[dict[str, Any]]:
        sql = (
            "SELECT * FROM decision_gate_logs "
            "WHERE domain_id = {domain_id:String} "
            "AND created_at >= parseDateTime64BestEffort({since:String}, 3, 'UTC') "
            "ORDER BY created_at ASC"
        )
        return self._query_json_rows(sql, {"domain_id": domain_id, "since": self._fmt_ch_utc(since)})

    def read_external_rewards(self, *, domain_id: str, since: datetime) -> list[dict[str, Any]]:
        sql = (
            "SELECT * FROM external_reward_events "
            "WHERE domain_id = {domain_id:String} "
            "AND event_ts >= parseDateTime64BestEffort({since:String}, 3, 'UTC') "
            "ORDER BY event_ts ASC"
        )
        return self._query_json_rows(sql, {"domain_id": domain_id, "since": self._fmt_ch_utc(since)})

    def read_joined_training_rows(self, *, domain_id: str, since: datetime) -> list[dict[str, Any]]:
        """Pushes domain/time-partitioned trajectory JOIN hard-verified rewards into ClickHouse SQL."""
        sql = (
            "SELECT "
            "t.trace_id, t.turn_id, t.turn_seq, t.domain_id, t.scenario_id, t.session_id, "
            "t.as_of_ts, t.model_id, t.user_input_redacted, t.assistant_output, "
            "t.retrieved_refs_json, t.is_rewound, "
            "r.signal_id, r.source AS reward_source, r.hard_verified, r.reward_score, "
            "r.correction_text, r.event_ts "
            "FROM atif_trajectories AS t "
            "INNER JOIN external_reward_events AS r "
            "ON t.domain_id = r.domain_id AND t.trace_id = r.trace_id AND t.turn_id = r.turn_id "
            "WHERE t.domain_id = {domain_id:String} "
            "AND t.as_of_ts >= parseDateTime64BestEffort({since:String}, 3, 'UTC') "
            "AND r.hard_verified = 1 "
            "ORDER BY t.as_of_ts ASC"
        )
        return self._query_json_rows(sql, {"domain_id": domain_id, "since": self._fmt_ch_utc(since)})

    def read_hard_negative_corrections(
        self,
        *,
        domain_id: str,
        since: datetime,
        max_score: float = -0.1,
    ) -> list[dict[str, Any]]:
        """Direct ClickHouse SQL query for high-value human-corrected failures for Golden Eval harvest."""
        sql = (
            "SELECT "
            "t.trace_id, t.turn_id, t.domain_id, t.scenario_id, t.as_of_ts, "
            "t.user_input_redacted, t.assistant_output, "
            "r.signal_id, r.reward_score, r.correction_text, r.event_ts "
            "FROM atif_trajectories AS t "
            "INNER JOIN external_reward_events AS r "
            "ON t.domain_id = r.domain_id AND t.trace_id = r.trace_id AND t.turn_id = r.turn_id "
            "WHERE t.domain_id = {domain_id:String} "
            "AND t.is_rewound = 0 "
            "AND t.as_of_ts >= parseDateTime64BestEffort({since:String}, 3, 'UTC') "
            "AND r.hard_verified = 1 "
            "AND r.reward_score <= {max_score:Float32} "
            "AND length(trim(BOTH ' ' FROM r.correction_text)) > 0 "
            "ORDER BY t.as_of_ts DESC"
        )
        return self._query_json_rows(
            sql,
            {
                "domain_id": domain_id,
                "since": self._fmt_ch_utc(since),
                "max_score": str(max_score),
            },
        )
