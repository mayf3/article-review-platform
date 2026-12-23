"""Universal Artifact Envelope (UAE) & lineage forest verification (Theorem 4)."""
from __future__ import annotations

import hashlib
import json
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urlparse

ALLOWED_KINDS = frozenset({"thought", "article", "podcast", "video", "release", "metrics"})
LOCAL_HOSTS = frozenset({"127.0.0.1", "localhost"})


class EnvelopeValidationError(ValueError):
    """Raised when an Artifact Envelope violates UAE schema or digest (HTTP 422)."""
    http_status = 422


def canonical_json(obj: Any) -> str:
    """Deterministic UTF-8 JSON serialization matching JS canonicalJson() bit-for-bit."""
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def canonical_digest(obj: Any) -> str:
    """SHA-256 hex digest of canonical JSON payload."""
    return hashlib.sha256(canonical_json(obj).encode("utf-8")).hexdigest()


def _is_local_url(url: str) -> bool:
    if not isinstance(url, str) or not url.strip():
        return False
    parsed = urlparse(url)
    return parsed.scheme in ("http", "https") and (parsed.hostname in LOCAL_HOSTS)


@dataclass(frozen=True)
class ArtifactEnvelope:
    artifact_id: str
    kind: str
    lineage: dict[str, Any]
    workbench_url: str
    sha256: str
    created_at: str
    source_workbench: str

    @classmethod
    def create(
        cls,
        *,
        kind: str,
        payload: Any,
        source_workbench: str,
        workbench_url: str,
        root_source_id: str,
        parent_artifact_id: str | None = None,
        workflow_instance_id: str = "",
        node_visit_id: str = "",
        artifact_id: str | None = None,
        created_at: str | None = None,
    ) -> "ArtifactEnvelope":
        aid = artifact_id or f"art_{kind}_{uuid.uuid4().hex[:12]}"
        ts = created_at or datetime.now(timezone.utc).isoformat()
        env = cls(
            artifact_id=aid,
            kind=kind,
            lineage={
                "root_source_id": root_source_id,
                "parent_artifact_id": parent_artifact_id,
                "workflow_instance_id": workflow_instance_id,
                "node_visit_id": node_visit_id,
            },
            workbench_url=workbench_url,
            sha256=canonical_digest(payload),
            created_at=ts,
            source_workbench=source_workbench,
        )
        validate_envelope(env.to_dict(), payload=payload)
        return env

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema_version": "uae.v1",
            "artifact_id": self.artifact_id,
            "kind": self.kind,
            "lineage": dict(self.lineage),
            "workbench_url": self.workbench_url,
            "sha256": self.sha256,
            "created_at": self.created_at,
            "source_workbench": self.source_workbench,
        }


def validate_envelope(data: dict[str, Any], *, payload: Any = None) -> dict[str, Any]:
    """Strictly validate UAE contract; raises EnvelopeValidationError (HTTP 422)."""
    if not isinstance(data, dict):
        raise EnvelopeValidationError("envelope must be a JSON object")
    for req in ("artifact_id", "kind", "lineage", "workbench_url", "sha256", "source_workbench"):
        if not data.get(req):
            raise EnvelopeValidationError(f"missing required envelope field: {req}")
    if data["kind"] not in ALLOWED_KINDS:
        raise EnvelopeValidationError(f"invalid artifact kind: {data['kind']}")
    sha = str(data["sha256"])
    if len(sha) != 64 or any(c not in "0123456789abcdef" for c in sha.lower()):
        raise EnvelopeValidationError("sha256 must be a 64-char lowercase hex string")
    if not _is_local_url(data["workbench_url"]):
        raise EnvelopeValidationError(f"workbench_url must be localhost/127.0.0.1: {data['workbench_url']}")
    lin = data["lineage"]
    if not isinstance(lin, dict) or not str(lin.get("root_source_id") or "").strip():
        raise EnvelopeValidationError("lineage.root_source_id is required")
    if payload is not None:
        actual = canonical_digest(payload)
        if actual != sha.lower():
            raise EnvelopeValidationError(f"sha256 mismatch: expected {sha}, actual {actual}")
    return data


def verify_lineage_forest(envelopes: list[dict[str, Any]]) -> list[str]:
    """Theorem 4 check: verify lineage graph is a rooted forest (acyclic, zero dangling parents)."""
    errors: list[str] = []
    by_id: dict[str, dict[str, Any]] = {}
    for env in envelopes:
        try:
            validate_envelope(env)
        except EnvelopeValidationError as exc:
            errors.append(str(exc))
            continue
        aid = env["artifact_id"]
        if aid in by_id:
            errors.append(f"duplicate artifact_id: {aid}")
        by_id[aid] = env

    for aid, env in by_id.items():
        parent = (env.get("lineage") or {}).get("parent_artifact_id")
        if parent is not None and parent != "" and parent not in by_id:
            errors.append(f"dangling parent_artifact_id {parent} referenced by {aid}")

    color: dict[str, int] = {}
    for aid in by_id:
        cur = aid
        path: set[str] = set()
        while cur and cur in by_id:
            if cur in path:
                errors.append(f"lineage cycle detected at {cur}")
                break
            if color.get(cur) == 2:
                break
            path.add(cur)
            cur = (by_id[cur].get("lineage") or {}).get("parent_artifact_id")
        for node in path:
            color[node] = 2
    return errors
