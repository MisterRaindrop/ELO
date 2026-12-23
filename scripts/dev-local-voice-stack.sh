#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
VOICE_LOG="${TMPDIR:-/tmp}/moshi-livekit-agent.log"
# dev:local-voice runs the "Moshi Hub Local Voice" profile; its agent uses that profile's voiceprint.
export MOSHI_SPEAKER_DIR="${MOSHI_SPEAKER_DIR:-$HOME/Library/Application Support/moshi-hub-local-voice/local-voice}"

cleanup() {
  if [[ -n "${VOICE_PID:-}" ]]; then kill "$VOICE_PID" 2>/dev/null || true; fi
}
trap cleanup EXIT INT TERM

"$ROOT_DIR/scripts/run-local-livekit.sh" >"$VOICE_LOG" 2>&1 &
VOICE_PID="$!"

for _ in {1..80}; do
  if ! kill -0 "$VOICE_PID" 2>/dev/null; then
    echo "LiveKit Agent stopped during startup. See $VOICE_LOG"
    exit 1
  fi
  if nc -z 127.0.0.1 7880 >/dev/null 2>&1; then break; fi
  sleep 0.1
done

cd "$ROOT_DIR"
npm run dev:local-voice
