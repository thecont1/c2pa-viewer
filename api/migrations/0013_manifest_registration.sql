-- 0013: manifest-only registration and withdrawal (docs/REGISTRATION-PLAN.md).
--
-- Until now a manifest store entered the registry one way: as a side effect
-- of verifying an asset that carried it. This migration adds the second way —
-- a generator registers the bare store, with no photograph, through
-- POST /v1/manifests — and the bookkeeping that keeps the two apart.

-- origin: how the store got here.
--   'verification'  found embedded in an asset someone verified
--   'registration'  presented by (or on behalf of) its maker through the
--                   store route, signed by an enrolled certificate
-- A store first seen by verification and later registered becomes
-- 'registration'; the reverse never happens.
ALTER TABLE sb_manifests ADD COLUMN origin TEXT NOT NULL DEFAULT 'verification';
ALTER TABLE sb_manifests ADD COLUMN registrar_id TEXT;
ALTER TABLE sb_manifests ADD COLUMN profile TEXT;
-- withdraw_hash: SHA-256 (lowercase hex) commitment to the maker's
-- withdrawal secret, copied from the signed im.creds.withdrawal assertion.
-- NULL means the store carries no commitment and cannot be withdrawn
-- through the API.
ALTER TABLE sb_manifests ADD COLUMN withdraw_hash TEXT;
ALTER TABLE sb_manifests ADD COLUMN registered_at TEXT;

-- sb_registrars: the signing certificates whose stores are accepted.
--   scope 'issuer'  cert_pem is an issuing CA; any leaf it issued is enrolled
--   scope 'leaf'    cert_pem is one end-entity certificate; only it is enrolled
-- cert_sha256 is the hex SHA-256 of the certificate DER — the stable handle
-- operators compare against what a generator publishes.
CREATE TABLE IF NOT EXISTS sb_registrars (
    id              TEXT PRIMARY KEY,
    name            TEXT NOT NULL,
    scope           TEXT NOT NULL CHECK (scope IN ('issuer', 'leaf')),
    cert_pem        TEXT NOT NULL,
    cert_sha256     TEXT NOT NULL UNIQUE,
    profile         TEXT NOT NULL DEFAULT 'share-minimal-v1',
    max_store_bytes INTEGER NOT NULL DEFAULT 32768,
    daily_cap       INTEGER NOT NULL DEFAULT 5000,
    status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
    created_at      TEXT NOT NULL,
    notes           TEXT
);

-- sb_withdrawals: permanent tombstones. manifest_id is content-addressed, so
-- a tombstone means "these exact bytes never re-enter" — by registration or
-- by anyone verifying a surviving copy of the photograph. It records that a
-- withdrawal happened and when; nothing about the store survives.
CREATE TABLE IF NOT EXISTS sb_withdrawals (
    manifest_id  TEXT PRIMARY KEY,
    withdrawn_at TEXT NOT NULL
);

-- registration_counters: per-UTC-day budgets, the shape of
-- free_recovery_counters (0012). Keys: 'global', 'ip:<sha256 hex>' (raw
-- addresses are never stored), 'registrar:<id>'.
CREATE TABLE IF NOT EXISTS registration_counters (
    day     TEXT NOT NULL,
    key     TEXT NOT NULL,
    count   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, key)
);
