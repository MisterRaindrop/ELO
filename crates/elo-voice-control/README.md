# Streaming a native discussion

Use `voice.discussion.enqueue` with `discussionId` and `text` to receive a
`runId` immediately. Call `voice.discussion.runStatus` with the same IDs and
an inclusive, zero-based speech cursor. For example, the first poll takes
these parameters.

```json
{"discussionId":"d1","runId":"r1","speechFrom":0,"waitMs":2000}
```

The result includes `runId`, `outcome` and a `speech` object.

- Play `speech.segments` in order. Each item carries `sequence` and only the
  new `speech` text. Deduplicate retries by run ID and sequence.
- Set the next `speechFrom` to `speech.nextSequence`. Waiting defaults to
  zero and is capped at five seconds. An empty page may be a timeout.
- Each run keeps its latest 256 segments. On `gap`, stop incremental playback
  and read the final outcome for the screen. Avoid replaying the spoken prefix.
- Stop polling on `speech.finished`. To interrupt, stop local playback and
  call `voice.discussion.cancel` with both IDs. Discard late responses.

Omitting `speechFrom` preserves the original status response. The blocking
`voice.discussion.run` method still waits for the outcome. First-sentence
timing depends on when the provider emits a speakable message update.

The desktop [LiveKit agent](../../services/livekit-voice/README.md) uses a
separate renderer RPC. Its sentence sequence is scoped to a LiveKit reply ID.
