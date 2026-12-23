#!/usr/bin/env python3
"""Pin and verify Expo's Apache-2.0 native simulator adapter; no npm scripts."""
import base64
import hashlib
import io
import json
import pathlib
import shutil
import sys
import tarfile
import urllib.request

version = "0.10.2"
url = f"https://registry.npmjs.org/@expo/serve-sim/-/serve-sim-{version}.tgz"
integrity = "JjymGleV+im4Ml80OBwTdQITVYRyAnO8dK6imjmn5NBqKReBxKfoU7zdebyJ1vYJ0jz1sMJKI6R3B0Gq9C7NUQ=="
root = pathlib.Path(__file__).resolve().parents[1] / "build" / "simulator-preview"
mode = sys.argv[1] if len(sys.argv) > 1 else None
manifest_path = root / "files.sha256.json"
if mode in ("--verify", "--ensure") and manifest_path.is_file():
    manifest = json.loads(manifest_path.read_text())
else:
    manifest = None
if mode == "--verify" or (mode == "--ensure" and manifest and all((root / name).is_file() for name in manifest)):
    assert manifest, "Preview manifest is missing; run prepare:simulator"
    for name, digest in manifest.items():
        assert hashlib.sha256((root / name).read_bytes()).hexdigest() == digest, f"Changed preview component: {name}"
    assert (root / "mobile-simulator-helper.cjs").read_bytes() == pathlib.Path(__file__).with_name("mobile-simulator-helper.cjs").read_bytes(), "Preview helper is stale; run prepare:simulator again"
    print("Simulator component and helper verified")
    sys.exit(0)
data = pathlib.Path(mode).read_bytes() if mode and mode != "--ensure" else urllib.request.urlopen(url, timeout=180).read()
assert base64.b64encode(hashlib.sha512(data).digest()).decode() == integrity, "serve-sim integrity mismatch"
root.mkdir(parents=True, exist_ok=True)
with tarfile.open(fileobj=io.BytesIO(data)) as archive:
    for entry in archive.getmembers():
        path = pathlib.PurePosixPath(entry.name)
        assert not path.is_absolute() and ".." not in path.parts
        relative = pathlib.PurePosixPath(*path.parts[1:])
        if str(relative) in ("LICENSE", "NOTICE") or str(relative).startswith(("dist/native/", "dist/bin/")):
            if entry.isfile():
                destination = root / relative
                destination.parent.mkdir(parents=True, exist_ok=True)
                destination.write_bytes(archive.extractfile(entry).read())
                destination.chmod(entry.mode & 0o755)
            elif entry.issym():
                target = pathlib.PurePosixPath(entry.linkname)
                assert not target.is_absolute() and ".." not in target.parts
                destination = root / relative
                destination.parent.mkdir(parents=True, exist_ok=True)
                if not destination.exists(): destination.symlink_to(entry.linkname)
shutil.copy2(pathlib.Path(__file__).with_name("mobile-simulator-helper.cjs"), root / "mobile-simulator-helper.cjs")
(root / "PROVENANCE.txt").write_text(f"Expo serve-sim {version}\n{url}\nsha512-{integrity}\nApache-2.0; LICENSE and NOTICE retained.\n")
manifest_path.write_text(json.dumps({
    str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest()
    for p in sorted(root.rglob("*")) if p.is_file() and p.name != "files.sha256.json"
}, indent=2) + "\n")
print(f"Verified simulator adapter prepared at {root}")
