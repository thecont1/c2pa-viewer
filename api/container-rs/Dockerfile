# Rust job container — replaces api/container (node + c2pa-node).
# Multi-stage: build the static-ish binary, run it on a slim Debian base.
FROM rust:1-bookworm AS build
WORKDIR /src
# c2pa's default features use openssl for some signing paths.
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev && rm -rf /var/lib/apt/lists/*
COPY api/container-rs/Cargo.toml api/container-rs/Cargo.lock ./
COPY api/container-rs/src ./src
COPY api/container-rs/vendor ./vendor
# TrustMark decoder models (TM3): pinned sha256, serial fetch — parallel curl
# truncates these CDN responses. Decoders only; a verifier never encodes.
RUN mkdir -p /models && cd /models && \
    for spec in \
      "decoder_Q.onnx ee3268f057c9dabef680e169302f5973d0589feea86189ed229a896cc3aa88df" \
      "decoder_P.onnx be6d7c33f8a7b376f179e75f3f7c58ff816a9ac7bb6d37fd0a729a635f624c35" \
      "decoder_C.onnx 3d92f4a278bcf87ac7dc40248c36ae664fe5fdedfd19ca265f7ca730b271100a" \
      "decoder_B.onnx d0e25bb6925f1b92c321996cf4ec4961f38de711099b9a289000db4fcd51aa8d" \
    ; do \
      set -- $spec; \
      curl -fsSL -o "$1" "https://cai-watermark.adobe.net/watermarking/trustmark-models/$1" && \
      echo "$2  $1" | sha256sum -c - || exit 1; \
    done
RUN cargo build --release --locked && strip target/release/c2pa-verify-container

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libssl3 && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/release/c2pa-verify-container /usr/local/bin/c2pa-verify-container
COPY --from=build /models /models
ENV TRUSTMARK_MODELS_DIR=/models
EXPOSE 8080
# The server listens on 8080 and writes temporary files under /tmp only —
# no root needed at runtime.
USER nobody
CMD ["c2pa-verify-container"]
