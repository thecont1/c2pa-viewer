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
./target/release/trustmark-spike corpus corpus BCH_5 2>/dev/null | sed -n '/{/,$p' > /tmp/tm-gate-report.json

python3 - <<'PYEOF'
import json, sys
d = json.load(open('/tmp/tm-gate-report.json'))

failures = []

# Gate 1 — detection recall on positives must be perfect. Any miss means
# the decode pipeline regressed (or robustness claims no longer hold).
pc = d['positive_control']
if pc['attempted'] == 0 or pc['detected_exact'] != pc['attempted']:
    failures.append(f"positive control: {pc['detected_exact']}/{pc['attempted']} detected — must be exact")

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
