"""Repair the macOS sherpa-onnx wheel's missing ONNX Runtime library link."""

from __future__ import annotations

import os
import sysconfig
from pathlib import Path


def main() -> None:
    packages = Path(sysconfig.get_paths()["purelib"])
    sherpa_lib = packages / "sherpa_onnx/lib"
    runtime_lib = packages / "onnxruntime/capi"
    if not sherpa_lib.is_dir() or not runtime_lib.is_dir():
        return
    for source in runtime_lib.glob("libonnxruntime.*.dylib"):
        target = sherpa_lib / source.name
        if not target.exists():
            target.symlink_to(Path(os.path.relpath(source, sherpa_lib)))


if __name__ == "__main__":
    main()
