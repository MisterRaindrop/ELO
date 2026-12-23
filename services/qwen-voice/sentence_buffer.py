"""Split streaming text into speakable sentences."""

import re

ENDING = "。！？!?；;"
WEAK = "，,：:…"


class SentenceBuffer:
    def __init__(self):
        self.pending = ""
        self.emitted_count = 0

    def feed(self, delta, final=False):
        self.pending += delta
        ready = []
        while self.pending:
            cut = None
            for index, char in enumerate(self.pending):
                size = len(re.sub(r"[\s，,。！？!?；;：:…]", "", self.pending[:index + 1]))
                if char in ENDING and size >= 4:
                    cut = index + 1
                    break
                if char in WEAK and size >= 80:
                    cut = index + 1
                    break
            if cut is None and len(self.pending) > 100:
                cut = max(self.pending.rfind("，", 60, 100), self.pending.rfind("。", 60, 100)) + 1
                if cut < 61:
                    cut = 100
            if cut is None:
                break
            part = self.pending[:cut]
            self.pending = self.pending[cut:]
            if part.strip():
                ready.append(part)
                self.emitted_count += 1
        if final and self.pending.strip():
            ready.append(self.pending)
            self.pending = ""
            self.emitted_count += 1
        return ready
