-- c2pa-verify-api — soft-binding manifest registry (Phase 6).
--
-- The registry backs the spec-conformant Soft Binding Resolution API
-- (C2PA 2.5, Decoupled.html): watermark/fingerprint lookup keys resolve to
-- stored manifest stores so a stripped asset's provenance can be recovered.
--
-- sb_manifests: one row per distinct manifest store byte blob. manifest_id is
-- the sha256 of the store bytes — deterministic, so re-indexing the same
-- store is a no-op and independently signed copies of the same manifest
-- coalesce. Trust metadata is grading information captured at index time:
-- resolution consumers validate everything themselves regardless.
CREATE TABLE IF NOT EXISTS sb_manifests (
    manifest_id     TEXT PRIMARY KEY,
    object_key      TEXT NOT NULL,
    store_bytes     INTEGER NOT NULL,
    active_label    TEXT,
    instance_id     TEXT,
    claim_generator TEXT,
    signer_cn       TEXT,
    signed_at       TEXT,
    validation_state TEXT,
    trust_basis     TEXT,
    first_seen_at   TEXT NOT NULL,
    last_seen_at    TEXT NOT NULL
);

-- sb_bindings: (alg, value) lookup keys pointing at manifest stores. Values
-- are the declared c2pa.soft-binding block values verbatim — signed evidence
-- copied, never recomputed — base64-encoded for text storage. The primary
-- key allows several manifests per binding (binding collisions and registry
-- poisoning are noise, not forgery: consumers validate every candidate) and
-- several bindings per manifest (multi-block, multi-algorithm declarations).
CREATE TABLE IF NOT EXISTS sb_bindings (
    alg         TEXT NOT NULL,
    value_b64   TEXT NOT NULL,
    manifest_id TEXT NOT NULL REFERENCES sb_manifests(manifest_id),
    created_at  TEXT NOT NULL,
    PRIMARY KEY (alg, value_b64, manifest_id)
);

CREATE INDEX IF NOT EXISTS sb_bindings_lookup ON sb_bindings (alg, value_b64);
CREATE INDEX IF NOT EXISTS sb_bindings_manifest_idx ON sb_bindings (manifest_id);
