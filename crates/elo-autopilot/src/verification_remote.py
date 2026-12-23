"""Run a POSIX verification command with a deadline on the SSH host."""

import os
import selectors
import signal
import subprocess
import sys
import time

limit = 120_000
deadline = time.monotonic() + int(sys.argv[1]) / 1000
script = sys.stdin.buffer.read().decode("utf-8")

# A HUP or TERM from the transport follows the same cleanup path as a timeout.
def interrupted(signum, _frame):
    raise SystemExit(128 + signum)

signal.signal(signal.SIGHUP, interrupted)
signal.signal(signal.SIGTERM, interrupted)

captures = [bytearray(), bytearray()]
timed_out = False
status = 1
child = None

def read_ready(pipes, timeout):
    for key, _ in pipes.select(timeout):
        chunk = os.read(key.fd, 8192)
        if chunk:
            capture = captures[key.data]
            capture.extend(chunk[: max(0, limit - len(capture))])
        else:
            pipes.unregister(key.fileobj)


with selectors.DefaultSelector() as pipes:
    try:
        child = subprocess.Popen(
            ["sh", "-ec", script],
            start_new_session=True,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        for index, pipe in enumerate((child.stdout, child.stderr)):
            pipes.register(pipe, selectors.EVENT_READ, index)
        while child.poll() is None:
            left = deadline - time.monotonic()
            if left <= 0:
                timed_out = True
                break
            read_ready(pipes, min(left, 0.025))
        if not timed_out:
            status = child.returncode
    finally:
        if child is not None:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait()

    drain_until = time.monotonic() + 0.25
    while pipes.get_map() and time.monotonic() < drain_until:
        read_ready(pipes, 0.025)

sys.stdout.buffer.write(captures[0])
sys.stderr.buffer.write(captures[1])
if timed_out:
    status = 124
sys.stderr.buffer.write(
    b"\n__ELO_AUTOPILOT_VERIFICATION_STATUS__:%d\n" % timed_out
)
sys.exit(status if status >= 0 else 128 - status)
