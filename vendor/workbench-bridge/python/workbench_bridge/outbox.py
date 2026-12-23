"""Transactional SQLite Outbox & Idempotent Reconciler (Theorem 3: Phi(t) -> 0)."""
from __future__ import annotations

import json
import sqlite3
import time
from pathlib import Path
from typing import Any, Callable

from .envelope import canonical_digest


class SqliteOutbox:
    """Durable local outbox with UNIQUE idempotency_key enforcing exact-once enqueue."""

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(str(self.db_path))
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS outbox_entries (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                idempotency_key TEXT NOT NULL UNIQUE,
                target TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'PENDING',
                attempts INTEGER NOT NULL DEFAULT 0,
                last_error TEXT NOT NULL DEFAULT '',
                response_json TEXT NOT NULL DEFAULT '',
                created_at REAL NOT NULL,
                acked_at REAL
            )
            """
        )
        self._conn.commit()

    def close(self) -> None:
        self._conn.close()

    def enqueue(self, *, target: str, payload: dict[str, Any], idempotency_key: str | None = None) -> tuple[dict[str, Any], bool]:
        key = idempotency_key or canonical_digest({"target": target, "payload": payload})
        now = time.time()
        cur = self._conn.execute(
            """
            INSERT OR IGNORE INTO outbox_entries
                (idempotency_key, target, payload_json, status, attempts, created_at)
            VALUES (?, ?, ?, 'PENDING', 0, ?)
            """,
            (key, target, json.dumps(payload, sort_keys=True, ensure_ascii=False), now),
        )
        self._conn.commit()
        was_created = cur.rowcount == 1
        row = self._conn.execute(
            "SELECT * FROM outbox_entries WHERE idempotency_key = ?", (key,)
        ).fetchone()
        return dict(row), was_created

    def pending(self, limit: int = 50) -> list[dict[str, Any]]:
        rows = self._conn.execute(
            "SELECT * FROM outbox_entries WHERE status = 'PENDING' ORDER BY id ASC LIMIT ?",
            (limit,),
        ).fetchall()
        return [dict(r) for r in rows]

    def mark_acked(self, idempotency_key: str, response: Any = None) -> None:
        self._conn.execute(
            """
            UPDATE outbox_entries
               SET status = 'ACKED',
                   attempts = attempts + 1,
                   response_json = ?,
                   acked_at = ?
             WHERE idempotency_key = ?
            """,
            (json.dumps(response or {}, ensure_ascii=False), time.time(), idempotency_key),
        )
        self._conn.commit()

    def mark_failure(self, idempotency_key: str, error: str, *, max_attempts: int = 3) -> str:
        row = self._conn.execute(
            "SELECT attempts FROM outbox_entries WHERE idempotency_key = ?", (idempotency_key,)
        ).fetchone()
        next_attempts = (row["attempts"] if row else 0) + 1
        next_status = "DEAD_LETTER" if next_attempts >= max_attempts else "PENDING"
        self._conn.execute(
            """
            UPDATE outbox_entries
               SET attempts = ?, status = ?, last_error = ?
             WHERE idempotency_key = ?
            """,
            (next_attempts, next_status, error[:500], idempotency_key),
        )
        self._conn.commit()
        return next_status

    def potential_phi(self) -> int:
        row = self._conn.execute(
            "SELECT COUNT(*) AS c FROM outbox_entries WHERE status = 'PENDING'"
        ).fetchone()
        return int(row["c"])

    def dead_letter_count(self) -> int:
        row = self._conn.execute(
            "SELECT COUNT(*) AS c FROM outbox_entries WHERE status = 'DEAD_LETTER'"
        ).fetchone()
        return int(row["c"])


class OutboxReconciler:
    """Replays PENDING outbox entries using deterministic idempotency keys until Phi(t) -> 0."""

    def __init__(
        self,
        outbox: SqliteOutbox,
        dispatch_fn: Callable[[str, dict[str, Any], str], Any],
        *,
        max_attempts: int = 3,
    ) -> None:
        self.outbox = outbox
        self.dispatch_fn = dispatch_fn
        self.max_attempts = max_attempts

    def reconcile_once(self, limit: int = 50) -> dict[str, int]:
        phi_before = self.outbox.potential_phi()
        acked = 0
        failed = 0
        dead_lettered = 0
        for entry in self.outbox.pending(limit=limit):
            key = entry["idempotency_key"]
            payload = json.loads(entry["payload_json"])
            try:
                resp = self.dispatch_fn(entry["target"], payload, key)
                self.outbox.mark_acked(key, resp)
                acked += 1
            except Exception as exc:
                st = self.outbox.mark_failure(key, f"{type(exc).__name__}: {exc}", max_attempts=self.max_attempts)
                failed += 1
                if st == "DEAD_LETTER":
                    dead_lettered += 1
        return {
            "phi_before": phi_before,
            "phi_after": self.outbox.potential_phi(),
            "acked": acked,
            "failed": failed,
            "dead_lettered": dead_lettered,
        }
