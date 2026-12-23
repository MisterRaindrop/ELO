#!/bin/bash

set -euo pipefail

project_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source_svg="$project_dir/build/icon.svg"
iconset_dir="$project_dir/build/icon.iconset"
output_icns="$project_dir/build/icon.icns"

if [[ ! -f "$source_svg" ]]; then
  echo "Missing icon source: $source_svg" >&2
  exit 1
fi

rm -rf "$iconset_dir"
mkdir -p "$iconset_dir"

render_icon() {
  local pixels="$1"
  local output="$2"
  sips -s format png -z "$pixels" "$pixels" "$source_svg" --out "$output" >/dev/null
}

render_icon 16 "$iconset_dir/icon_16x16.png"
render_icon 32 "$iconset_dir/icon_16x16@2x.png"
render_icon 32 "$iconset_dir/icon_32x32.png"
render_icon 64 "$iconset_dir/icon_32x32@2x.png"
render_icon 128 "$iconset_dir/icon_128x128.png"
render_icon 256 "$iconset_dir/icon_128x128@2x.png"
render_icon 256 "$iconset_dir/icon_256x256.png"
render_icon 512 "$iconset_dir/icon_256x256@2x.png"
render_icon 512 "$iconset_dir/icon_512x512.png"
render_icon 1024 "$iconset_dir/icon_512x512@2x.png"

iconutil -c icns "$iconset_dir" -o "$output_icns"
rm -rf "$iconset_dir"

echo "Created $output_icns"
