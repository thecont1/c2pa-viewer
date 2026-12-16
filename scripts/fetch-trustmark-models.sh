#!/bin/sh
# Fetch TrustMark decoder models into api/container-rs/models/ with sha256
# verification. The pins were captured from Adobe's CDN after byte-verifying
# successful decode round-trips (TM1) — do not update them without re-running
# the TM2 benchmark gate. Detection needs only the decoders; the encoders are
# never shipped. Serial fetch only — parallel curl truncates these responses.
set -e
DIR="$(cd "$(dirname "$0")/../api/container-rs" && pwd)/models"
mkdir -p "$DIR"
BASE="https://cai-watermark.adobe.net/watermarking/trustmark-models"

fetch() {
  name="$1"; want="$2"
  out="$DIR/$name"
  if [ -f "$out" ] && [ "$(shasum -a 256 "$out" | awk '{print $1}')" = "$want" ]; then
    echo "$name: present, sha256 verified"
    return
  fi
  echo "$name: fetching…"
  curl -s -m 600 -o "$out.tmp" "$BASE/$name"
  got=$(shasum -a 256 "$out.tmp" | awk '{print $1}')
  if [ "$got" != "$want" ]; then
    echo "$name: SHA256 MISMATCH got $got want $want — refusing" >&2
    rm -f "$out.tmp"
    exit 1
  fi
  mv "$out.tmp" "$out"
  echo "$name: ok"
}

fetch decoder_Q.onnx ee3268f057c9dabef680e169302f5973d0589feea86189ed229a896cc3aa88df
fetch decoder_P.onnx be6d7c33f8a7b376f179e75f3f7c58ff816a9ac7bb6d37fd0a729a635f624c35
fetch decoder_C.onnx 3d92f4a278bcf87ac7dc40248c36ae664fe5fdedfd19ca265f7ca730b271100a
fetch decoder_B.onnx d0e25bb6925f1b92c321996cf4ec4961f38de711099b9a289000db4fcd51aa8d
