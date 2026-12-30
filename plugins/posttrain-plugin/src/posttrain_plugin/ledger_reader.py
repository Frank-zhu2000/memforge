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
    """Reads ATIF Ledger tables directly from ClickHouse HTTP interface via JSONEachRow."""

    def __init__(
        self,
        *,
        url: str,
        database: str = "memforge",
        username: str = "default",
        password: str = "",
        timeout_sec: float = 15.0,
        client: httpx.Client | None = None,
    ) -> None:
        self._url = url.rstrip("/")
        self._database = database
        self._auth = (username, password) if username else None
        self._timeout = timeout_sec
        self._client = client

    def _query_json_rows(self, sql: str, params: dict[str, str]) -> list[dict[str, Any]]:
        query_params = {
            "database": self._database,
            **{f"param_{k}": v for k, v in params.items()},
        }
        client = self._client or httpx.Client(timeout=self._timeout)
        close_after = self._client is None
        try:
            resp = client.post(
                self._url,
                params=query_params,
                content=f"{sql} FORMAT JSONEachRow",
                auth=self._auth,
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
