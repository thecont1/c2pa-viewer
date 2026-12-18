#!/usr/bin/env bash
# fetch-models.sh — download the TrustMark decoder ONNX models with pinned
# sha256 verification. The models are large (~165 MB total) and deliberately
# not committed to git; every environment that runs the container — dev
# machines, CI, the Docker build — needs them provisioned this way.
#
# Decoders only: a verifier never encodes. Serial fetch — parallel curl
# truncates these CDN responses.
#
# Usage: fetch-models.sh [target-dir]   (default: <repo>/api/container-rs/models)
set -euo pipefail

TARGET="${1:-$(cd "$(dirname "$0")/.." && pwd)/models}"
BASE_URL="https://cai-watermark.adobe.net/watermarking/trustmark-models"

mkdir -p "$TARGET"
cd "$TARGET"

for spec in \
  "decoder_Q.onnx ee3268f057c9dabef680e169302f5973d0589feea86189ed229a896cc3aa88df" \
  "decoder_P.onnx be6d7c33f8a7b376f179e75f3f7c58ff816a9ac7bb6d37fd0a729a635f624c35" \
  "decoder_C.onnx 3d92f4a278bcf87ac7dc40248c36ae664fe5fdedfd19ca265f7ca730b271100a" \
  "decoder_B.onnx d0e25bb6925f1b92c321996cf4ec4961f38de711099b9a289000db4fcd51aa8d" \
; do
  set -- $spec
  if [ -f "$1" ] && echo "$2  $1" | shasum -a 256 -c - >/dev/null 2>&1; then
    echo "$1 already present and valid — skipping"
    continue
  fi
  echo "fetching $1…"
  curl -fsSL -o "$1" "$BASE_URL/$1"
  echo "$2  $1" | shasum -a 256 -c -
done
