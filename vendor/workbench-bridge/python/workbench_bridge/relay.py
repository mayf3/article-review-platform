"""Declarative Workflow-to-Workflow Relay Engine (Theorem 2: Storm-Free & Bounded)."""
from __future__ import annotations

import sqlite3
import time
from collections import defaultdict, deque
from pathlib import Path
from typing import Any, Callable

from .envelope import canonical_digest, validate_envelope


class RelayValidationError(ValueError):
    """Raised when relay-rules.json violates Theorem 2 invariants."""


def validate_relay_rules(rules_doc: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(rules_doc, dict) or not isinstance(rules_doc.get("rules"), list):
        raise RelayValidationError("relay rules document must contain a 'rules' list")
    max_allowed_depth = int(rules_doc.get("max_forward_depth", 3))
    if max_allowed_depth > 3:
        raise RelayValidationError(f"max_forward_depth={max_allowed_depth} exceeds Theorem 2 ceiling 3")

    fwd_adj: dict[str, list[str]] = defaultdict(list)
    indeg: dict[str, int] = defaultdict(int)
    nodes: set[str] = set()
    seen_ids: set[str] = set()
    fb_count = 0

    for r in rules_doc["rules"]:
        rid = r.get("id")
        if not rid or rid in seen_ids:
            raise RelayValidationError(f"missing or duplicate rule id: {rid}")
        seen_ids.add(rid)
        edge_type = r.get("edge_type")
        src = r.get("source_workflow")
        dst = r.get("target_workflow")
        if not src or not dst:
            raise RelayValidationError(f"rule {rid} missing source_workflow or target_workflow")
        if edge_type == "forward":
            if src == dst:
                raise RelayValidationError(f"self-loop forbidden in forward rule {rid}")
            nodes.add(src)
            nodes.add(dst)
            fwd_adj[src].append(dst)
            indeg[dst] += 1
            indeg.setdefault(src, 0)
        elif edge_type == "feedback":
            fb_count += 1
            delay = int(r.get("min_delay_sec", 0))
            budget = int(r.get("budget_per_epoch", 0))
            if delay < 3600:
                raise RelayValidationError(f"feedback rule {rid} min_delay_sec={delay} < 3600s")
            if budget <= 0 or budget > 2:
                raise RelayValidationError(f"feedback rule {rid} budget_per_epoch={budget} must be in [1, 2]")
        else:
            raise RelayValidationError(f"rule {rid} invalid edge_type: {edge_type}")

    q = deque([n for n in nodes if indeg[n] == 0])
    dist: dict[str, int] = {n: 0 for n in nodes}
    visited = 0
    while q:
        u = q.popleft()
        visited += 1
        for v in fwd_adj[u]:
            if dist[u] + 1 > dist[v]:
                dist[v] = dist[u] + 1
            indeg[v] -= 1
            if indeg[v] == 0:
                q.append(v)

    if visited != len(nodes):
        raise RelayValidationError("forward relay graph G_fwd contains a cycle (violates Theorem 2)")

    actual_depth = max(dist.values(), default=0)
    if actual_depth > max_allowed_depth:
        raise RelayValidationError(
            f"forward DAG depth {actual_depth} exceeds max_forward_depth={max_allowed_depth}"
        )

    max_out = max((len(vs) for vs in fwd_adj.values()), default=0)
    cascade_bound = sum(max_out ** d for d in range(actual_depth + 1)) if max_out > 0 else 1
    return {
        "valid": True,
        "forward_nodes": len(nodes),
        "forward_edges": sum(len(vs) for vs in fwd_adj.values()),
        "feedback_edges": fb_count,
        "max_depth": actual_depth,
        "max_out_degree": max_out,
        "cascade_upper_bound": cascade_bound,
    }


class WorkflowRelay:
    """Executes declarative relay rules with persistent idempotency set I & shadow mode."""

    def __init__(
        self,
        rules_doc: dict[str, Any],
        db_path: str | Path,
        *,
        trigger_fn: Callable[[str, dict[str, Any], str], Any] | None = None,
        shadow_mode: bool = True,
    ) -> None:
        self.bounds = validate_relay_rules(rules_doc)
        self.rules = rules_doc["rules"]
        self.shadow_mode = shadow_mode
        self.trigger_fn = trigger_fn
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(str(self.db_path))
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS relay_firings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                idempotency_key TEXT NOT NULL UNIQUE,
                rule_id TEXT NOT NULL,
                source_instance_id TEXT NOT NULL,
                target_workflow TEXT NOT NULL,
                artifact_sha256 TEXT NOT NULL,
                mode TEXT NOT NULL,
                epoch_bucket INTEGER NOT NULL,
                fired_at REAL NOT NULL
            )
            """
        )
        self._conn.commit()

    def close(self) -> None:
        self._conn.close()

    def on_terminal(
        self,
        *,
        source_workflow: str,
        source_instance_id: str,
        envelope: dict[str, Any],
        now_ts: float | None = None,
    ) -> list[dict[str, Any]]:
        validate_envelope(envelope)
        ts = time.time() if now_ts is None else now_ts
        results: list[dict[str, Any]] = []

        for rule in self.rules:
            if not rule.get("enabled", True):
                continue
            if rule["source_workflow"] != source_workflow:
                continue
            allowed_kinds = rule.get("artifact_kinds")
            if allowed_kinds and envelope["kind"] not in allowed_kinds:
                continue

            idem_key = canonical_digest({
                "source_instance_id": source_instance_id,
                "rule_id": rule["id"],
                "sha256": envelope["sha256"],
            })

            delay = int(rule.get("min_delay_sec", 0))
            epoch_bucket = int(ts // max(delay, 1)) if rule["edge_type"] == "feedback" else 0
            if rule["edge_type"] == "feedback":
                budget = int(rule.get("budget_per_epoch", 1))
                cnt = self._conn.execute(
                    "SELECT COUNT(*) AS c FROM relay_firings WHERE rule_id = ? AND epoch_bucket = ?",
                    (rule["id"], epoch_bucket),
                ).fetchone()["c"]
                if cnt >= budget:
                    results.append({"rule_id": rule["id"], "action": "BUDGET_EXCEEDED", "idempotency_key": idem_key})
                    continue

            mode = "SHADOW" if self.shadow_mode else "LIVE"
            cur = self._conn.execute(
                """
                INSERT OR IGNORE INTO relay_firings
                    (idempotency_key, rule_id, source_instance_id, target_workflow,
                     artifact_sha256, mode, epoch_bucket, fired_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    idem_key,
                    rule["id"],
                    source_instance_id,
                    rule["target_workflow"],
                    envelope["sha256"],
                    mode,
                    epoch_bucket,
                    ts,
                ),
            )
            self._conn.commit()
            if cur.rowcount == 0:
                results.append({"rule_id": rule["id"], "action": "DUPLICATE_SKIPPED", "idempotency_key": idem_key})
                continue

            if not self.shadow_mode and self.trigger_fn is not None:
                self.trigger_fn(rule["target_workflow"], envelope, idem_key)

            results.append({
                "rule_id": rule["id"],
                "target_workflow": rule["target_workflow"],
                "action": "SHADOW_LOGGED" if self.shadow_mode else "TRIGGERED",
                "idempotency_key": idem_key,
            })
        return results
