"""Shared WorkbenchBridge base class inherited by local Python workbenches."""
from __future__ import annotations

import json
import os
import urllib.request
from pathlib import Path
from typing import Any

from .envelope import ArtifactEnvelope, canonical_digest, validate_envelope
from .outbox import OutboxReconciler, SqliteOutbox

DEFAULT_PUBLISH_URL = "http://127.0.0.1:18770"
DEFAULT_PUBLISH_TOKEN_PATH = Path("/Users/yanfenma/workspace/project/publish/var/api-token")
DEFAULT_WORKFLOW_URL = "http://127.0.0.1:8989"


class WorkbenchBridge:
    """Drop-in interconnection base class for any local workbench."""

    def __init__(
        self,
        *,
        workbench_id: str,
        workbench_base_url: str,
        outbox_db_path: str | Path,
        publish_url: str = DEFAULT_PUBLISH_URL,
        publish_token_path: str | Path = DEFAULT_PUBLISH_TOKEN_PATH,
        workflow_url: str = DEFAULT_WORKFLOW_URL,
        http_post_fn=None,
    ) -> None:
        self.workbench_id = workbench_id
        self.workbench_base_url = workbench_base_url.rstrip("/")
        self.publish_url = publish_url.rstrip("/")
        self.publish_token_path = Path(publish_token_path)
        self.workflow_url = workflow_url.rstrip("/")
        self._http_post = http_post_fn or self._default_http_post
        self.outbox = SqliteOutbox(outbox_db_path)
        self.reconciler = OutboxReconciler(self.outbox, self._dispatch)

    def close(self) -> None:
        self.outbox.close()

    def _load_publish_token(self) -> str:
        env_tok = os.environ.get("PUBLISH_API_TOKEN", "").strip()
        if env_tok:
            return env_tok
        if self.publish_token_path.is_file():
            return self.publish_token_path.read_text(encoding="utf-8").strip()
        return ""

    def _default_http_post(self, url: str, body: dict[str, Any], headers: dict[str, str]) -> dict[str, Any]:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(url, data=data, method="POST")
        req.add_header("Content-Type", "application/json")
        for k, v in headers.items():
            req.add_header(k, v)
        with urllib.request.urlopen(req, timeout=20) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def emit_envelope(
        self,
        *,
        kind: str,
        payload: Any,
        deep_link_path: str,
        root_source_id: str,
        parent_artifact_id: str | None = None,
        workflow_instance_id: str = "",
        node_visit_id: str = "",
    ) -> ArtifactEnvelope:
        path = deep_link_path if deep_link_path.startswith("/") else "/" + deep_link_path
        return ArtifactEnvelope.create(
            kind=kind,
            payload=payload,
            source_workbench=self.workbench_id,
            workbench_url=f"{self.workbench_base_url}{path}",
            root_source_id=root_source_id,
            parent_artifact_id=parent_artifact_id,
            workflow_instance_id=workflow_instance_id,
            node_visit_id=node_visit_id,
        )

    def enqueue_publish(
        self,
        *,
        envelope: ArtifactEnvelope | dict[str, Any],
        endpoint: str,
        request_body: dict[str, Any],
    ) -> tuple[dict[str, Any], bool]:
        env_dict = envelope.to_dict() if isinstance(envelope, ArtifactEnvelope) else validate_envelope(envelope)
        body = dict(request_body)
        body["envelope"] = env_dict
        idem_key = canonical_digest({"endpoint": endpoint, "sha256": env_dict["sha256"]})
        return self.outbox.enqueue(
            target=f"publish:{endpoint}",
            payload={"endpoint": endpoint, "body": body},
            idempotency_key=idem_key,
        )

    def enqueue_workflow_ack(
        self,
        *,
        workflow_instance_id: str,
        node_visit_id: str,
        envelope: ArtifactEnvelope | dict[str, Any],
        outcome: str = "ADVANCE",
    ) -> tuple[dict[str, Any], bool]:
        env_dict = envelope.to_dict() if isinstance(envelope, ArtifactEnvelope) else validate_envelope(envelope)
        idem_key = canonical_digest({
            "workflow_instance_id": workflow_instance_id,
            "node_visit_id": node_visit_id,
            "sha256": env_dict["sha256"],
        })
        return self.outbox.enqueue(
            target="svc-workflow:ack",
            payload={
                "workflow_instance_id": workflow_instance_id,
                "node_visit_id": node_visit_id,
                "outcome": outcome,
                "evidence": {
                    "artifact_id": env_dict["artifact_id"],
                    "sha256": env_dict["sha256"],
                    "workbench_url": env_dict["workbench_url"],
                },
            },
            idempotency_key=idem_key,
        )

    def _dispatch(self, target: str, payload: dict[str, Any], idempotency_key: str) -> Any:
        if target.startswith("publish:"):
            endpoint = payload["endpoint"]
            headers = {"X-Idempotency-Key": idempotency_key}
            tok = self._load_publish_token()
            if tok:
                headers["Authorization"] = f"Bearer {tok}"
            return self._http_post(f"{self.publish_url}{endpoint}", payload["body"], headers)
        if target == "svc-workflow:ack":
            headers = {"X-Idempotency-Key": idempotency_key}
            return self._http_post(f"{self.workflow_url}/api/v1/workbench-ack", payload, headers)
        raise ValueError(f"unknown bridge target: {target}")

    def reconcile_once(self) -> dict[str, int]:
        return self.reconciler.reconcile_once()

    def health_projection(self) -> dict[str, Any]:
        return {
            "workbench_id": self.workbench_id,
            "phi_pending": self.outbox.potential_phi(),
            "dead_letter_count": self.outbox.dead_letter_count(),
            "publish_token_present": bool(self._load_publish_token()),
            "contract": "uae.v1",
        }
