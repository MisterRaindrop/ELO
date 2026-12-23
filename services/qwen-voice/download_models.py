"""Download the two local Qwen voice models before marking installation ready."""

import os
import re
from pathlib import Path
from tempfile import NamedTemporaryFile

from huggingface_hub import snapshot_download


# Pin the two repositories independently. To change a deployment's model,
# set its revision override to a full commit SHA from the corresponding repo.
MODELS = (
    ("mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-4bit",
     "MOSHI_QWEN_CUSTOM_VOICE_REVISION", "f35faf19b0cc2160865af64ecf0f22f83d335135"),
    ("mlx-community/Qwen3-TTS-12Hz-1.7B-Base-4bit",
     "MOSHI_QWEN_BASE_REVISION", "37e955a1deb861c088ae5f3a67043185f3d1a60c"),
)


def pin_offline_ref(snapshot, revision):
    # mlx-audio opens a repo ID in offline mode, so it resolves the local main
    # ref. A SHA download doesn't populate that ref. Publish the alias only
    # after the entire snapshot has downloaded to the app's managed cache.
    snapshot = Path(snapshot)
    if snapshot.name != revision or snapshot.parent.name != "snapshots":
        raise RuntimeError("Unexpected Hugging Face snapshot directory")
    refs = snapshot.parent.parent / "refs"
    refs.mkdir(exist_ok=True)
    with NamedTemporaryFile(mode="w", dir=refs, delete=False) as ref:
        temporary_ref = Path(ref.name)
        try:
            ref.write(revision)
            ref.close()
            temporary_ref.replace(refs / "main")
        finally:
            temporary_ref.unlink(missing_ok=True)


def main():
    if not os.environ.get("HF_HOME"):
        raise RuntimeError("HF_HOME must point to the Moshi Hub managed cache")
    revisions = []
    for model, variable, default in MODELS:
        revision = os.environ.get(variable, default)
        if not re.fullmatch(r"[0-9a-f]{40}", revision):
            raise RuntimeError(f"{variable} must be a full lowercase Hugging Face commit SHA")
        revisions.append((model, revision))

    cache_dir = Path(os.environ["HF_HOME"]) / "hub"
    for index, (model, revision) in enumerate(revisions, 1):
        print(f"MODEL {index}/{len(MODELS)} {model}@{revision}", flush=True)
        snapshot = snapshot_download(
            repo_id=model, revision=revision, cache_dir=cache_dir, local_files_only=False
        )
        pin_offline_ref(snapshot, revision)
        print(f"READY {index}/{len(MODELS)} {model}", flush=True)


if __name__ == "__main__":
    main()
