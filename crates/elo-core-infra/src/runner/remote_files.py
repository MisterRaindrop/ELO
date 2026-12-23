"""Read-only remote filesystem operations, called over SSH with positional argv."""
import collections
import json
import os
import stat
import sys


def metadata(info):
    return {
        "size": info.st_size,
        "mtimeMs": info.st_mtime_ns // 1_000_000,
        "inode": info.st_ino,
    }


def listing(directory, recursive, since, limit):
    entries = []
    pending = collections.deque([directory])
    while pending:
        current = pending.popleft()
        try:
            names = sorted(os.listdir(current))
        except OSError:
            continue
        for name in names:
            path = os.path.join(current, name)
            # The Rust path contract uses UTF-8.
            try:
                path.encode("utf-8")
                info = os.lstat(path)
            except (OSError, UnicodeError):
                continue
            is_dir = stat.S_ISDIR(info.st_mode)
            if not is_dir and not stat.S_ISREG(info.st_mode):
                continue
            if not is_dir and since is not None and metadata(info)["mtimeMs"] <= since:
                continue
            if len(entries) >= limit:
                return {"entries": entries, "truncated": True}
            entries.append(dict(metadata(info), path=path, isDir=is_dir))
            if is_dir and recursive:
                pending.append(path)
    return {"entries": entries, "truncated": False}


def read(path, offset, limit):
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0))
    with os.fdopen(fd, "rb") as file:
        info = os.fstat(file.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("Expected a regular file")
        data = b""
        if offset < info.st_size:
            file.seek(offset)
            data = file.read(min(limit, info.st_size - offset))
        sys.stdout.buffer.write(json.dumps(metadata(info)).encode("ascii") + b"\n")
        sys.stdout.buffer.write(data)


operation, path = sys.argv[1:3]
if path == "~" or path.startswith("~/"):
    path = os.path.expanduser(path)
if operation == "list":
    recursive, since, limit = sys.argv[3:6]
    print(json.dumps(listing(path, recursive == "1", int(since) if since else None, int(limit))))
elif operation == "read":
    read(path, int(sys.argv[3]), int(sys.argv[4]))
else:
    raise ValueError("Unknown file operation")
