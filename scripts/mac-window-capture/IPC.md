# EloWindowCapture IPC

Launch one helper per session with separate inherited Unix stream socketpairs, e.g.
`--window 123 --pid 456 --bundle-id com.example.App --profile default --control-fd 3 --media-fd 4`.
Pass both owner flags to pin the catalog selection before opening. Profiles are
`default`, `relay` and `60fps`. Optional `--h264-level 5.1|5.2`.
No listener, cookie, stdout bootstrap or token. Keep draining both sockets.

Control is UTF-8 NDJSON. Limit a request to 16 KiB. Send `{"type":"lease"}`
every second from spawn, including during startup. No other request renews the
2-second lease. Either socket closing, `{"type":"revoke"}`, or EOF is terminal.
Discard cached frames and queued controls on termination. Never reconnect the same session.

* Helper → parent once capture starts, `{"type":"ready","windowID":123,"pid":456,"bundleID":"com.example.App"}`.
* Parent → helper, `{"type":"input","id":"1","body":{"type":"tap","x":0,"y":1,"opId":"a","inputSeq":1}}`.
  Body is a sanitized event or `{"events":[...]}` with 1–32 events.
  `{"type":"inspect","id":"2","body":{"x":0.25,"y":0.75}}` returns inspection JSON.
* Replies are `{"id":"1","ok":true}`, `{"id":"2","ok":true,"result":{...}}`
  or `{"id":"1","ok":false,"error":"invalid"}`. Use distinct string request IDs.
* `{"type":"keyframe"}` requests a fresh IDR. No reply for keyframe, revoke or lease.
* Media is a continuous stream of existing 16-byte big-endian AVCC records
  (payload size, flags, width, height, then payload). Cache the description and
  request a fresh IDR on viewer join. Use `--codec mjpeg` at launch for an
  exclusive fallback stream of multipart JPEG with boundary `frame`.
* Send `{"type":"disconnect"}` on viewer loss. This flushes queued input and
  releases keys and buttons immediately. The session retains the sequence
  high-water marks and recent operation IDs. No reply is sent.

## Input and video adapters

Route ordered `input-reliable` and unordered `input-realtime` packets directly
to `InputInjector.receive(_:channel:completion:)` on the same instance as L3.
Supply an `opId` and a shared nonnegative safe-integer `inputSeq` per event.
For begin/move/end/cancel supply the same `gestureId` for the gesture. IDs use
1–64 ASCII letters, digits or `._:-`. Only move and hover are realtime.
Legacy L3 may omit sequencing until the first sequenced event. New events
consume one token each, with 120 burst tokens and 240 tokens per second.
At most 64 events may be outstanding. The deduplication history retains 8192
operation IDs. Run `disconnect()` when a channel goes away and `revoke()` for
terminal authorization loss.

The helper currently announces L3 only. A future WebRTC adapter implements
`VideoFrameConsumer` and calls `CaptureEngine.switchConsumer(to:)` from
outside the frame queue. Configure the encoder with the supplied dimensions,
H.264 level and display-capped maxFramerate. Release all pending output on
stop. Only one consumer is active. The 60fps profile defaults to Level 5.1.
