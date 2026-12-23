# build-uplink.mjs supplies the workspace's pinned Rust version.
ARG RUST_VERSION=1.100.1
FROM rust:${RUST_VERSION}-bookworm

RUN apt-get update \
    && apt-get install -y --no-install-recommends musl-tools clang llvm binutils tar gzip ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl

WORKDIR /src
COPY build-in-container.sh /usr/local/bin/build-uplink
ENV CARGO_HOME=/tmp/cargo CARGO_TARGET_DIR=/tmp/target
ENTRYPOINT ["sh", "/usr/local/bin/build-uplink"]
