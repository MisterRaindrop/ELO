"""Thin libghostty-vt 1.0.2 C ABI probe for the WP-11 fixtures.

This deliberately measures the candidate's native VT and formatter behavior.
It uses the peer's OCKL files as input and has no Ghostty history writer.
"""
import base64
import ctypes as c
import json
from pathlib import Path
import struct
import sys


def function(lib, name, result, *args):
    symbol = getattr(lib, "ghostty_" + name)
    symbol.argtypes = args
    symbol.restype = result
    return symbol


def check(result):
    if result != 0:
        raise RuntimeError(f"libghostty-vt returned {result}")


class Probe:
    def __init__(self, library):
        lib = c.CDLL(library)
        if function(lib, "version", c.c_char_p)() != b"1.0.2":
            raise RuntimeError("the probe bindings require libghostty-vt 1.0.2")
        handle = c.c_void_p
        handle_out = c.POINTER(handle)
        self.new_terminal = function(lib, "terminal_new", c.c_int, handle, handle_out, c.c_uint16, c.c_uint16)
        self.free_terminal = function(lib, "terminal_free", None, handle)
        self.vt_write = function(lib, "terminal_vt_write", None, handle, c.c_char_p, c.c_size_t)
        self.resize = function(lib, "terminal_resize", c.c_int, handle, c.c_uint16, c.c_uint16, c.c_uint32, c.c_uint32)
        self.get = function(lib, "terminal_get", c.c_int, handle, c.c_int, handle)
        self.new_formatter = function(lib, "formatter_terminal_new", c.c_int, handle, handle_out, handle)
        self.free_formatter = function(lib, "formatter_free", None, handle)
        self.formatter_set = function(lib, "formatter_set", c.c_int, handle, c.c_int, handle)
        self.format_alloc = function(lib, "formatter_format_alloc", c.c_int, handle, handle, handle_out, c.POINTER(c.c_size_t))
        self.free = function(lib, "free", None, handle, handle, c.c_size_t)
        self.terminal = None
        self.reset(80, 24)

    def reset(self, cols, rows):
        self.close()
        self.terminal = c.c_void_p()
        check(self.new_terminal(None, c.byref(self.terminal), cols, rows))
        self.formatter = c.c_void_p()
        check(self.new_formatter(None, c.byref(self.formatter), self.terminal))
        check(self.formatter_set(self.formatter, 5, c.byref(c.c_uint32(0xFFF))))  # EXTRAS_ALL

    def close(self):
        if self.terminal is not None:
            self.free_formatter(self.formatter)
            self.free_terminal(self.terminal)
            self.terminal = None

    def feed(self, raw):
        self.vt_write(self.terminal, raw, len(raw))

    def datum(self, kind, value_type=c.c_uint16):
        value = value_type()
        check(self.get(self.terminal, kind, c.byref(value)))
        return value.value

    def format(self, emit):
        # formatter.h defines EMIT=1 and PLAIN=0, VT=1.
        check(self.formatter_set(self.formatter, 1, c.byref(c.c_int(emit))))
        pointer, length = c.c_void_p(), c.c_size_t()
        check(self.format_alloc(self.formatter, None, c.byref(pointer), c.byref(length)))
        try:
            return c.string_at(pointer, length.value)
        finally:
            self.free(None, pointer, length)

    def state(self):
        cols, rows = self.datum(1), self.datum(2)
        lines = self.format(0).decode("utf-8").split("\n")
        viewport = lines[-rows:]
        viewport.extend([""] * (rows - len(viewport)))
        return {
            "cols": cols,
            "rows": rows,
            "alternate": bool(self.datum(6, c.c_int)),
            "cursor": [self.datum(3) + int(self.datum(5, c.c_bool)), self.datum(4)],
            "lines": [line.rstrip(" \r") for line in viewport],
        }

    def load_disk(self, directory):
        # The probe reads peer-generated histories. Production validation and
        # exact OCKL bytes are covered by the mandatory two-engine test.
        path = Path(directory)
        snapshot = json.loads((path / "checkpoint.json").read_text())
        self.reset(snapshot["cols"], snapshot["rows"])
        for field in ("scrollbackAnsi", "rehydrateSequences", "snapshotAnsi", "pendingEscapeTailAnsi"):
            self.feed(snapshot.get(field, "").encode())
        raw = (path / "output.log").read_bytes()
        if raw[:5] != b"OCKL\x01":
            raise RuntimeError("invalid OCKL header")
        if struct.unpack_from("<I", raw, 5)[0] != snapshot["generation"]:
            return
        offset = 9
        while offset + 5 <= len(raw):
            kind, length = struct.unpack_from("<BI", raw, offset)
            offset += 5
            if offset + length > len(raw):
                break
            payload = raw[offset:offset + length]
            offset += length
            if kind == 2:
                self.feed(payload)
            elif kind == 3:
                cols, rows = struct.unpack("<HH", payload)
                check(self.resize(self.terminal, cols, rows, 0, 0))
            elif kind == 4:
                self.clear()
            elif kind != 1:
                raise RuntimeError(f"unsupported OCKL frame {kind}")

    def clear(self):
        # Native ED3 erases history. Moshi clear keeps the current line and moves it to row zero.
        self.feed(b"\x1b[3J")

    def step(self, op):
        match op["op"]:
            case "feed":
                self.feed(base64.b64decode(op["bytesBase64"], validate=True))
            case "resize":
                check(self.resize(self.terminal, op["cols"], op["rows"], 0, 0))
            case "attach" | "checkpoint":
                return self.state()
            case "exportSnapshot":
                state = self.state()
                # Try the native ANSI round trip before subsequent fixture operations.
                ansi = self.format(1)
                self.reset(state["cols"], state["rows"])
                self.feed(ansi)
                return {"live": state, "replay": self.state()}
            case "restoreFromDisk":
                self.load_disk(op["dir"])
                return self.state()
            case "clear":
                self.clear()
            case _:
                raise ValueError(f"unsupported Ghostty probe operation {op['op']}")
        return {}


probe = Probe(sys.argv[1])
try:
    for line in sys.stdin:
        print(json.dumps(probe.step(json.loads(line))), flush=True)
finally:
    probe.close()
