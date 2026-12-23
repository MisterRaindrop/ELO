"""Fetch everything the agent loads at call time, so it can then run with HF_HUB_OFFLINE=1.

Moshi Hub runs this once from its local-voice deploy step. HF_HOME decides where the files go.
"""

from __future__ import annotations

import os
import re
from functools import lru_cache
from pathlib import Path

from huggingface_hub import snapshot_download

DEFAULT_WHISPER_MODEL = "mlx-community/whisper-large-v3-turbo"
# https://huggingface.co/mlx-community/whisper-large-v3-turbo/tree/ed1ebfc04f2b537b24133b8e09d361ee4388eab7
DEFAULT_WHISPER_REVISION = "ed1ebfc04f2b537b24133b8e09d361ee4388eab7"


def configured_whisper_model() -> str:
    return os.getenv("MOSHI_WHISPER_MODEL", DEFAULT_WHISPER_MODEL)


@lru_cache(maxsize=8)
def resolve_whisper_model(model: str, *, download: bool = False) -> str:
    snapshot = Path(model)
    if not snapshot.is_absolute():
        revision = os.getenv("MOSHI_WHISPER_REVISION") if model == configured_whisper_model() else None
        if revision is None and model == DEFAULT_WHISPER_MODEL:
            revision = DEFAULT_WHISPER_REVISION
        if revision is not None and not re.fullmatch(r"[0-9a-f]{40}", revision):
            raise ValueError("MOSHI_WHISPER_REVISION must be a full lowercase Hugging Face commit SHA")
        if download:
            if revision is None:
                raise ValueError("Set MOSHI_WHISPER_REVISION to download a custom Whisper repository")
            print(f"Downloading {model}@{revision}", flush=True)
        # Passing the snapshot path keeps MLX Whisper from resolving the repo itself.
        snapshot = Path(snapshot_download(repo_id=model, revision=revision, local_files_only=not download))
        if revision is not None and snapshot.name != revision:
            raise RuntimeError(f"Unexpected Whisper snapshot for {model}@{revision}")
    if not (snapshot / "config.json").is_file() or not any(
        (snapshot / name).is_file() for name in ("weights.npz", "weights.safetensors")
    ):
        raise RuntimeError(f"Incomplete MLX Whisper snapshot for {model}")
    return str(snapshot)


def main() -> None:
    from dotenv import load_dotenv

    load_dotenv(".env.local")
    resolve_whisper_model(configured_whisper_model(), download=True)
    # Plugins the agent imports (Silero ships its model inside the wheel) fetch their own files.
    from livekit.agents import Plugin

    import agent  # noqa: F401 - registers the plugins the agent uses

    for plugin in Plugin.registered_plugins:
        print(f"Preparing {plugin.package}", flush=True)
        plugin.download_files()
    print("Models ready", flush=True)


if __name__ == "__main__":
    main()
