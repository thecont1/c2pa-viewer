# Technical Specification — c2pa-viewer

Engineer-facing detail for building, deploying, and understanding the system.
For the product overview, see [README.md](README.md).

## Deployment topology

Production runs as a static site on **Cloudflare Pages** — all metadata
extraction happens in the browser (`@contentauth/c2pa-web` WASM + `exifr`), with a
Pages Function image proxy at `/api/img` for cross-origin fetches. `server.py` remains
as a self-hostable FastAPI reference implementation producing the same JSON shapes.

## Technology Stack

- **Frontend compute**: `c2pa-compute.js` (bundled from `src/compute.js` via `bun build`)
  - [@contentauth/c2pa-web](https://github.com/contentauth/c2pa-web) — C2PA manifest parsing in a Web Worker (8.4 MB `vendor/c2pa_bg.wasm`)
  - [exifr](https://github.com/MattKetmo/exifr) — EXIF/GPS/IPTC extraction
- **Edge**: Cloudflare Pages static hosting + Pages Function (`functions/api/img.js`) image proxy
- **Verification API**: Cloudflare Worker (`api/`, Hono) — REST `/v1` + MCP `/mcp` + async jobs

## How to Run Locally

### Prerequisites
- [Bun](https://bun.sh) 1.4+

### Setup and serve

```bash
git clone https://github.com/thecont1/c2pa-viewer.git
cd c2pa-viewer
bun install
bun run build
```

The viewer is a fully static site — serve the repo root with any static file
server, e.g. `bunx serve .` or `python3 -m http.server`, then open
`http://localhost:3000/?uri=https://example.com/image.jpg` (port depends on
the server). The golden test harness (`bun scripts/golden.mjs`) also serves
the full app on port 8899 while capturing.

### Tests

```bash
bun run test        # golden + parity + openapi + contract + mcp chain
bun run test:api    # API smoke matrix
```

## Build & Deploy (Cloudflare Pages)

```bash
bun install
bun run deploy      # build + stage + wrangler pages deploy
```

Do **not** deploy the repository root: `wrangler pages deploy` ignores
`.gitignore`, so it would upload `node_modules/` and local files like
`.env` or `config.json`. `bun run stage` (or `scripts/stage-site.sh`)
copies only the required public assets — `index.html`, `script.js`,
`styles.css`, the logo, `c2pa-compute.js`, `_headers`,
`functions/api/img.js`, `vendor/c2pa_bg.wasm` — into `.deploy-stage/`,
which is what gets deployed. To deploy manually:

```bash
bun run build && bun run stage
bunx wrangler pages deploy .deploy-stage --project-name=c2pa-viewer
```

`c2pa-compute.js` and `vendor/` are committed build artifacts — rerun `bun run build`
after editing `src/compute.js`. Security headers live in `_headers`; the image proxy
lives in `functions/api/img.js` (GET `/api/img?url=<https-url>`, streams upstream bytes
with `Access-Control-Allow-Origin: *`, 80 MB cap, private-host SSRF guard).

The browser fetches the image directly first; when the origin lacks CORS headers it
falls back to `/api/img`, which re-fetches upstream with browser-like headers —
mirroring the old `ImagePathContext` behaviour.

### Database schema changes — migrations only, never console surgery

Production D1 schema changes flow **only** through migration files in
`api/migrations/`, applied by the deploy workflow. Never rebuild, alter, or
repair a production table by hand in the dashboard or console: the
`d1_migrations` ledger records what *should* have run, so an out-of-band
change is invisible to every future migration — the schema drifts from what
the ledger swears is true, and `SELECT *` reads mask the drift until a later
migration trips over it. (This happened in December 2026: a manual rebuild
of `keys` dropped `max_job_bytes` while the ledger credited migration 0007
as applied; it surfaced three weeks later when migration 0012 named the
column.)

If console repair is ever genuinely unavoidable, reconcile immediately:
re-apply exactly the migration's statement so the schema matches what the
ledger credits, then run `bun scripts/check-prod-schema.mjs` (read-only) to
prove the live schema matches the migration chain. The deploy workflow runs
the same check after every worker deploy — a drift alarm fails the run red.

## Main Entry Points

| File | Description |
|------|-------------|
| `index.html` | Main HTML file for the application |
| `src/compute.js` | Browser compute port of the API logic (source of truth for the static build) |
| `c2pa-compute.js` | Bundled compute (built artifact, committed) |
| `functions/api/img.js` | Pages Function image proxy |
| `styles.css` | CSS styling |
| `script.js` | Frontend JavaScript for rendering metadata |

## Architecture Notes

### API Design
The API separates EXIF extraction from C2PA verification for performance:
- **EXIF/IPTC extraction** is fast (simple binary parsing, ~10-50ms)
- **C2PA verification** is slower (cryptographic signature verification, ~100-500ms+)

This separation allows clients to request only the data they need.

### Output formats and the crJSON parity policy
`POST /v1/verify` and `POST /v1/jobs` accept `format`: `full` (default, the
interpreted `VerifyResult`), `mini` (the compact one-look verdict, same shape
as `GET /v1/verify/mini`), and `crjson` (the engine-native Content Credentials
JSON export of the whole manifest store).

crJSON is a **derived interoperability view**, never an independently
verifiable replacement for the signed manifest. It is produced by the
verification engine itself (`reader.crJson()` in c2pa-web, `crjson_checked()`
in c2pa-rs) — we deliberately do NOT normalize it across engines:

- The sync API runs c2pa-web (embedded crate 0.90.22); the async container
  runs c2pa-rs 0.92.2. Their crJSON exports differ in small spec-evolution
  details — thumbnail assertion field names, the
  `isUpdateManifest`/`isCompressedManifest` flags, informational validation
  counts, timestamp explanation text, and the `jsonGenerator` version string.
- `validationTime` is the wall-clock time of verification and is volatile by
  nature.
- Both outputs are spec-conformant crJSON. Normalizing them would mean
  re-serializing assertions the engine already serialized correctly, and any
  hand-rolled transform would drift from the spec as the crates evolve.

Unsigned assets have no store to export; both lanes return the same empty
document (`@context` + `manifests: []`). A signed asset whose export fails is
a server error, never a silently empty `manifests` array.

The opt-in is threaded per request: the sync lane captures the export during
analysis (`include.crjson`), the async lane passes `x-c2pa-include: crjson`
to the container, and the default response shapes carry no crJSON key at all
— so browser and container goldens never depend on it.

### Signed verification receipts
`POST /v1/verify` and `POST /v1/jobs` accept `receipt=true` (full format only):
the service attaches a compact JWS (ES256) to the result, attesting
`{verified_at, asset_sha256, verification_engine, trust_list_snapshot,
tsa_list_snapshot, validation_policy, result}` plus `iss`/`iat` and the
`verification_id`. Receipts exist so newsrooms and agents can verify
historical verdicts **independently** — the public half of the signing key is
published at `GET /v1/jwks.json` (unauthenticated), and `kid` is the RFC 7638
thumbprint of the public key, so rotation is self-describing.

- Key management: generate with `bun scripts/keygen-receipt.mjs`, set the
  private JWK as the `RECEIPT_SIGNING_KEY` secret (`wrangler secret put` for
  production; `api/.dev.vars` locally). `iss` defaults to
  `https://c2pa.creds.im`; any deployment on another origin must set
  `RECEIPT_ISSUER` to its absolute HTTPS origin (loopback HTTP is accepted
  only for local development). Deployments without the key answer
  `invalid_request` when a receipt is requested and 404 the JWKS route —
  silent omission is never acceptable for evidence-grade output.
- Configuration validation: Workers cannot see secrets in a deploy-time hook,
  so the first request each isolate serves validates the issuer and signing
  key before routing — including `/health`. A malformed key or issuer therefore
  makes the deployment unhealthy instead of degrading into per-request receipt
  failures.
- `result` inside the receipt is the verdict enum, not the full VerifyResult:
  a receipt is evidence of the verdict, and a 50 KB JWS payload would be
  useless. Correlation with the full result happens through
  `verification_id` + `asset_sha256`.
- Distinct from C2PA's `c2pa.repository-receipt` (which evidences manifest
  ingestion by a repository): here the verifier attests its own verdict.
- Jobs persist the receipt request (migration 0010) and sign at completion
  over exactly the result being stored; webhooks carry the same object.

### Soft-binding declarations and TrustMark detection

Phase 5 adds the durable-credentials layer in two distinct evidentiary
tiers that the output shape keeps separate:

**Declaration extraction (both lanes, parity-exact).** `soft_bindings` in
`c2pa_data` reads `c2pa.soft-binding` assertions and correlates the
watermarked-action trichotomy (`bound` / `unbound` / legacy). The vendored
C2PA soft binding algorithm list enriches each entry with `list_id` and
`type`; unlisted algorithms are reported with `listed: false` rather than
dropped. A watermarked action whose required assertion is missing surfaces
as an algorithm-less entry instead of being hidden — malformed or not, the
declaration is part of the signed record. Block values themselves are never
exposed (`block_count` only): they are watermark identifiers, noise for
verification consumers.

**Detection correlation (container lane only).** When the active manifest
declares a trustmark-family watermark algorithm, the container decodes the
pixels with the vendored TrustMark crate (`api/container-rs/vendor/trustmark`
— MIT, patched decode-only: the encoder session is half the resident model
memory and a verifier never encodes) and correlates the payload against the
declared block values. The verdict is the correlation, never the extraction:

- `matched` — decoded payload exactly equals a declared block: the durable
  layer is intact.
- `not_detected` — nothing decodes: stripped, damaged, or never embedded.
- `mismatch` — something decodes but matches no declared block (re-
  watermarked, damaged, or coincidental extraction — see below).
- `unsupported_variant` — `com.adobe.trustmark.F` is in the C2PA algorithm
  list but has no published models anywhere; honest coverage gap.
- `decoder_unavailable` / `undecodable_asset` — degraded, not fatal.
- `not_checked` — input decode safety limits deliberately prevented the
  check. Like every incomplete state, it is never evidence of absence.

This design is dictated by a measured fact (TM2 benchmark gate,
`spikes/trustmark`): TrustMark extraction is error-correction-tolerant and
false-positives on ~5% of arbitrary images, including crops of real
photographs. **A decoded bitstring is never standalone evidence of a
watermark.** Detection therefore only runs when the signed record declares
a binding, and undeclared extraction is never attempted — which also makes
detection zero-cost for ordinary assets. The browser/wasm lane does not
detect at all (165 MB of ONNX models and their memory footprint are not a
browser workload); this is a documented engine-capability divergence, like
crJSON.

Operational bounds (TM1/TM2 measured, M-series reference): decode-only
sessions lazy-load per variant behind a global lock. Input decode itself is
dimension- and allocation-bounded (4096px longest input side, 128 MiB
allocation ceiling); inputs outside those bounds report `not_checked`
rather than decoding at full resolution or masquerading as absent
watermarks. Accepted input is then downscaled when its longest side exceeds
2048px (the watermark survives aggressive resize by design — inference is a fixed
256×256 tensor either way), and pixel decode is serialized behind the same
lock as inference so concurrent jobs cannot multiply bounded decode buffers.
Intra-op threads are capped at 2. Steady-state container RSS with one variant
resident: ~310 MB; detection adds ~100 ms per declared asset. Decoder
models are pinned by sha256 and fetched serially (parallel curl truncates
the CDN responses) — `scripts/fetch-trustmark-models.sh` locally, the same
pins in `api/container-rs/Dockerfile`. `com.adobe.trustmark` encoder models
are never shipped.

End-to-end proof: `fixtures/watermarked.jpg` carries a real TrustMark-Q
watermark (spike-encoded, JPEG q85) and a signed declaration in Adobe's
reference value encoding — the container reports `matched`. Recompressing
the pixels destroys the manifest entirely while the exact payload still
decodes: the durable layer outlives the metadata layer, which is the point.

**API surface (TM4).** `VerifyResult.durability` is always present in the
full format: the correlation report when the container detected, `null`
otherwise — including every sync-lane response, since the wasm engine never
detects. The MCP tools pass the block through and the verdict explanation
gains a `durability` reasoning check: matched watermarks are a pass,
declared-but-absent watermarks are a fail with strip-aware narrative (the
signer may have embedded honestly and a downstream platform did the
stripping — the check reports evidence, not culpability). Metering stays
flat per job: detection is data-dependent and small (~100 ms) relative to
job cost, so a conditional charge cannot be pre-computed at submission;
the consumer emits a structured `durability_detection` log per job for
cost attribution instead.

**Viewer presentation.** The verifier UI preserves the same separation for
people rather than collapsing durability into the signature verdict. A signed
asset with no soft-binding declaration is labelled **Embedded metadata only**
with an explicit strip-warning; a declared watermark in the browser/sync lane
is **Watermark declared, unchecked** because declaration is not pixel
evidence; container-backed results distinguish exact matches, partial cover,
mismatch, absence, and incomplete checks in plain language. Unless every
binding matched exactly, a payload mismatch outranks partial coverage because
it is contradictory evidence rather than incomplete success. These states never
upgrade or downgrade cryptographic validity — they answer the orthogonal
question "would this credential survive metadata stripping?"

### Soft Binding resolution and stripped-manifest recovery

Phase 6 builds the recovery half of the durability story. The threat model:
a platform re-save or screenshot destroys the embedded manifest while the
watermark survives in the pixels — and a bare "no credentials" verdict then
loses provenance that was honestly signed. The C2PA 2.5 spec's answer is
the Soft Binding Resolution API (Decoupled.html): a manifest repository
where watermark/fingerprint payload values resolve to stored manifest
stores. The decoded bits are never evidence — they are a lookup key, which
is exactly how the TM2 noise floor (~5% coincidental extraction) is
neutralized: a false-positive decode resolves to nothing, and anything it
could collide with is validated cryptographically before use.

**6.1 — Resolution API surface.** The worker implements the spec-shaped
repository endpoints:

- `GET /v1/matches/byBinding?alg=…&value=…` — spec query; `value` is the
  base64 binding value verbatim. Zero or more `matches` is success; each
  match carries only `manifestId` (omitted `endpoint` means "this same
  service", per spec). Lookup is exact string equality over stored base64 —
  no decoding ambiguity anywhere in the path.
- `GET /v1/manifests/{manifestId}` — spec fetch, unauthenticated per spec:
  serves the raw JUMBF manifest store bytes as `application/c2pa`,
  content-addressed. Cached for five minutes, or as immutable for a
  registered store that can never be withdrawn (see the retention model
  below). Bytes are exactly what
  was embedded at index time — consumers validate them with
  `Reader::with_manifest_data_and_stream` against the asset in hand.
- `GET /v1/services/{capabilities,status,supportedAlgorithms}` — spec
  service discovery. Supported algorithms are data-driven (the distinct
  indexed algs), not a fixed list, because the registry is
  algorithm-agnostic storage. Capabilities returns the spec-required
  `supportedCapabilities` array: `storeManifests` while registration is
  enabled, otherwise empty; `storeBindings` is never offered.
- `/.well-known/c2pa-soft-binding-resolution` — RFC 8615 discovery.

Storage: `sb_manifests`/`sb_bindings` in D1 (migration 0011) plus the
`c2pa-verify-manifests` R2 bucket for store bytes. `manifest_id` is the
sha256 of the store bytes — deterministic content addressing makes
re-indexing idempotent and independently signed copies of one manifest
coalesce. The binding primary key deliberately allows several manifests
per binding value: collisions and registry poisoning produce noise
candidates, never forgery, because resolution consumers validate every
candidate themselves.

Retention model — public, verbatim, and split by how a store arrived.

- **Stores found by verification** are kept without expiry. Stripping can
  happen at any point in an asset's distribution life, so for these the
  registry is the archive of record: no TTL, public read by content hash.
  The stored bytes are the signed manifest store verbatim — redaction
  inside a signed blob would invalidate its signature — which means
  everything the publisher signed into the manifest, metadata assertions
  included (EXIF coordinates are the sharp edge), becomes publicly
  retrievable once verified here. `strip_gps` is strictly a response
  control: it redacts what a verification response carries and does not —
  cryptographically cannot — redact the archived store. This trade-off is
  documented at the write surface (`verifyAsset`) and both read surfaces so
  publishers encounter it before the archive does.
- **Stores registered by their maker** (`POST /v1/manifests`, 6.6) are kept
  until the maker withdraws them. They cannot carry the sharp edge above:
  the registration profile refuses thumbnails, metadata, identity and
  filename titles before anything is stored. A store first found by
  verification and later registered becomes a registered store; the
  reverse never happens.
- **Withdrawn stores** are gone: bytes, bindings and index row deleted, and
  a tombstone (identifier and time, nothing else) keeps those exact bytes
  from being indexed again by either route. Withdrawal is authorised by a
  secret whose SHA-256 the maker signed into the store, so only a store
  that carries that commitment — and that this registry has seen through
  the store route — can be withdrawn. Withdrawal does not reach copies
  already shared or bytes a third party already fetched. Any store that
  is or could become withdrawable, those found by verification included,
  is therefore served with a five-minute cache lifetime rather than as
  immutable.

**6.2 — Indexing at verification time.** The registry's value scales with
coverage, so verification doubles as indexing:

- Container emission: when the signed record declares soft-binding
  assertions (any algorithm — the registry stores what it cannot decode),
  the container extracts the embedded manifest store bytes verbatim with
  `c2pa::jumbf_io::load_jumbf_from_memory` plus the declared block values
  in normalized base64, emitted as an internal `registry` section of the
  analysis. Verbatim bytes are the point: they are exactly what a recovery
  consumer validates later, and what the content address is computed over.
  The parity harness goldens a sha256 digest of the extracted store rather
  than the bulk bytes.
- Indexing policy (worker-side, single point of truth): index exactly when
  `claimSignature.validated` appears in the analysis validation successes.
  The declarations are then authentically signed evidence whatever the
  asset-binding state — a tampered asset does not poison the registry,
  because the original watermark declaration is still the correct lookup
  key for the original pixels. An invalid claim signature means the
  declarations themselves are unattested noise and nothing enters.
- Jobs lane ingests directly from the container analysis before result
  projection; failure degrades to a logged skip, never a failed job.
- Sync lane cannot extract store bytes (the wasm engine exposes only JSON),
  so it hands off: assets whose result declares soft bindings are written
  transiently to the jobs bucket under `indexing/` and re-analyzed by the
  container purely for ingestion; the object is deleted on every terminal
  outcome. This is a data-handling change for the sync lane and is
  documented as such in the OpenAPI `verifyAsset` description — bytes that
  previously never persisted anywhere now persist for seconds-to-minutes
  in the same trust domain and retention model job uploads already use.
- Indexing is idempotent by construction (content addressing +
  `INSERT OR IGNORE`), so repeated verification of one asset converges to
  zero marginal storage; the repeat cost is container compute only, bounded
  by per-key metering and rate limits.

Contract coverage: the harness seeds the local D1/R2 control plane with a
content-addressed manifest and exercises the complete read surface —
seeded lookup resolving to its manifest id, byte-exact `application/c2pa`
fetch, and 404 grading — and `scripts/resolution-test.mjs` unit-tests the
ingestion logic (content addressing, idempotency, the validation gate,
fail-safe degradation) against duck-typed D1/R2 fakes. The queue-handoff
wiring itself is production-only testable, like the rest of the jobs
pipeline.

**6.3 — Recovery: decode, resolve, validate.** The payoff flow, for assets
carrying no embedded manifest (exactly the stripping population):

- The container runs an undeclared decode sweep over every TrustMark
  variant with published models. This is the one legitimate use of
  declaration-free extraction, and its output is explicitly never evidence:
  `recovery_decode` candidates are lookup-key material for registry
  resolution, in the spec's own framing. The BCH schema is inferred from
  the payload length (the capacities 40/61/68/75 are all distinct), and
  candidates carry ready-to-use base64 lookup values in both spellings
  signers declare: Adobe's reference encoding, ASCII `<code>*<bits>` with
  the encoding's integer code (`1` for BCH_5, as
  `c2pa_watermark_example.py` builds it), then `<NAME>*<bits>`. The
  registry matches declared bytes exactly, so a spelling that is not
  emitted is a store that cannot be recovered. BCH_SUPER signpost payloads are
  type-discovery metadata (they name a watermark technology, not an asset)
  and are never lookup keys. Sweep cost measured locally: ~250 ms wall for
  clean images, rejection-dominated; all four decoder variants resident
  pushes steady-state container RSS to ~835 MB, inside the standard-1
  instance budget (4 GiB).
- Orchestration lives in the JobRunner durable object — the only place
  that owns both the live container and the registry bindings (the
  container itself runs `enableInternet: false`). For each lookup value
  the runner queries `sb_bindings`, fetches candidate stores from the
  registry bucket, and has the same container validate each against the
  asset bytes through a new internal `/validate-sidecar` endpoint (framed
  length-prefixed body; the asset streams, never buffers, in the DO).
  Bounds: at most 8 lookup pairs, 5 distinct manifests, 3 full sidecar
  validations per job.
- Sidecar validation is c2pa-rs's `Reader::with_manifest_data_and_stream`
  — the recovered store drives the normal analysis pipeline, so the
  validation report is the full standard extraction. Soundness is
  conjunctive: the claim signature must validate AND the watermark must
  corroborate a whole-image binding to this asset (the sidecar analysis
  re-runs durability correlation scope-aware — a region-scoped declaration
  never compares whole-image payloads, so its registry match cannot grade
  recovered). The asset hard binding is EXPECTED to fail for transformed
  media (recompression is precisely what destroys embedded manifests), so
  `assertion.dataHash.mismatch` is evidence detail describing the
  transformation, never a gate. Proven end-to-end locally:
  the stripped-and-recompressed copy of `fixtures/watermarked.jpg` decodes
  to a lookup value byte-identical to the indexed declaration, and the
  recovered store validates with a sound claim signature, a mismatched
  hard binding (correct — the pixels were recompressed), and a `matched`
  durability correlation that closes the evidence loop.
- Attribution under collision: watermark payload bits are copyable — any
  signer can declare a block value read out of someone else's watermark,
  and such a colliding declaration validates exactly as well as the
  genuine record. The runner therefore ranks sound candidates rather
  than taking the first: a candidate whose hard binding still matches
  the asset bytes outranks claim-signature-only evidence (byte-identical
  pixels are the one property a copied declaration cannot reproduce), and
  ties preserve consideration order, which the registry lookup fixes
  earliest-seen-first within each binding — for the colliding-declaration
  case (one binding, several manifests) that is precisely registration
  order, which the collider cannot backdate. Every validated candidate is reported in
  `candidates_validated` with its binding state: when more than one
  record validates, the attribution is a ranked preference, never a
  proof, and consumers can see the whole field.
- Verdict taxonomy: `recovered` (a registry candidate is cryptographically
  sound), `resolved_unvalidated` (candidates exist but none validates —
  noise, collision, or poisoning, never evidence), `unresolved` (a payload
  decoded but nothing in this registry declares it — honest negative with
  the noise floor acknowledged in the detail text), `no_lookup_keys`.
  The runner attaches the verdict to the analysis; 6.4 surfaces it.

**6.4 — Surface.** `VerifyResult.recovery` is required-nullable in the
strict schema, mirroring durability: null whenever recovery was not
attempted (signed asset, nothing decoded, or the sync lane — which never
decodes). When a candidate validates, the recovered manifest's analysis is
projected recursively through the same `toApiResult` — consumers parse
exactly one shape, and recursion is structurally capped at one because a
sidecar-driven analysis never emits recovery of its own. The MCP verdict
explanation gains a `recovery` reasoning check with the evidence framing
the taxonomy demands: `recovered` is a pass; everything else is
not_applicable with the honest narrative — `unresolved` means "very likely
signed once, record unknown to this registry, or noise", never culpability.
A `no_manifest` verdict with a recovery rewrites the summary itself:
stripped-but-recovered is a different world from never-signed. The runner
orchestration logic lives in `api/src/job-runner-recovery.js` as a pure
module with no workers-runtime imports — testability-driven, since the
Durable Object class itself is bound to `cloudflare:workers`.

**6.5 — End-to-end proof.** `fixtures/watermarked-stripped.jpg` is the
fixture watermarked.jpg put through exactly the attack the phase exists
for: pixel recompression that destroys every metadata byte (no JUMBF, no
c2pa string anywhere in the file). `scripts/recovery-e2e-test.mjs` (manual
gate against the live local container, alongside parity-container) drives
the complete chain through real implementations at every seam — ingestion,
registry lookup, orchestration, sidecar validation — with only the D1/R2
platform bindings faked in memory:

1. the original verifies and indexes through the real ingestion logic;
2. the stripped copy decodes to a lookup key byte-identical to the indexed
   declaration;
3. the real orchestration recovers exactly the content-addressed original
   manifest, claim signature validated, hard-binding mismatch present as
   expected-transformation detail, full original provenance intact;
4. negative controls: an unwatermarked unsigned image yields no candidates
   at all, and an unknown watermark grades honest `unresolved`;
5. the manifest-only lane (6.6): a bare store is registered with no asset,
   a recompressed copy of the matching image recovers it, the maker
   withdraws it, and the same copy then grades `unresolved`.

**6.6 — Manifest-only registration and withdrawal.** The second way into
the registry, for generators that watermark what they sign: the
`storeManifests` capability of the Soft Binding API. The generator posts the
bare manifest store; the asset never leaves the device. Full design and
settled decisions: `docs/REGISTRATION-PLAN.md`.

- `POST /v1/manifests` (`application/c2pa`, optional `returnReceipt=true`)
  answers only when `REGISTRATION_ENABLED` is `"true"`; otherwise `404`,
  and capabilities omit `storeManifests`. `DELETE
  /v1/manifests/{manifestId}` is not behind the flag: closing registration
  must not stop makers withdrawing what is already registered. `GET`/`POST /v1/manifests/{manifestId}/receipts`
  issue and verify the spec's manifest receipt for any held store — a
  compact JWS under the verification-receipt key and JWKS, told apart by
  `typ: manifest-receipt+jwt`.
- Admission (`api/src/registration.js`, pure — the engine is injected, so
  the unit suite runs it under the Worker's own wasm build). The Worker
  engine reads a bare store as `application/c2pa`: the claim signature,
  certificate validity and assertion hashes validate normally, and the
  only failure is the hard-binding mismatch an absent asset must produce.
  No container call is involved. Registration records `SignatureOnly`,
  never `Valid`.
- Enrolment (`sb_registrars`, `scripts/registrarctl.mjs`). A store is
  accepted only when its signing credential is trusted under settings that
  hold one enrolled certificate and nothing else — as a trust anchor for
  an issuing CA, or on the allowed list for a single leaf. The C2PA and
  interim trust lists are not consulted: listed and enrolled are separate
  facts. There is no API key on these routes; the credential is the
  signature.
- Profile `share-minimal-v1`. An allowlist checked over the raw JUMBF box
  tree and again over the decoded content: one standard manifest, a
  version 2 claim, one hard binding, one `c2pa.actions.v2`, one
  whole-image TrustMark `c2pa.soft-binding` referenced by a
  `c2pa.watermarked.bound` action, at most one manifest-less parent
  ingredient, at most one `im.creds.withdrawal`. Thumbnails, metadata,
  identity, custom assertions, ingredient manifests and any title outside
  a closed neutral vocabulary are refused with the violations named.
  Signed content is capped at 4096 bytes whatever the certificate chain
  weighs. 40-bit BCH_SUPER values are refused as lookup keys.
- Withdrawal. The maker commits to a device-generated secret inside the
  signed store (`im.creds.withdrawal`, SHA-256) and later presents the
  secret as a bearer token. Because the commitment is signed, the right to
  withdraw belongs to the maker whoever submitted the bytes. Tombstones
  (`sb_withdrawals`) are permanent and `indexManifestStore` — still the
  single ingestion path for both origins — checks them before its first
  write and after its last.
- Budgets (`registration_counters`, migration 0013): per client address
  per UTC day counting attempts, per registrar and deployment-wide
  counting admitted stores only. Addresses are stored as SHA-256.

### Validation semantics in the provenance row

The verdict enum remains strict: an asset whose signed hash no longer matches
is `invalid` for that asset. But the trailing provenance row must not flatten
every invalid verdict into "Signature Invalid". A tampered asset often still
has a cryptographically valid claim signature; what failed is the binding
between that claim and the bytes in hand. Both lanes therefore classify the
presentation row from the validation codes: claim-signature failures remain
`Signature Invalid`, hash-binding failures (`assertion.dataHash.*`,
`assertion.bmffHash.*`, and family equivalents) render `Asset Binding Failed`,
isolated signer-trust failures render `Signer Not Trusted`, and other failures
render the honest generic `Validation Failed`. This mirrors the reasoning
contract already exposed in `verdict_explanation`; it does not relax the
verdict itself.

### Digital Source Type Detection
Headline classification uses signed evidence only, in strict precedence:
1. `digitalSourceType` on `c2pa.created`/`c2pa.opened` actions → basis `signed_action`
2. `digitalSourceType` in signed IPTC/CreativeWork metadata → basis `signed_metadata`
3. Ingredient chain → basis `ingredient`: a declared source type on an
   ingredient, or a camera-native proprietary raw **parent** ingredient —
   RAF, CR2/CR3/CRW, NEF/NRW, ARW/SR2/SRF, ORF, RW2, PEF, SRW, X3F and the
   other enumerated camera formats in `packages/core/src/dst.js`. A `parentOf`
   relationship means the asset is a derived rendition of camera-captured raw,
   reported as "Digital Camera (RAW)". `componentOf`/`inputTo` ingredients are
   one input among several and never vouch for the whole; JPEG/PNG/TIFF carry
   no camera semantics and stay excluded either way.

   Adobe DNG and generic `.raw` are intentionally NOT sufficient evidence by
   themselves. DNG is a container: it can hold camera-native CFA data, but
   Lightroom can also convert a rendered JPEG into a linear/rendered DNG, so
   `image/x-adobe-dng` alone proves only what the signer opened, not how the
   photograph originated. Generic `.raw` has the same ambiguity. A DNG parent
   may still support the raw inference when asset-bound XMP lineage supplies
   the missing conversion evidence — for example `xmpMM:History` recording
   `from image/x-fuji-raw to image/dng`, or a camera-native raw
   `xmpMM:PreservedFileName`. XMP is consulted only after the active
   manifest's hard asset binding validates without additional data-hash
   exclusions: unsigned, excluded, or post-signature metadata cannot vouch
   for the signed bytes. When ingredient format/title evidence conflicts, a
   DNG indication is treated as an ambiguous DNG rather than as camera-native
   raw. A preserved camera-native raw filename remains eligible when no
   contradictory conversion history exists, but explicit JPEG-to-DNG lineage —
   whether expressed as a MIME type, filename, or bare JPEG/JPG token — vetoes
   it and correctly yields no camera-raw inference. This evidence is narrow
   and internal to classification; XMP is not projected as a general metadata
   surface.
4. Otherwise "Not declared" (basis `none`) — never infer camera origin from
   ordinary unsigned EXIF camera metadata.

A `digitalSourceType` on a non-origin edit action cannot classify the asset's
origin, but it is signed evidence about that transformation. Generative-AI
source types on edit actions therefore surface under `inferred_hints` with
basis `signed_action` and reason `edit_action`; `trainedAlgorithmicMedia` is
normalized to `compositeWithTrainedAlgorithmicMedia` because applying
generation to an existing asset is a partial edit, not whole-asset synthesis.

Keyword scans (`claim_generator` tool names, generative-fill actions) never
set the headline; they surface under `inferred_hints` with basis `heuristic`.

### Verification API tiers and quotas

| Tier | Price | Verifications / month | Async jobs |
|---|---|---|---|
| Free | $0 | 500 | No — sync only |
| Sync Only | $3.99/mo or $44.99/yr per unit | 10,000 per unit, in multiples up to 100× | No — sync only |
| Sync+Async | $9.99/mo or $99.99/yr per unit | 25,000 per unit, in multiples up to 100× | Yes, with signed webhooks |

- Sync verification caps at 20 MiB per asset; async defaults to 20 MiB, with
  larger per-key caps privately negotiated (`keys.max_job_bytes`).
- Hard caps enforced atomically per key by a Durable Object; sync verifications
  count on success, async jobs count at acceptance; failures and test keys are
  never metered; reset at the UTC month boundary.
- Webhooks: HMAC-signed, at-least-once delivery, retried after non-2xx,
  transport errors or timeout, up to four attempts — deduplicate by `job_id`.

### The access boundary — free social service vs paid verification (Phase 7)

Phase 6 made stripped-manifest recovery real, and recovery is container
compute — real money per invocation. An ungated recovery path is an open
wallet, so the access boundary is designed around what each capability
costs, not around artificial scarcity:

**Free forever — the social service.** Client-side verification in the
browser viewer (wasm in the user's own browser) costs the operator
nothing per verification and is unlimited: file upload or `?uri=` sharing
links, no key, no account. For the majority of credentialed content —
camera-signed captures, AI generations carrying credentials — this is the
*complete* product, not a demo. Sharing links are the viral vetting
mechanism and stay open to the public internet exactly as before.

**Free but bounded — recovery as a public good.** Distinguishing
"never signed" from "stripped downstream" is the question travelled
images (messaging apps, social platforms) pose most often, and answering
it is compute-expensive. The free lane exists so the social service
covers that case too — but it is budgeted, not unlimited:

- `POST /v1/recovery` — unauthenticated, same-origin browser only. Accepts
  a URL or a small direct upload (cap `FREE_RECOVERY_MAX_BYTES`, default
  10 MiB — travelled social images are typically under 2 MiB). Creates a
  standard async job owned by a synthetic internal key row, so the entire
  jobs pipeline — verification, indexing, recovery, result projection —
  applies unchanged, and free-lane verifications of signed assets feed
  the manifest registry like any other.
- `GET /v1/recovery/:job_id` — polls the job, restricted to rows owned by
  the synthetic free key so the endpoint can never proxy paying users'
  jobs (job ids are unguessable regardless).
- Two daily counters gate creation, both tunable as wrangler vars:
  `FREE_RECOVERY_PER_IP` (default 10/day, keyed by SHA-256 of the client
  IP — raw addresses are never stored) and `FREE_RECOVERY_GLOBAL`
  (default 200/day — the absolute wallet backstop: no matter how
  distributed an attack is, free container time per day is hard-capped).
  Counters live in D1 (`free_recovery_counters`), keyed by UTC day; the
  slight check-then-increment race is accepted because overrun costs a
  few free jobs, never unbounded spend. The synthetic key's own monthly
  quota is a second backstop behind the daily counters.
- No CORS headers are emitted and same-origin fetch metadata is required,
  so the endpoint is unusable cross-origin from browsers; scripted abuse
  with forged headers is bounded by the global counter, which is the
  layer that actually protects the budget.

**Paid — what money buys.** The value proposition is structural, not
cosmetic: volume (thousands of programmatic verifications a month against
the free lane's handful a day), programmatic REST/MCP integration into
newsroom and fact-checking pipelines, recovery *at scale* rather than as
a taste, embeds on the customer's own properties, signed receipts,
webhook-driven bulk async jobs, and isolation from the free daily budget.

**Proxy vetting.** `/api/img` exists for exactly one legitimate consumer:
the first-party viewer falling back when a remote image host does not
send CORS headers. The embed lane never uses it (embeds verify
server-side through the keyed API). The proxy therefore requires
`Sec-Fetch-Site: same-origin` or a same-host Referer, rejecting
everything else with 403 — browser-set fetch metadata cannot be forged by
a mass-embedding third-party site, which is the leeching vector that
matters. Residual scripted abuse is capped per request by the existing
80 MiB size limit and is not a compute cost.

## File Structure
```
c2pa-viewer/
├── index.html           # Main HTML file
├── styles.css           # Stylesheet
├── script.js            # Frontend JavaScript for rendering metadata
├── src/compute.js       # Browser adapter over the shared core
├── packages/core/       # Platform-free verification/formatting core
├── c2pa-compute.js      # Bundled compute (built artifact, committed)
├── functions/api/img.js # Pages Function image proxy
├── api/                 # Verification API worker (REST + MCP + jobs)
├── trust/               # Vendored C2PA + ITL trust anchors
└── README.md            # Product overview for lay users
```
