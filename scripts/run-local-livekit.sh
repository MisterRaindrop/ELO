#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
AGENT_DIR="$ROOT_DIR/services/livekit-voice"
# The voiceprint of the app this agent serves: `npm run dev` by default (dev:local-voice:stack
# passes its own profile). The release build keeps its own under moshi-hub/local-voice.
SPEAKER_DIR="${MOSHI_SPEAKER_DIR:-$HOME/Library/Application Support/moshi-hub-dev/local-voice}"
export MOSHI_SPEAKER_DIR="$SPEAKER_DIR"
export MOSHI_SPEAKER_PROFILE="${MOSHI_SPEAKER_PROFILE:-$SPEAKER_DIR/speaker-data/profile.json}"
export MOSHI_SPEAKER_MODEL="${MOSHI_SPEAKER_MODEL:-$SPEAKER_DIR/models/wespeaker_zh_cnceleb_resnet34.onnx}"
PYTHON="$AGENT_DIR/.venv/bin/python"
SERVER_LOG="${TMPDIR:-/tmp}/moshi-livekit-server.log"
SERVER_CONFIG="$AGENT_DIR/livekit.local.yaml"

if ! command -v livekit-server >/dev/null 2>&1; then
  echo "livekit-server is not installed. Run: brew install livekit"
  exit 1
fi
if [[ ! -x "$PYTHON" ]]; then
  echo "LiveKit Agent environment is missing. Run: cd services/livekit-voice && uv sync --python 3.10"
  exit 1
fi

mkdir -p "$SPEAKER_DIR/speaker-data"
if [[ ! -f "$SPEAKER_DIR/speaker-data/profile.json" && -f "$AGENT_DIR/speaker-data/profile.json" ]]; then
  cp -p "$AGENT_DIR/speaker-data/profile.json" "$SPEAKER_DIR/speaker-data/profile.json"
fi
if [[ -f "$AGENT_DIR/models/wespeaker_zh_cnceleb_resnet34.onnx" ]]; then
  bash "$ROOT_DIR/scripts/setup-local-speaker.sh"
fi

export LIVEKIT_URL="${LIVEKIT_URL:-ws://127.0.0.1:7880}"
if [[ -z "${LIVEKIT_API_KEY:-}" ]]; then
  LIVEKIT_API_KEY="moshi_dev_$(openssl rand -hex 12)"
  export LIVEKIT_API_KEY
fi
if [[ -z "${LIVEKIT_API_SECRET:-}" ]]; then
  LIVEKIT_API_SECRET="$(openssl rand -hex 32)"
  export LIVEKIT_API_SECRET
fi
export LIVEKIT_KEYS="${LIVEKIT_API_KEY}: ${LIVEKIT_API_SECRET}"
export MOSHI_QWEN_URL="${MOSHI_QWEN_URL:-http://127.0.0.1:8768}"
export HF_HOME="${HF_HOME:-$AGENT_DIR/hf-cache}"
export HF_HUB_OFFLINE="${HF_HUB_OFFLINE:-1}"
export TRANSFORMERS_OFFLINE="${TRANSFORMERS_OFFLINE:-1}"
export NO_PROXY="127.0.0.1,localhost,${NO_PROXY:-}"
export no_proxy="$NO_PROXY"
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy

SERVER_PID=""
cleanup() {
  if [[ -n "$SERVER_PID" ]]; then kill "$SERVER_PID" 2>/dev/null || true; fi
}
trap cleanup EXIT INT TERM

if ! nc -z 127.0.0.1 7880 >/dev/null 2>&1; then
  livekit-server --config "$SERVER_CONFIG" >"$SERVER_LOG" 2>&1 &
  SERVER_PID="$!"
  for _ in {1..50}; do
    if nc -z 127.0.0.1 7880 >/dev/null 2>&1; then break; fi
    sleep 0.1
  done
fi

if ! nc -z 127.0.0.1 7880 >/dev/null 2>&1; then
  echo "LiveKit server failed to start. See $SERVER_LOG"
  exit 1
fi

cd "$AGENT_DIR"
"$PYTHON" prepare_native.py
exec "$PYTHON" agent.py dev
