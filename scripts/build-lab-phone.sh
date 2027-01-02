#!/usr/bin/env bash
# Builds the iPhone app and its UI tests for the test lab, also in a fresh clone.
set -euo pipefail
cd "$(dirname "$0")/.."

# XcodeGen writes this file next to the project, and gives the project new random ids each time.
# Generate elsewhere, so that the project in git stays as it is.
if [[ ! -f ios/.signing.xcconfig ]]; then
  mkdir -p .lab/xcodegen
  xcodegen generate --quiet --spec ios/project.yml --project .lab/xcodegen
  cp .lab/xcodegen/.signing.xcconfig ios/.signing.xcconfig
fi
[[ -d ios/Packages/Ghostty/BinaryTarget/GhosttyKit.xcframework ]] || python3 ios/scripts/prepare-ghostty.py

xcodebuild build-for-testing -quiet -project ios/Moshi.xcodeproj -scheme Moshi \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath .lab/ios ARCHS=arm64 ONLY_ACTIVE_ARCH=YES
