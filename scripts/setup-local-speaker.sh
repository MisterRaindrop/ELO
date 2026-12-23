#!/usr/bin/env bash
# The optional WeSpeaker CN-Celeb weights are downloaded on demand by the user.
# ELO does not redistribute the weights. See the upstream model and dataset terms below.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
MODEL_DIR="${MOSHI_SPEAKER_DIR:-$HOME/Library/Application Support/moshi-hub-dev/local-voice}/models"
MODEL="$MODEL_DIR/wespeaker_zh_cnceleb_resnet34.onnx"
OLD_MODEL="$ROOT_DIR/services/livekit-voice/models/wespeaker_zh_cnceleb_resnet34.onnx"
EXPECTED_SHA256="f86cd6c509f331f0e20b07bd48d1b2eb7de54202643401c4e84695ac861a0e5a"
URL="https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/wespeaker_zh_cnceleb_resnet34.onnx"

cat <<'EOF'
ELO does not redistribute the optional WeSpeaker CN-Celeb ResNet34 weights. Running this setup downloads them on demand if a verified local copy is unavailable.
WeSpeaker's model card lists Apache-2.0. Its pretrained model guide also refers users to the training dataset's license. CN-Celeb limits dataset use to non-commercial purposes.
Model card: https://huggingface.co/Wespeaker/wespeaker-cnceleb-resnet34
WeSpeaker pretrained model terms: https://github.com/wenet-e2e/wespeaker/blob/master/docs/pretrained.md#model-license
CN-Celeb dataset terms: https://www.cnceleb.org/#download
EOF

mkdir -p "$MODEL_DIR"
if [[ -f "$MODEL" ]] && [[ "$(shasum -a 256 "$MODEL" | cut -d ' ' -f 1)" == "$EXPECTED_SHA256" ]]; then
  echo "本地声纹模型已就绪。"
  exit 0
fi

if [[ -f "$OLD_MODEL" ]] && [[ "$(shasum -a 256 "$OLD_MODEL" | cut -d ' ' -f 1)" == "$EXPECTED_SHA256" ]]; then
  cp "$OLD_MODEL" "$MODEL"
  echo "已迁移本地声纹模型。"
  exit 0
fi

TEMP_MODEL="$(mktemp "$MODEL_DIR/.speaker-download.XXXXXX")"
trap 'rm -f "$TEMP_MODEL"' EXIT
curl -fL --retry 4 --retry-all-errors --connect-timeout 15 -o "$TEMP_MODEL" "$URL"
ACTUAL_SHA256="$(shasum -a 256 "$TEMP_MODEL" | cut -d ' ' -f 1)"
if [[ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]]; then
  echo "声纹模型校验失败。" >&2
  exit 1
fi
mv "$TEMP_MODEL" "$MODEL"
echo "本地声纹模型已就绪。"
