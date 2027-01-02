#!/usr/bin/env python3
"""Install the exact Ghostty binary validated in the Dev2 device trial."""
import argparse
import hashlib
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import zipfile

URL = "https://github.com/Lakr233/libghostty-spm/releases/download/upstream.1e9e14af5df1-3/GhosttyKit.xcframework.zip"
SHA256 = "0bf7e5e13f8e42ffca040a6cef7e985fc30bcaa81ff513bd2a93eb097398c6d8"
ROOT = Path(__file__).resolve().parents[1]
TARGET = ROOT / "Packages/Ghostty/BinaryTarget/GhosttyKit.xcframework"
# What this script installed, so that it need not download again to compare.
INSTALLED = TARGET.parent / ".installed"
# Kept when a download breaks off. The next run goes on from there.
PARTIAL = TARGET.parent / f".{SHA256[:16]}.zip.part"


def download(target, attempts=20):
    """A connection can crawl for a quarter of an hour while a new one is fast, so give up on slow ones and resume."""
    for attempt in range(attempts):
        if target.exists() and digest(target) == SHA256:
            return
        # The last attempts take any speed, for a network that is just slow.
        pace = ["--speed-limit", "100000", "--speed-time", "20"] if attempt < attempts - 2 else []
        result = subprocess.run(["curl", "--fail", "--location", "--silent", "--show-error", "--connect-timeout", "30", *pace,
                                 "--continue-at", "-", "--output", str(target), "--write-out", "%{http_code}", URL],
                                stdout=subprocess.PIPE, text=True)
        if result.returncode == 0:
            return
        if result.stdout == "416":  # There is nothing after what we have, and it is not the file.
            target.unlink(missing_ok=True)
        time.sleep(1)
    raise SystemExit("Ghostty could not be downloaded; dependency left unchanged.")


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def inventory(root):
    return {str(p.relative_to(root)): digest(p) for p in root.rglob("*") if p.is_file()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", type=Path, help="Use a previously downloaded release zip")
    args = parser.parse_args()
    version = INSTALLED.read_text() if TARGET.exists() and INSTALLED.exists() else None
    if version == SHA256 and args.archive is None:
        print("Ghostty framework already installed.")
        return
    with tempfile.TemporaryDirectory(prefix="moshi-ghostty-") as temp:
        temporary = Path(temp)
        archive = args.archive
        if archive is None:
            archive = PARTIAL
            archive.parent.mkdir(parents=True, exist_ok=True)
            download(archive)
        if digest(archive) != SHA256:
            PARTIAL.unlink(missing_ok=True)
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
        if version not in (None, SHA256):
            shutil.rmtree(TARGET)
        if TARGET.exists():
            if inventory(TARGET) != inventory(framework):
                raise SystemExit("Existing framework differs. Move it aside before preparing this pinned version.")
            print("Ghostty framework verified; already installed.")
        else:
            TARGET.parent.mkdir(parents=True, exist_ok=True)
            shutil.copytree(framework, TARGET)
            print("Pinned Ghostty framework installed.")
        INSTALLED.write_text(SHA256)
        for left in TARGET.parent.glob(".*.zip.part"):
            left.unlink()


if __name__ == "__main__":
    main()
