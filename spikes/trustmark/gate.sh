#!/bin/sh
# TM2 benchmark gate — go/no-go measurements for the TM3 integration decision.
# Regenerates the corpus deterministically (seeded), runs the full sweep,
# and checks the frozen thresholds. Not part of the main test chain: the
# sweep peaks near 1 GB RSS and takes minutes. Run before touching the
# detection integration:
#
#   sh spikes/trustmark/gate.sh
#
set -e
cd "$(dirname "$0")"

python3 gen-corpus.py >/dev/null
cargo build --release 2>/dev/null
# Private unique report path per run: a predictable /tmp name is a symlink
# target for other local users and collides across concurrent runs.
REPORT=$(mktemp -t tm-gate-report)
trap 'rm -f "$REPORT"' EXIT
./target/release/trustmark-spike corpus corpus BCH_5 2>/dev/null | sed -n '/{/,$p' > "$REPORT"

python3 - "$REPORT" <<'PYEOF'
import json, sys
d = json.load(open(sys.argv[1]))

failures = []

# Gate 0 — corpus completeness. Every threshold below assumes the full
# measurement grid: 88 corpus probes across all four variants, 88 probes per
# variant row. gen-corpus.py now fails loudly on conversion errors, but a
# partial pre-existing corpus would still slip through — refuse to judge one.
if d.get('corpus_probes') != 88:
    failures.append(f"corpus incomplete: {d.get('corpus_probes')} probes, expected 88 — measurements are not comparable to the baseline")
pv = d.get('per_variant', {})
if len(pv) != 4:
    failures.append(f"variant rows incomplete: {len(pv)}/4 present")
for v, r in sorted(pv.items()):
    if r.get('probes') != 88:
        failures.append(f"variant {v}: {r.get('probes')} probes, expected 88")

# Gate 1 — detection recall on positives must be perfect. Any miss means
# the decode pipeline regressed (or robustness claims no longer hold).
# attempted counts controls at selection time, so a preparation failure
# shows up here as a miss rather than shrinking the denominator.
pc = d['positive_control']
if pc['attempted'] != 12 or pc['detected_exact'] != 12:
    failures.append(f"positive control: {pc['detected_exact']}/{pc['attempted']} detected — must be 12/12")

# Gate 2 — false-positive regression guard. The baseline measured at TM2
# (trustmark 0.5.0) is 17/352 decode attempts (~4.8%): watermark extraction
# is error-correction-tolerant and random content sometimes converges.
# This is inherent to the algorithm — detection can never be standalone
# evidence — but a RISE means the models or harness regressed.
fp = d['false_positive_count']
if fp > 17:
    failures.append(f"false positives {fp}/352 — above frozen baseline 17 (a rise signals regression)")

# Gate 3 — latency bounds (M-series reference; scale headroom ~2x for x86 containers).
for v, r in sorted(d['per_variant'].items()):
    if r['p95_ms'] / 10 > 250:
        failures.append(f"variant {v}: p95 {r['p95_ms']/10:.0f}ms exceeds 250ms bound")

print(json.dumps({
    'false_positives': fp,
    'positive_control': pc,
    'peak_rss_mb': d['peak_rss_mb'],
    'gate': 'PASS' if not failures else 'FAIL',
    'failures': failures,
}, indent=1))
sys.exit(1 if failures else 0)
PYEOF
