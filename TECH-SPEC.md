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
  production; `api/.dev.vars` locally). Deployments without the key answer
  `invalid_request` when a receipt is requested and 404 the JWKS route —
  silent omission is never acceptable for evidence-grade output.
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
sessions lazy-load per variant behind a global lock, input is downscaled
past 2048px longest side (the watermark survives aggressive resize by
design — inference is a fixed 256×256 tensor either way), and intra-op
threads are capped at 2. Steady-state container RSS with one variant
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

### Digital Source Type Detection
Headline classification uses signed evidence only, in strict precedence:
1. `digitalSourceType` on `c2pa.created`/`c2pa.opened` actions → basis `signed_action`
2. `digitalSourceType` in signed IPTC/CreativeWork metadata → basis `signed_metadata`
3. Ingredient chain → basis `ingredient`: a declared source type on an
   ingredient, or a camera-raw (DNG/RAW) **parent** ingredient — a `parentOf`
   relationship means the asset is a derived rendition of camera-captured raw,
   reported as "Digital Camera (RAW)". `componentOf`/`inputTo` ingredients are
   one input among several and never vouch for the whole; JPEG/PNG/TIFF carry
   no camera semantics and stay excluded either way.
4. Otherwise "Not declared" (basis `none`) — never infer camera origin.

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
