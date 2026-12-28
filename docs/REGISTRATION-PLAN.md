# Register manifests without the photograph
## c2pa.creds.im registry | Plan 002, as built

**Status:** implemented on branch `feat/registry-manifest-registration`; not merged, not deployed, flag off.
**Baseline:** `aa1500a`.
**Companion:** Manorama plan 001 (invisible watermarks on shared copies). This plan is the registry half.

## What this is

A generator that signs a photograph and watermarks it can now give this registry the signed manifest store alone. The photograph is never sent. If a copy later loses its metadata, the watermark still resolves to the store, and the existing recovery lane validates it against the copy in hand.

Before this, a store entered the registry only when someone verified an asset that carried it.

## Settled decisions

These are closed. Implementers do not reopen them.

| | Decision | As built |
|---|---|---|
| D1 | Who may register | Only stores signed by an enrolled signing certificate. No API key. Enrolment is an operator action (`scripts/registrarctl.mjs`), never an API. |
| D2 | Withdrawal | By a secret the signing device generates. The SHA-256 commitment to it is an assertion inside the signed store. |
| D3 | Server-side profile | The server refuses any store carrying thumbnails, location or camera metadata, identity, or filename titles. |
| D4 | Retention wording | Stores found by verification and stores registered by their maker are described separately, in `TECH-SPEC.md` and the OpenAPI document. |

## Routes

All under `/v1`, C2PA 2.5 Soft Binding API shapes ([Decoupled.html](https://spec.c2pa.org/specifications/specifications/2.5/softbinding/Decoupled.html)).

| Route | Purpose | Gate |
|---|---|---|
| `POST /manifests[?returnReceipt=true]` | Register a bare store (`application/c2pa`) | `REGISTRATION_ENABLED` |
| `DELETE /manifests/{manifestId}` | Withdraw, `Authorization: Bearer <secret>` | always on; needs the store's secret |
| `GET /manifests/{manifestId}/receipts` | Repository receipt | public |
| `POST /manifests/{manifestId}/receipts` | Verify a receipt | public |
| `GET /services/capabilities` | Now returns the required `supportedCapabilities`; lists `storeManifests` only while the flag is on | public |

The flag gates registration only. With it off, `POST /manifests` answers `404` and capabilities omit `storeManifests`, which names `POST` and `DELETE` together; withdrawal of stores already registered keeps working. `POST`/`PUT /bindings` are not offered: a binding enters only as a declaration inside a signed store.

## Admission

Every condition must hold (`api/src/registration.js`, pure, engine injected).

1. The body is exactly one JUMBF superbox holding exactly one standard manifest. No trailing bytes.
2. The claim signature validates, the certificate is inside its validity period, and every assertion hash matches the claim. The only failure code permitted is the hard-binding mismatch that an absent asset necessarily produces.
3. The signing credential is trusted under settings that contain one enrolled registrar's certificate and nothing else. The C2PA and interim trust lists are deliberately not consulted. Scope `issuer` enrols every leaf a CA issued; scope `leaf` enrols one certificate.
4. The store meets profile `share-minimal-v1`.
5. The store is within the registrar's size cap and has not been withdrawn.

What registration establishes is recorded as `SignatureOnly` with trust basis `registrar`. It is never recorded as `Valid`: the hard binding cannot be checked without the asset.

### Profile `share-minimal-v1`

An allowlist, enforced twice: over the raw JUMBF box tree, so a label the engine does not surface still cannot enter, and over the decoded content.

- Parts: `c2pa.assertions`, `c2pa.claim.v2`, `c2pa.signature`. No credential store, no data boxes, no update manifests.
- Assertions, each a single CBOR box: exactly one hard binding (`c2pa.hash.data`, `c2pa.hash.boxes` or `c2pa.hash.bmff.v3`), exactly one `c2pa.actions.v2`, exactly one `c2pa.soft-binding`, at most one `c2pa.ingredient.v3`, at most one `im.creds.withdrawal`.
- Titles (claim and ingredient): absent, or `photograph`, `image` or `source` with an optional image extension. A closed vocabulary, because free text cannot be told apart from a filename.
- Ingredient: `parentOf`, no manifest of its own, no thumbnail.
- Actions: only the names in the 2.5 specification's Table 4; no descriptions; parameters limited to references into the same manifest.
- Binding: one whole-image block, `alg` a `com.adobe.trustmark.*` watermark on the vendored algorithm list, referenced by a `c2pa.watermarked.bound` action.
- Value: ASCII `<schema>*<bits>`. `<schema>` is the encoding's integer code, which is what Adobe's reference writes (`1` BCH_5 / 61 bits, `2` BCH_4 / 68, `3` BCH_3 / 75), or its name. **Manorama writes the numeric form.** 40-bit BCH_SUPER values are refused.
- Signed content (assertion store plus claim) at most 4096 bytes, independent of the registrar's whole-store cap. A minimal store is about 1.9 KiB of signed content and 4.5 KiB in total with the test chain.

**Standing rule for the generator:** anyone who holds a signed copy can extract its store and submit it, and anyone who verifies a copy here causes it to be indexed. A manifest must never contain anything unfit for a public registry, whether or not its owner registers it.

## Withdrawal

The generator adds one assertion at signing time:

```
im.creds.withdrawal   { "alg": "sha256", "hash": "<64 hex: SHA-256 of the secret's UTF-8 bytes>" }
```

The secret is 32–128 characters of `A–Z a–z 0–9 - _` (base64url of 32 random bytes fits). It must be per store: a shared secret would link a person's photographs to each other.

`DELETE /v1/manifests/{manifestId}` with the secret returns `204`, deletes the store bytes, bindings and index row, and writes a permanent tombstone. The identifier is the SHA-256 of the store bytes, so the tombstone blocks those exact bytes from re-entering by either route. `indexManifestStore` checks the tombstone before any write and again after the last one.

Withdrawal does not remove the manifest embedded in copies already shared, erase the watermark, or recall bytes a third party already fetched. Stores are served with `max-age=300`, including those found by verification, whose maker may still register and withdraw them. Only a registered store without a commitment, which can never be withdrawn, is served as immutable.

### Change from the draft, and why

The draft sent the commitment in a `Withdrawal-Token-Hash` request header. The store routes are unauthenticated and a store is public once any copy is shared, so with a header:

- a recipient could register someone's store first, with their own secret, and hold the only right to withdraw it;
- upgrading a verification-origin store on registration would let any holder of the bytes attach a secret and then erase the record.

Signing the commitment into the store binds the right to withdraw to the maker, whoever submits the bytes and in whatever order. Consequences: there is no header; a store without the assertion registers normally and is not withdrawable through the API; a store first found by verification becomes withdrawable once its maker presents it to `POST /manifests`.

## Retention (D4)

- **Found by verification:** kept without expiry. No change.
- **Registered by its maker:** kept until withdrawn. A store found by verification and later registered becomes a registered store; the reverse never happens.
- **Withdrawn:** gone, permanently, with a tombstone that records only the identifier and the time.

## Budgets and privacy

- Per client address, `REGISTRATION_PER_IP` (200 per UTC day): counts attempts, so retrying a refused store does not help. Addresses are stored only as SHA-256.
- Per registrar, `sb_registrars.daily_cap` (5000), and deployment-wide, `REGISTRATION_GLOBAL` (20000): count admitted stores only, so refused submissions cannot spend an enrolled generator's day.
- The existing 60-per-minute public rate limit applies to all four routes.
- No log line pairs a client address with a manifest identifier. No route lists or counts stores by registrar.

## Bug fixed on the way

Recovery reconstructed lookup values as `BCH_5*<bits>`. Adobe's reference builds `str(encoding) + "*" + bits` with an integer encoding, so real signers declare `1*<bits>`, and the registry matches exactly. Every store declared the reference way was unrecoverable. `recovery_decode` now emits both spellings, numeric first.

## Verification

| Command | Covers |
|---|---|
| `bun scripts/registration-test.mjs` | 79 checks: admission of 3 good and 16 refused fixture stores under the Worker's own wasm engine; storage, origins, insert races, tombstones, budgets, receipts and the registrar limit against SQLite built from the migration chain |
| `bun scripts/contract-test.mjs` | The four routes under `wrangler dev`, with the flag on and as shipped (off): success schemas, every documented error reproduced, receipt checked against the published JWKS |
| `bun scripts/recovery-e2e-test.mjs` (container on :8080) | Register with no asset → recompress the image → `recovered` → withdraw → `unresolved` |
| `cargo test --manifest-path api/container-rs/Cargo.toml` | Both lookup spellings |

Fixtures: `node scripts/make-registry-fixtures.mjs --force` (node, not bun). All are signed with the public c2pa-js test certificate; `registrarctl` refuses to enrol it with `--remote`.

## To go live

Each step needs the owner's approval.

1. Merge. A push to main deploys the Worker and applies migration 0013. Run `bun scripts/check-prod-schema.mjs` before and after.
2. Enrol a registrar: `bun scripts/registrarctl.mjs enrol --id … --name … --cert … --scope issuer|leaf --remote`. At most 32 registrars can be active at once; `enrol` and `resume` refuse beyond that.
3. Set `REGISTRATION_ENABLED` to `"true"` in `api/wrangler.jsonc` and deploy.

Disable the flag immediately on any store admitted outside the profile or from a signer not enrolled. Reads, recovery, receipts and withdrawal are unaffected by the flag. One consequence: a store known only from verification has to be registered by its maker before it can be withdrawn, so it cannot become withdrawable while the flag is off.

## What Manorama must do

These belong in plan 001's revision.

- Sign each sealed copy with a `share-minimal-v1` manifest: `com.adobe.trustmark.P`, value `1*<61 bits>`, bound watermark action, neutral titles, fresh `xmp:iid` identifiers, no thumbnail, no metadata, and the `im.creds.withdrawal` commitment.
- Generate the withdrawal secret on the device, per store, and save it in the encrypted record before the first network call. Keep the receipt with it.
- Register after the owner approves the upload and before link access is granted. Withdraw if publication is abandoned.
- Call the registry over native HTTP. The store routes emit no CORS headers.
- Send no account, gallery or device identifier, and no photograph.
- Obtain a signing certificate and decide its custody. Until one is on the C2PA trust list, copies verify and recover as valid with an unlisted signer.

## Known limits

- **Identifier format.** The specification expects the active manifest's `urn:c2pa` label; this registry uses the SHA-256 of the store. The label is chosen by the signer, so two stores can claim one; a content address cannot be claimed by anything but the bytes. Decide before advertising `storeManifests` to third parties whether to also accept lookups by label.
- **Camera-signed originals.** An ingredient that carries its own manifest is refused, because that manifest brings thumbnails and camera metadata. The chain to the camera stays in the file and is not recoverable from the registry. A second profile with redaction rules would be needed.
- **Signing times are public**, and copies prepared together carry near-identical ones.
- **A watermark value can be copied** into another enrolled signer's declaration. Recovery already ranks a matching hard binding and the earliest registration first; the receipt gives the owner signed evidence of when theirs was made.
- **Hash salts, instance identifiers and certificate chains** are small free-form fields the profile cannot inspect. The 4096-byte signed-content cap bounds what they could carry.
- **Free recovery** allows 10 checks per address and 200 in total per day. Measure demand before sending people here to check forwarded photographs.
