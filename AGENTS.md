# Agent operating rules — c2pa-viewer

## Production database: migrations only, never console surgery

Production D1 schema changes flow **only** through migration files in
`api/migrations/`, applied by the deploy workflow. Do not rebuild, alter, or
repair a production table by hand — the `d1_migrations` ledger records what
*should* have run, so any out-of-band change makes the live schema drift
from what the ledger credits, invisibly (`SELECT *` reads mask it). See
TECH-SPEC.md → Build & Deploy → "Database schema changes" for the December
2026 incident that established this rule.

If a manual repair is ever genuinely unavoidable (e.g. reconciling past
drift, which requires explicit user confirmation):

1. Re-apply exactly the migration's statement — nothing more, nothing
   different — so the schema matches what the ledger credits.
2. Prove it immediately with `bun scripts/check-prod-schema.mjs` (read-only;
   diffs live schema vs the migration chain, order-insensitive on columns).

## Verification commands

- `bun run test` — full local chain (unit, contract, goldens, smoke)
- `bun scripts/contract-test.mjs` — API contract suite against wrangler dev
- `bun scripts/check-prod-schema.mjs` — production schema drift check
  (read-only; needs wrangler auth)
- `cargo test --manifest-path api/container-rs/Cargo.toml` — container suite
