ALTER TABLE keys ADD COLUMN creds_account_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS keys_one_active_site_key_per_account
ON keys(creds_account_id)
WHERE creds_account_id IS NOT NULL AND revoked_at IS NULL;
