"""Standard-library tests for the Qwen service's process handling (no models needed)."""

import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import threading
import time
import unittest
import urllib.error
import urllib.request
import wave
from http.server import ThreadingHTTPServer
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import base_live_server  # noqa: E402
from live_control import LiveController  # noqa: E402


class VoiceCatalog(unittest.TestCase):
    def test_lists_only_presets_and_imports_with_a_recording_and_prepares_vivian_as_fallback(self):
        with TemporaryDirectory() as directory:
            recordings = Path(directory)
            manifest = recordings / "voices.json"
            imported = "custom_0123456789abcdef"
            valid = {"label": "Recording", "source_text": "Hello"}
            corrupt = "custom_1111111111111111"
            manifest.write_text(json.dumps({imported: valid, "custom_0000000000000000": valid, corrupt: valid, "retired_voice": valid}))
            (recordings / f"{corrupt}.wav").write_bytes(b"broken")
            with wave.open(str(recordings / f"{imported}.wav"), "wb") as recording:
                recording.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
                recording.writeframes(b"\x00\x00" * 160)
            handler = object.__new__(base_live_server.Handler)
            handler.trusted_request = lambda: True
            handler.send_json = mock.Mock()
            with mock.patch.object(base_live_server, "CUSTOM_MANIFEST", manifest), \
                    mock.patch.object(base_live_server, "CUSTOM_DIR", recordings), \
                    mock.patch.object(base_live_server.LIVE, "prepare", return_value={"target": "vivian"}) as prepare:
                handler.path = "/api/voices"
                handler.do_GET()
                catalog = handler.send_json.call_args.args[0]
                self.assertEqual(catalog["defaultVoice"], "vivian")
                self.assertEqual([voice["id"] for voice in catalog["voices"]], ["vivian", "serena", "ryan", "aiden", imported])
                handler.path = "/api/prepare"
                handler.read_json = lambda _: {"target": "custom_0000000000000000"}
                handler.do_POST()
                prepare.assert_called_once_with("vivian", 0)


class StartsWithItsOwnInterpreter(unittest.TestCase):
    def test_worker_runs_under_the_server_interpreter_not_a_venv_next_to_the_files(self):
        controller = LiveController()
        with mock.patch("live_control.subprocess.Popen", side_effect=FileNotFoundError("stop")) as popen, \
                mock.patch("builtins.open", mock.mock_open()):
            with self.assertRaises(FileNotFoundError):
                controller._ensure_started(controller.epoch)
        self.assertEqual(popen.call_args.args[0][0], sys.executable)


class ShutdownDoesNotWaitForAWarmUp(unittest.TestCase):
    def test_close_without_waiting_terminates_a_worker_whose_prepare_holds_the_lock(self):
        controller = LiveController()
        process = mock.Mock()
        process.poll.return_value = None
        controller.process = process
        controller.lock.acquire()  # A prepare() that is still loading the model.
        try:
            started = time.monotonic()
            controller.close(wait=False)
            self.assertLess(time.monotonic() - started, 2)
            process.terminate.assert_called_once()
        finally:
            controller.lock.release()


class AnswersWhenTheWorkerCannotStart(unittest.TestCase):
    def test_an_os_error_comes_back_as_a_json_error(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), base_live_server.Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with mock.patch.object(base_live_server.LIVE, "prepare", side_effect=FileNotFoundError("no python")):
                request = urllib.request.Request(
                    f"http://127.0.0.1:{server.server_address[1]}/api/prepare",
                    data=json.dumps({"target": "vivian"}).encode(), method="POST",
                    headers={"Content-Type": "application/json", "Host": f"127.0.0.1:{server.server_address[1]}"})
                # Straight to 127.0.0.1: a system proxy must not answer for the server.
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                with self.assertRaises(urllib.error.HTTPError) as caught:
                    opener.open(request, timeout=5)
            self.assertEqual(caught.exception.code, 500)
            self.assertIn("no python", json.loads(caught.exception.read())["error"])
        finally:
            server.shutdown()
            server.server_close()


class RejectsUntrustedBrowserOrigins(unittest.TestCase):
    def test_rejects_non_loopback_host_and_foreign_origin_before_preparing(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), base_live_server.Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            port = server.server_address[1]
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with mock.patch.object(base_live_server.LIVE, "prepare", return_value={"target": "vivian"}) as prepare:
                for headers in ({"Host": "attacker.test"}, {"Origin": "https://attacker.test"}):
                    request = urllib.request.Request(
                        f"http://127.0.0.1:{port}/api/prepare",
                        data=json.dumps({"target": "vivian"}).encode(), method="POST",
                        headers={"Content-Type": "application/json", **headers})
                    with self.assertRaises(urllib.error.HTTPError) as caught:
                        opener.open(request, timeout=5)
                    self.assertEqual(caught.exception.code, 403)
                prepare.assert_not_called()
        finally:
            server.shutdown()
            server.server_close()

    def test_a_token_set_by_moshi_is_required_for_everything_but_the_service_name(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), base_live_server.Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            port = server.server_address[1]
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            def get(path, headers):
                return opener.open(urllib.request.Request(f"http://127.0.0.1:{port}{path}", headers=headers), timeout=5)
            with mock.patch.object(base_live_server, "TOKEN", "secret-token"), \
                    mock.patch.object(base_live_server, "custom_voices", return_value={}):
                self.assertEqual(get("/", {}).status, 200)
                for headers in ({}, {"X-Moshi-Token": "wrong"}):
                    with self.assertRaises(urllib.error.HTTPError) as caught:
                        get("/api/voices", headers)
                    self.assertEqual(caught.exception.code, 401)
                self.assertEqual(get("/api/voices", {"X-Moshi-Token": "secret-token"}).status, 200)
        finally:
            server.shutdown()
            server.server_close()


class ExitsWithTheApp(unittest.TestCase):
    def test_the_server_shuts_down_once_its_parent_is_gone(self):
        server = mock.Mock()
        base_live_server.watch_parent(server, os.getppid() + 100000)
        deadline = time.monotonic() + 3
        while not server.shutdown.called and time.monotonic() < deadline:
            time.sleep(0.05)
        server.shutdown.assert_called_once()

    def test_a_living_parent_keeps_it_running(self):
        server = mock.Mock()
        base_live_server.watch_parent(server, os.getppid())
        time.sleep(1.3)
        server.shutdown.assert_not_called()


if __name__ == "__main__":
    unittest.main()
