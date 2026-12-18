-- 0012: the free public recovery lane (Phase 7). Stripped-manifest recovery
-- is container compute — real money per invocation — so the social-service
-- surface is budgeted, not unlimited. Two counter families gate job creation
-- per UTC day: a per-IP allowance (keyed by SHA-256 of the client address —
-- raw IPs are never stored) and a global budget that hard-caps free container
-- time per day no matter how distributed an attack is.

CREATE TABLE IF NOT EXISTS free_recovery_counters (
    day     TEXT NOT NULL,      -- UTC YYYY-MM-DD
    key     TEXT NOT NULL,      -- 'global' or 'ip:<sha256 hex>'
    count   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, key)
);

-- Free-lane jobs are ordinary jobs rows owned by a synthetic internal key,
-- so the entire pipeline — verification, indexing, recovery, metering — is
-- inherited unchanged. The key_hash below is a random 256-bit value with NO
-- known preimage: it is not the hash of any string anyone possesses, so this
-- row can never authenticate through the keyed API surface. quota_monthly is
-- the monthly backstop behind the daily counters; max_job_bytes caps free
-- uploads structurally even if endpoint-level enforcement regresses.

INSERT OR IGNORE INTO keys (
    id, key_hash, display_prefix, name, type, tier, scopes,
    quota_monthly, max_job_bytes, created_at, billing_status, notes
) VALUES (
    'free_recovery_lane',
    '8b8f6881b71013583e4527ac2063dfe4db65b80cd1d0f28a98b2bed605b4c437',
    'c2pa_free_lane',
    'Free public recovery lane (internal — never authenticates)',
    'server',
    'sync_async',
    '["verify"]',
    6000,
    10485760,
    '2026-02-12T00:00:00Z',
    'none',
    'Synthetic key owning unauthenticated free recovery jobs. Daily counters in free_recovery_counters are the primary budget; this quota is the monthly backstop.'
);
