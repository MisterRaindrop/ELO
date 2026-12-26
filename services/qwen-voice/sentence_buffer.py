"""Split streaming text into speakable sentences."""

ENDING = "。！？!?；;"
WEAK = "，,：:…"


class SentenceBuffer:
    def __init__(self):
        self._chars = []
        self._effective = 0
        self._fallback = None
        self.emitted_count = 0

    @property
    def pending(self):
        return "".join(self._chars)

    def feed(self, delta, final=False):
        ready = []

        def emit():
            # A fallback cut leaves < 40 characters, so no later eligible
            # fallback boundary can be present in the remaining suffix.
            cut, used = self._fallback or (len(self._chars), self._effective)
            part = "".join(self._chars[:cut])
            del self._chars[:cut]
            self._effective -= used
            self._fallback = None
            if part.strip():
                ready.append(part)
                self.emitted_count += 1

        for char in delta:
            # A full stop followed by whitespace terminates English speech.
            # Delay by one character so decimal literals survive split deltas.
            if (char.isspace() and self._chars and self._chars[-1] == "."
                    and self._effective >= 4):
                self._fallback = None
                emit()
            if len(self._chars) == 100:
                emit()
            self._chars.append(char)
            if char not in ENDING + WEAK and not char.isspace():
                self._effective += 1
            if (char in ENDING and self._effective >= 4) or (char in WEAK and self._effective >= 80):
                self._fallback = None
                emit()
            elif char in "，。" and len(self._chars) > 60:
                self._fallback = (len(self._chars), self._effective)
        if final and self._chars:
            self._fallback = None
            emit()
        return ready
