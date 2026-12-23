#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
swiftc -O scripts/mobile-pairing-qr.swift -o build/mobile-pairing-qr
chmod 755 build/mobile-pairing-qr
