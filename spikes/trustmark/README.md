# TrustMark spike — TM1 feasibility harness

Spike harness for the TrustMark Rust decoder feasibility study (Phase 5, TM1)
and benchmark gate (TM2). **Not part of the shipped verification pipeline.**

## Setup

Models are not committed (too large). Fetch decoder/encoder pairs serially —
parallel curl truncates them:

```sh
cd spikes/trustmark
mkdir -p models
(
  cd models
  for v in Q P C B; do
    for k in decoder encoder; do
      curl -s -o ${k}_${v}.onnx \
        "https://cai-watermark.adobe.net/watermarking/trustmark-models/${k}_${v}.onnx"
    done
  done
)
```

`cargo build --release`, then:

```
./target/release/trustmark-spike roundtrip <image> [Q|P|C|B] [BCH_5|BCH_SUPER]
./target/release/trustmark-spike robust <image> [variant] [version]
./target/release/trustmark-spike probe-clean <image> [variant] [version]
./target/release/trustmark-spike cross <image> [version]
./target/release/trustmark-spike bench <image> [variant] [version] [iters]
./target/release/trustmark-spike bench-clean <image> [variant] [version] [iters]
```

## TM1 findings (2026-12, trustmark crate 0.5.0, M-series Mac)

**Feasible.** Decode succeeds and survives real-world transforms:

| Transform                          | BCH_5 (61 bits) | BCH_SUPER (40 bits) |
|------------------------------------|-----------------|---------------------|
| lossless round-trip                | 0 errors        | 0 errors            |
| JPEG q95/q85/q70/q50               | 0 errors        | 0 errors            |
| resize 75/50/25%                   | 0 errors        | 0 errors            |
| center crop 90%                    | 0 errors        | 0 errors            |
| center crop 75%                    | LOST            | LOST                |
| jpeg q85 + resize 75% (combined)   | 0 errors        | 0 errors            |

Cross-variant isolation is exact: a Q-encoded image is rejected cleanly by
the P, C and B decoders. Detection must therefore try each variant, but a
hit is unambiguous. Payload capacity is version-dependent (BCH_SUPER 40,
BCH_5 61, BCH_4 68, BCH_3 75 data bits); overlong input errors by design.

Performance, 1670×1252 image, variant Q: model load 51 ms; positive decode
p50 53 ms / p95 173 ms; clean rejection p50 29 ms / p95 37 ms — the common
production case (no watermark) is the cheap one.

## Constraints for TM3 integration

1. **Memory is the binding constraint, and it scales with input
   resolution.** One variant at 1670×1252: +133 MB RSS at model load,
   438 MB peak after first decode. The same variant at 24 MP (5010×3756):
   **1007 MB peak** — the input tensor alone is ~225 MB as f32, before
   ort's arenas and image copies. A 1 GiB-file container cap is not a
   memory bound. Detection of large images needs a pre-decode downscale
   cap (legitimate: the watermark survives aggressive resize — 0 bit
   errors at 25% scale — so a ~2 MP detection copy loses nothing) or a
   hard per-job memory bound.
2. **Latency does not scale with resolution** the way memory does:
   43 ms p50 at 24 MP vs 53 ms at 2 MP — the model input is a fixed
   256×256 tensor, so cost is dominated by the resize, not inference.
   Eagerly loading all four variants is not viable in a memory-capped
   container regardless; lazy per-variant load is required.
3. `Trustmark::new` unconditionally loads the **encoder** session too —
   roughly half the model memory is wasted for a detection-only service.
   The crate is MIT; a decode-only constructor is a small fork or upstream
   contribution.
4. Thread count is hardcoded to 8 intra-op threads per session — wrong for
   a small container; needs configurability for the same reason.
5. **Variant F gap**: the C2PA algorithm list contains com.adobe.trustmark.F
   (id 55) but no F models exist on Adobe's CDN and the crate's Variant
   enum is B/C/P/Q only. Detection covers Q/P/C/B; F-declared bindings
   cannot be verified today.
6. Decoder model payload is ~165 MB for all four variants (B/P/Q ≈ 47 MB
   each, C ≈ 22 MB). Vendoring strategy needed — fetch at container image
   build time, pin by sha256.

## TM2 benchmark gate findings (88-probe corpus, 352 decode attempts)

Run with `sh gate.sh` — regenerates the seeded corpus, sweeps all four
decoders, enforces frozen thresholds.

**Detection recall is perfect; extraction is not evidence.** Positive
control: 12/12 watermarked probes detected exactly after JPEG q85.
Latency per decode: C p50 13 ms, P 28 ms, Q 29 ms, B 34 ms — all
variants far inside any reasonable per-job budget. Peak RSS for the full
four-variant sweep: ~660 MB.

**False positives: 17/352 (~4.8%)** — and crucially NOT only on
synthetic stressors: 4 of 17 are crops of real photographs. The decoder
extracts a 100-bit frame from anything and error correction (up to 5
bit flips for BCH_5) sometimes converges on random content. Decode is
version-agnostic (the frame self-describes), so this is inherent to the
algorithm, not a tuning artifact.

### The architectural consequence for TM3/TM4

A decoded bitstring is NEVER standalone evidence of a watermark. The
durability verdict only exists in correlation:

| declaration | decode | verdict |
|---|---|---|
| present | payload matches declared block | watermark verified — strong durable evidence |
| present | no extraction / mismatch | watermark stripped, damaged, or never honestly embedded |
| absent  | extraction | unattributed bits — meaningless without registry resolution (Phase 6) |

The false-positive rate is frozen as a regression baseline (gate fails
if it RISES), not as a target of zero — zero is unattainable with
error-correction-tolerant extraction, by design.
