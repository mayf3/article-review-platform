/**
 * Shared Workbench Interconnection Base SDK (Node ESM, zero external deps).
 * Bit-for-bit canonical JSON & SHA-256 parity with python/workbench_bridge.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const ALLOWED_KINDS = new Set(["thought", "article", "podcast", "video", "release", "metrics"]);
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value !== null && typeof value === "object") {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortKeysDeep(value[key]);
    }
    return sorted;
  }
  return value;
}

export function canonicalJson(obj) {
  return JSON.stringify(sortKeysDeep(obj));
}

export function canonicalDigest(obj) {
  return crypto.createHash("sha256").update(canonicalJson(obj), "utf8").digest("hex");
}

function isLocalUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    return (u.protocol === "http:" || u.protocol === "https:") && LOCAL_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

export function validateEnvelope(data, { payload } = {}) {
  if (!data || typeof data !== "object") throw new Error("envelope must be an object");
  for (const field of ["artifact_id", "kind", "lineage", "workbench_url", "sha256", "source_workbench"]) {
    if (!data[field]) throw new Error(`missing required envelope field: ${field}`);
  }
  if (!ALLOWED_KINDS.has(data.kind)) throw new Error(`invalid artifact kind: ${data.kind}`);
  if (!/^[0-9a-f]{64}$/i.test(String(data.sha256))) throw new Error("invalid sha256 digest");
  if (!isLocalUrl(data.workbench_url)) throw new Error(`workbench_url must be localhost: ${data.workbench_url}`);
  if (!data.lineage || !String(data.lineage.root_source_id || "").trim()) {
    throw new Error("lineage.root_source_id is required");
  }
  if (payload !== undefined) {
    const actual = canonicalDigest(payload);
    if (actual !== String(data.sha256).toLowerCase()) {
      throw new Error(`sha256 mismatch: expected ${data.sha256}, actual ${actual}`);
    }
  }
  return data;
}

export function createEnvelope({
  kind,
  payload,
  source_workbench,
  workbench_url,
  root_source_id,
  parent_artifact_id = null,
  workflow_instance_id = "",
  node_visit_id = "",
  artifact_id,
  created_at,
}) {
  const env = {
    schema_version: "uae.v1",
    artifact_id: artifact_id || `art_${kind}_${crypto.randomBytes(6).toString("hex")}`,
    kind,
    lineage: {
      root_source_id,
      parent_artifact_id,
      workflow_instance_id,
      node_visit_id,
    },
    workbench_url,
    sha256: canonicalDigest(payload),
    created_at: created_at || new Date().toISOString(),
    source_workbench,
  };
  return validateEnvelope(env, { payload });
}

export class JsonlOutbox {
  constructor(filePath) {
    this.filePath = filePath;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }

  _loadMap() {
    const map = new Map();
    if (!fs.existsSync(this.filePath)) return map;
    for (const line of fs.readFileSync(this.filePath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const rec = JSON.parse(line);
      map.set(rec.idempotency_key, rec);
    }
    return map;
  }

  enqueue({ target, payload, idempotency_key }) {
    const key = idempotency_key || canonicalDigest({ target, payload });
    const map = this._loadMap();
    if (map.has(key)) return { entry: map.get(key), created: false };
    const entry = {
      idempotency_key: key,
      target,
      payload,
      status: "PENDING",
      attempts: 0,
      created_at: Date.now(),
    };
    fs.appendFileSync(this.filePath, JSON.stringify(entry) + "\n", "utf8");
    return { entry, created: true };
  }

  ack(idempotency_key, response = {}) {
    const map = this._loadMap();
    const cur = map.get(idempotency_key);
    if (!cur) return;
    const updated = { ...cur, status: "ACKED", attempts: cur.attempts + 1, response, acked_at: Date.now() };
    fs.appendFileSync(this.filePath, JSON.stringify(updated) + "\n", "utf8");
  }

  pending() {
    return [...this._loadMap().values()].filter((e) => e.status === "PENDING");
  }

  potentialPhi() {
    return this.pending().length;
  }
}
