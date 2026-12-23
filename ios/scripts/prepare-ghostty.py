#!/usr/bin/env python3
"""Install the exact Ghostty binary validated in the Dev2 device trial."""
import argparse
import hashlib
from pathlib import Path
import shutil
import tempfile
import urllib.request
import zipfile

URL = "https://github.com/Lakr233/libghostty-spm/releases/download/upstream.1e9e14af5df1-3/GhosttyKit.xcframework.zip"
SHA256 = "0bf7e5e13f8e42ffca040a6cef7e985fc30bcaa81ff513bd2a93eb097398c6d8"
ROOT = Path(__file__).resolve().parents[1]
TARGET = ROOT / "Packages/Ghostty/BinaryTarget/GhosttyKit.xcframework"


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def inventory(root):
    return {str(p.relative_to(root)): digest(p) for p in root.rglob("*") if p.is_file()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", type=Path, help="Use a previously downloaded release zip")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="moshi-ghostty-") as temp:
        temporary = Path(temp)
        archive = args.archive
        if archive is None:
            archive = temporary / "GhosttyKit.xcframework.zip"
            with urllib.request.urlopen(URL, timeout=120) as source, archive.open("wb") as output:
                shutil.copyfileobj(source, output)
        if digest(archive) != SHA256:
            raise SystemExit("Ghostty checksum mismatch; dependency left unchanged.")
        extracted = temporary / "extracted"
        with zipfile.ZipFile(archive) as bundle:
            for item in bundle.infolist():
                name = Path(item.filename)
                if name.is_absolute() or ".." in name.parts:
                    raise SystemExit("Unsafe archive entry; dependency left unchanged.")
            bundle.extractall(extracted)
        framework = extracted / "GhosttyKit.xcframework"
        if not (framework / "Info.plist").is_file():
            raise SystemExit("Release archive does not contain the expected framework.")
        if TARGET.exists():
            if inventory(TARGET) != inventory(framework):
                raise SystemExit("Existing framework differs. Move it aside before preparing this pinned version.")
            print("Ghostty framework verified; already installed.")
        else:
            TARGET.parent.mkdir(parents=True, exist_ok=True)
            shutil.copytree(framework, TARGET)
            print("Pinned Ghostty framework installed.")


if __name__ == "__main__":
    main()
