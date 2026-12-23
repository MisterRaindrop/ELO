import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np

from speaker_filter import SpeakerFilter


class SpeakerFilterTest(unittest.IsolatedAsyncioTestCase):
    async def test_enroll_verify_disable_and_delete(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            model = Path(folder, "speaker.onnx")
            model.touch()
            profile = Path(folder, "profile.json")
            gate = SpeakerFilter(model, profile)
            self.assertTrue(gate.start_enrollment()["enrolling"])
            audio = np.zeros(2 * 16_000, dtype=np.float32)
            short = np.zeros(6_000, dtype=np.float32)
            same = np.r_[1.0, np.zeros(191, dtype=np.float32)]
            other = np.r_[0.0, 1.0, np.zeros(190, dtype=np.float32)]
            with patch.object(gate, "_embedding", return_value=same):
                self.assertFalse(await gate.accept(short))
                self.assertEqual(gate.status()["samples"], 0)
                for expected in (1, 2):
                    self.assertFalse(await gate.accept(audio))
                    self.assertEqual(gate.status()["samples"], expected)
                self.assertFalse(await gate.accept(audio))
            self.assertTrue(gate.status()["enabled"])
            self.assertTrue(profile.is_file())
            self.assertFalse(await gate.accept(short))
            self.assertFalse(await gate.accept(audio, speech_seconds=0.4))
            with patch.object(gate, "_embedding", return_value=same):
                self.assertTrue(await gate.accept(audio))
            with patch.object(gate, "_embedding", return_value=other):
                self.assertFalse(await gate.accept(audio))
            loaded = SpeakerFilter(model, profile)
            self.assertTrue(loaded.status()["enabled"])
            loaded.set_enabled(False)
            self.assertTrue(await loaded.accept(short))
            self.assertFalse(SpeakerFilter(model, profile).status()["enabled"])
            loaded.delete()
            self.assertFalse(profile.exists())


if __name__ == "__main__":
    unittest.main()
