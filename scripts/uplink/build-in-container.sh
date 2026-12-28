#!/bin/sh
set -eu

# rust-lld links Rust's bundled musl crt and libc. ring also needs a C
# compiler and archiver for the target, even during cargo check.
export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
case "$(uname -m)" in
  x86_64)
    export CC_x86_64_unknown_linux_musl=musl-gcc
    export CC_aarch64_unknown_linux_musl=clang AR_aarch64_unknown_linux_musl=llvm-ar
    export CFLAGS_aarch64_unknown_linux_musl=--target=aarch64-linux-musl
    ;;
  aarch64)
    export CC_aarch64_unknown_linux_musl=musl-gcc
    export CC_x86_64_unknown_linux_musl=clang AR_x86_64_unknown_linux_musl=llvm-ar
    # ring provides its own freestanding headers on cross builds. x86
    # intrinsics otherwise pull in the build host's stdlib.h.
    export CFLAGS_x86_64_unknown_linux_musl="--target=x86_64-linux-musl -ffreestanding -nostdlibinc -DRING_CORE_NOSTDLIBINC"
    ;;
  *) echo "Unsupported Uplink builder architecture" >&2; exit 1 ;;
esac

# Keep both layers independent of the checkout, Git timestamp and build clock.
export SOURCE_DATE_EPOCH=0 LC_ALL=C
build_one() (
  target=$1
  arch=$2
  if [ -d "/tmp/target-$arch" ]; then
    export CARGO_TARGET_DIR="/tmp/target-$arch"
  fi
  cargo build --locked --release --package elo-uplink --bin elo-uplink --target "$target"
  dir="$CARGO_TARGET_DIR/$target/release"
  readelf -l -d "$dir/elo-uplink" > "$dir/elf-info"
  if grep -Eq 'INTERP|NEEDED' "$dir/elf-info"; then
    echo "Expected a static elo-uplink for $target" >&2
    exit 1
  fi
  tar --format=ustar --mtime="@$SOURCE_DATE_EPOCH" --owner=0 --group=0 --numeric-owner \
    --mode=0755 -cf "$dir/elo-uplink.tar" -C "$dir" elo-uplink
  gzip -n -9 -c "$dir/elo-uplink.tar" > "/out/elo-uplink-linux-$arch.tar.gz"
)
cargo fetch --locked --target x86_64-unknown-linux-musl --target aarch64-unknown-linux-musl
cpus=$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)
export CARGO_BUILD_JOBS=$(( (cpus + 1) / 2 ))
build_one x86_64-unknown-linux-musl x64 &
pid1=$!
build_one aarch64-unknown-linux-musl arm64 &
pid2=$!
status=0
wait "$pid1" || status=$?
wait "$pid2" || status=$?
exit "$status"
