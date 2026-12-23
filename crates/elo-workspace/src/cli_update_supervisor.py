"""One-shot argv supervisor for RemoteCommandRunnerApi."""
import contextlib
import json
import os
import re
import selectors
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time

PROGRAMS = {
    "claude": ["update"], "codex": ["update"], "opencode": ["upgrade"],
    "opencode2": ["upgrade"], "gemini": ["update"], "cursor-agent": ["update"],
    "kimi": ["update", "--yes"], "qwen": ["update"], "copilot": ["update"],
    "grok": ["update"], "codebuddy": ["update"],
}
VERSION = re.compile(
    r"(?<![\w.-])[vV]?([0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?"
    r"(?:\+[a-zA-Z0-9.-]+)?)(?![\w+-]|\.\w)"
)
WHOLE = re.compile(
    r"([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?"
)
ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
CURSOR_HASH = re.compile(r"-(?:[0-9]{2}-[0-9]{2}-[0-9]{2}-)?[0-9a-f]{7,40}$", re.I)
CAPTURE = 65536
STOPPED = False


class Failure(Exception):
    pass


def stop(*_):
    global STOPPED
    STOPPED = True


def padded(part):
    return len(part) > 1 and part.startswith("0")


def version(output, cursor):
    for candidate in VERSION.findall(ANSI.sub("", output.decode("utf-8", "replace"))):
        value = CURSOR_HASH.sub("", candidate) if cursor else candidate
        fields = WHOLE.fullmatch(value)
        if fields is None:
            continue
        if not cursor and any(padded(part) for part in fields.groups()[:3]):
            continue
        if any(part.isdigit() and padded(part) for part in (fields.group(4) or "").split(".")):
            continue
        return value
    raise Failure("not-found")


def process_group(pid, sig):
    try:
        os.killpg(pid, sig)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def terminate(process):
    if process_group(process.pid, signal.SIGTERM):
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline and process_group(process.pid, 0):
            process.poll()
            time.sleep(0.05)
        process_group(process.pid, signal.SIGKILL)
    process.wait(timeout=2)


def unix_run(argv, environment, maximum, idle):
    with subprocess.Popen(
        argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT, env=environment, start_new_session=True
    ) as process, selectors.DefaultSelector() as ready:
        ready.register(process.stdout, selectors.EVENT_READ)
        start = last_output = time.monotonic()
        exited = None
        captured = bytearray()
        finished = False
        try:
            while True:
                now = time.monotonic()
                code = process.poll()
                if code is not None:
                    if not ready.get_map() and not process_group(process.pid, 0):
                        finished = True
                        return code, bytes(captured)
                    if exited is None:
                        exited = now
                if STOPPED:
                    raise Failure("disconnected")
                if now - start >= maximum:
                    raise Failure("timeout-max")
                if exited is not None and now - exited >= 5:
                    raise Failure("timeout-after-exit")
                if exited is None and now - last_output >= idle:
                    raise Failure("timeout-idle")
                if not ready.get_map():
                    time.sleep(0.1)
                    continue
                for key, _ in ready.select(0.1):
                    data = os.read(key.fd, 8192)
                    if data:
                        last_output = time.monotonic()
                        captured.extend(data)
                        if len(captured) > CAPTURE:
                            del captured[:-CAPTURE]
                    else:
                        ready.unregister(key.fileobj)
        finally:
            if not finished:
                terminate(process)


def probe(program, cursor):
    path = shutil.which(program)
    if path is None and os.name == "posix":
        fallback = [
            os.path.expanduser("~/.local/bin"), os.path.expanduser("~/.opencode/bin"),
            os.path.expanduser("~/.cursor/bin"), os.path.expanduser("~/bin"),
            "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin",
        ]
        path = shutil.which(program, path=os.pathsep.join(fallback))
    if path is None:
        raise Failure("not-found")
    path = os.path.abspath(path)
    real = os.path.realpath(path)
    if os.name == "nt":
        with tempfile.TemporaryFile() as capture:
            result = subprocess.run(
                [path, "--version"], stdin=subprocess.DEVNULL, stdout=capture,
                stderr=subprocess.STDOUT, timeout=8
            )
            capture.seek(0)
            code, output = result.returncode, capture.read(CAPTURE)
    else:
        code, output = unix_run([path, "--version"], None, 8, 8)
    if code != 0:
        raise Failure("not-found")
    return {
        "platform": "windows" if os.name == "nt" else "unix",
        "programPath": path,
        "realPath": real,
        "installedVersion": version(output, cursor),
    }


def diagnostic(output):
    text = output.lower()
    if any(word in text for word in (b"eacces", b"eperm", b"permission denied", b"operation not permitted")):
        return "permission-denied"
    if any(word in text for word in (
        b"enotfound", b"eai_again", b"econnreset", b"econnrefused", b"etimedout",
        b"enetunreach", b"could not resolve", b"network is unreachable",
        b"failed to fetch", b"certificate verify failed",
    )):
        return "network"
    return "command-failed"


def lock_installation(stack, keys):
    import fcntl
    if not keys or len(keys) > 4 or any(not re.fullmatch(r"[0-9a-f]{64}", key) for key in keys):
        raise Failure("command-failed")
    directory = os.path.join(os.path.expanduser("~"), ".moshi", "cli-update-locks")
    os.makedirs(directory, mode=0o700, exist_ok=True)
    directory_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    stack.callback(os.close, directory_fd)
    info = os.fstat(directory_fd)
    if info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise Failure("permission-denied")
    for key in sorted(set(keys)):
        fd = os.open(key, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK,
                     0o600, dir_fd=directory_fd)
        stack.callback(os.close, fd)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
            raise Failure("permission-denied")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Failure("busy")


def run(request):
    program = request["program"]
    cursor = program == "cursor-agent"
    if program not in PROGRAMS:
        raise Failure("not-found")
    if request["op"] == "probe":
        return probe(program, cursor)
    if request["op"] != "update" or request["args"] != PROGRAMS[program]:
        raise Failure("command-failed")
    if os.name != "posix":
        raise Failure("manual-only")
    for sig in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, stop)
    with contextlib.ExitStack() as stack:
        lock_installation(stack, request["lockKeys"])
        before = probe(program, cursor)
        if before != request["installation"]:
            raise Failure("install-changed")
        if STOPPED:
            raise Failure("disconnected")
        exe = before["programPath"]
        environment = os.environ.copy()
        environment["PATH"] = os.path.dirname(exe) + os.pathsep + environment.get("PATH", os.defpath)
        code, output = unix_run([exe] + PROGRAMS[program], environment, 300, 90)
        if code != 0:
            raise Failure(diagnostic(output))
        return probe(program, cursor)


try:
    value = json.loads(sys.stdin.buffer.read(65536))
    answer = {"ok": True, "installation": run(value)}
except Failure as error:
    answer = {"ok": False, "diagnostic": error.args[0]}
except subprocess.TimeoutExpired:
    answer = {"ok": False, "diagnostic": "timeout-max"}
except PermissionError:
    answer = {"ok": False, "diagnostic": "permission-denied"}
except FileNotFoundError:
    answer = {"ok": False, "diagnostic": "not-found"}
except (OSError, TypeError, ValueError, KeyError):
    answer = {"ok": False, "diagnostic": "command-failed"}
answer["v"] = 1
print(json.dumps(answer, separators=(",", ":"), ensure_ascii=True), flush=True)
