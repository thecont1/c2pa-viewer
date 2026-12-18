# C2PA spike fixtures

Fixtures for the P0.1 Worker spike (`api/spike/`) and later API parity tests.

## Sources

Downloaded from <https://github.com/contentauth/c2pa-python> `tests/fixtures/` (main branch):

| File | Size | Origin | Expected result |
|---|---|---|---|
| `A.jpg` | 61,720 B | c2pa-python `tests/fixtures/A.jpg` | No C2PA manifest — clean "no manifest" result (`manifest_count: 0`), not an error |
| `C.jpg` | 137,886 B | c2pa-python `tests/fixtures/C.jpg` | Signed JPEG (JUMBF `c2pa` box after SOI). Expect a manifest store with `validation_state` (likely `Invalid`/`Unverified` until trust anchors are loaded in P0.2) |
| `C_with_CAWG_data.jpg` | 139,636 B | c2pa-python `tests/fixtures/C_with_CAWG_data.jpg` | Same as C.jpg plus CAWG (Coalition for Content Provenance and Authenticity) assertion data |
| `cloud.jpg` | 183,901 B | c2pa-python `tests/fixtures/cloud.jpg` | **Remote manifest, not embedded** — Adobe XMP/IPTC metadata points at `https://cai-manifests.adobe.com/manifests/adobe-urn-uuid-5f37e182-3687-462e-a7fb-573462780391`; no JUMBF boxes in the file |

## Derived fixtures

| File | How made | Expected result |
|---|---|---|
| `gps.jpg` | `A.jpg` + GPS IFD injected with `scripts/make-gps-fixture.mjs` (lat 12.9716 N, lon 77.5946 E — Bengaluru) | No C2PA manifest; `exif.gps` carries decimal lat/lon. Exists for API `strip_gps` contract testing |
| `signed-gps.jpg` | `gps.jpg` signed once by `scripts/make-signed-gps-fixture.mjs` with the pinned public c2pa-node test certificate; the signed `stds.exif` assertion carries `exif:GPSLatitude`/`exif:GPSLongitude` plus a non-GPS `tiff:Make` control | Valid signature, untrusted test signer; exists specifically so `format=crjson&strip_gps` is tested against GPS inside a signed manifest, not only unsigned image EXIF |
| `ingredient-related.jpg` | `A.jpg` signed once by `scripts/make-ingredient-related-fixture.mjs` with the pinned public c2pa-node test certificate; a `c2pa.ingredient` assertion whose only AI evidence is a `relatedAssertions` reference to a `c2pa.ai-disclosure.ingredient` assertion in the same manifest | Valid signature, untrusted test signer. Exists for the container's raw-box recovery of ingredient `relatedAssertions` (the engine projection drops them): the container answers `ai_ingredients: yes` with the disclosure's `applies_to` resolving the ingredient. The unversioned ingredient label and the convention hash are deliberate — see the generator script header. The browser/wasm lane has no equivalent recovery and answers `not_declared` for the same bytes. |
| `tampered.jpg` | `C.jpg` with one byte XOR `0xFF` at offset `len-2000` (inside entropy-coded image data, before EOI) | Hard-binding failure — `validation_state` should report invalid/tampered |
| `modern-ai.jpg` | Synthetic one-hop manifest written once by `scripts/make-modern-fixtures.mjs` from `A.jpg`; public c2pa-node test certificate | Valid signature, untrusted test signer (`signingCredential.untrusted`); `trainedAlgorithmicMedia` on `c2pa.created`, a linked `c2pa.ai-disclosure`, `allActionsIncluded:false`, and one linked-resource-integrity row |
| `chain.jpg` | Synthetic real two-hop chain written once by `scripts/make-modern-fixtures.mjs`: parent signed from `A.jpg`, then child signed with that parent as `parentOf` | Valid signatures, untrusted test signer; analysis chain length 2 with `c2pa.opened` then `c2pa.color_adjustments` |
| `big/pad-5mb.jpg` | `C.jpg` + zero bytes appended after EOI to 5 MiB | Will not validate (trailing garbage); exists only to measure read memory/time. **Not committed** (gitignored) |
| `big/pad-15mb.jpg` | same, 15 MiB | same |
| `big/pad-25mb.jpg` | same, 25 MiB | same |
| `big/pad-40mb.jpg` | same, 40 MiB | same |

## Corpus still required (Phase 1.1)

These are not in this directory yet. Do not invent them. Each needs a recorded source URL, licence, and the verdict it is allowed to prove.

| Needed | Why | Status |
|---|---|---|
| Official trust-list phone image (Pixel or Samsung, HEIC or JPEG) | Canary that an ITL/C2PA-list signature still resolves `trusted` after an SDK bump | Not vendored. `DSCF9243.jpg` is a Lightroom export on the interim list, not a phone capture. |
| CAWG identity with `cawg.identity.trusted` | Named-actor card | Not vendored. `C_with_CAWG_data.jpg` carries a CAWG assertion but is a test cert (`valid_untrusted` / `Valid`, basis `none`). |
| Multi-hop chain with a tampered parent ingredient | ingredientDeltas must surface | Partially covered: `chain.jpg` is a real valid two-hop chain, but no tampered parent hop is vendored. `tampered.jpg` breaks the active manifest's hard binding, not a parent hop. |
| `c2pa.repaired` plus a colour-adjustment `details` parameter | Classifier regressions | Covered as structured cases in `scripts/dst-regression.mjs`, not as signed image bytes. |
| C2PA 2.4/2.5 `c2pa.ai-disclosure`, `allActionsIncluded` true and false, `c2pa.watermarked.bound` / `unbound` | Modern-credential fixtures | `modern-ai.jpg` covers `c2pa.ai-disclosure` and `allActionsIncluded:false`; `chain.jpg` covers true in a synthetic chain and `C_with_CAWG_data.jpg` also carries true. The watermark variants are not vendored. |
| HEIC, MP4, HTML/Markdown, TrustMark (clean, recompressed, resized, cropped, screenshot, negative) | Format expansion and the TM2 false-positive gate | Not vendored. |

The digital-source-type bugs (substring `ai` inside `repaired` and `details`, claim-generator override, PNG/unknown defaulting to Digital Camera, a DNG filename treated as a camera) are locked by `bun run test:dst`. `bun run test:chain` locks claim-generator v2 display, per-node chain verdicts, and the manifest hop walk. `bun run test:ai` locks AI-disclosure answers and linked-resource extraction. Do not treat a passing classifier test as a substitute for the missing signed fixtures above.

## Golden versions

`golden-v2/` and `golden-container-v2/` are the active golden masters after the Phase 1/2 correctness changes. `golden/` and `golden-container/` are frozen v1 history: they preserve the old reference output, including known defects, and are no longer checked or overwritten.

Regenerate the big fixtures:


```sh
bun -e 'const fs=require("fs");fs.mkdirSync("fixtures/big",{recursive:true});const c=fs.readFileSync("fixtures/C.jpg");for(const mb of [5,15,25,40]){fs.writeFileSync(`fixtures/big/pad-${mb}mb.jpg`,Buffer.concat([c,Buffer.alloc(mb*1024*1024-c.length)]))}'
```
