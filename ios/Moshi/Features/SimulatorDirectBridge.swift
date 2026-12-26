import Foundation
import Network
import MoshiCore

enum SimulatorDirectBridge {
    private static let maximumInput = 8 * 1024

    static func serve(_ connection: NWConnection, client: MacClient, simulatorID: String, port: Int, cookie: String) async throws {
        var socket = PreviewSocket(connection)
        while let request = try await socket.readRequest(maximumHeader: 32 * 1024) {
            guard request.authorized(port: port, cookie: cookie, requireOrigin: request.method == "POST") else {
                try await respond("403 Forbidden", to: connection)
                return
            }
            let lengths = request.values("content-length")
            guard request.version == "HTTP/1.1", request.values("transfer-encoding").isEmpty,
                  lengths.count <= 1 else {
                try await respond("400 Bad Request", to: connection)
                return
            }

            switch (request.method, request.target) {
            case ("GET", "/"), ("GET", "/video"), ("GET", "/mjpeg"):
                guard lengths.isEmpty || lengths == ["0"] else {
                    try await respond("400 Bad Request", to: connection)
                    return
                }
                if request.target == "/" {
                    try await respond("200 OK", to: connection, body: page, headers:
                        "Content-Type: text/html; charset=utf-8\r\n" +
                        "Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'\r\n" +
                        "Referrer-Policy: no-referrer\r\n")
                } else {
                    try await pipeVideo(to: connection, client: client, simulatorID: simulatorID,
                                        codec: request.target == "/video" ? "h264" : "mjpeg")
                }
                return

            case ("POST", "/input"):
                guard let rawLength = lengths.first, !rawLength.isEmpty,
                      rawLength.utf8.allSatisfy({ (48...57).contains($0) }),
                      let length = Int(rawLength), (1...maximumInput).contains(length),
                      request.values("content-type") == ["application/json"] else {
                    try await respond("400 Bad Request", to: connection)
                    return
                }
                let body = try await socket.readBody(length: length)
                let close = request.values("connection").contains { value in
                    value.lowercased().split(separator: ",").contains { $0.trimmingCharacters(in: .whitespaces) == "close" }
                }
                guard var event = validatedInput(body) else {
                    try await respond("400 Bad Request", to: connection, keepAlive: !close)
                    if close { return }
                    continue
                }
                event["simulatorID"] = .string(simulatorID)
                event["requestId"] = .string(UUID().uuidString)
                let status: String
                do {
                    _ = try await client.mobileFeature(.simulatorInput, input: .object(event))
                    status = "204 No Content"
                } catch {
                    try Task.checkCancellation()
                    status = "502 Bad Gateway"
                }
                try await respond(status, to: connection, keepAlive: !close)
                if close { return }

            default:
                try await respond("404 Not Found", to: connection)
                return
            }
        }
    }

    private static func validatedInput(_ body: Data) -> [String: JSONValue]? {
        guard let input = try? JSONDecoder().decode(JSONValue.self, from: body),
              case let .object(payload) = input else { return nil }
        if let batch = payload["events"] {
            guard payload.count == 1, case let .array(events) = batch,
                  (1...32).contains(events.count), events.allSatisfy(isValidEvent) else { return nil }
            return payload
        }
        return isValidEvent(input) ? payload : nil
    }

    private static func isValidEvent(_ input: JSONValue) -> Bool {
        guard case let .object(event) = input else { return false }
        if event.count == 1, input["button"].string == "home" { return true }
        guard let type = input["type"].string else { return false }
        switch type {
        case "tap", "doubleTap", "rightClick", "begin", "move", "end", "hover", "scroll":
            guard let x = input["x"].number, let y = input["y"].number,
                  (0...1).contains(x), (0...1).contains(y) else { return false }
            if type != "scroll" { return event.count == 3 }
            guard event.count == 5, let dx = input["dx"].number, let dy = input["dy"].number else { return false }
            return (-4000...4000).contains(dx) && (-4000...4000).contains(dy)
        case "text":
            guard event.count == 2, let text = input["text"].string else { return false }
            // Match the host's JavaScript string lengths for non-BMP characters.
            return (1...512).contains(text.utf16.count)
        case "key":
            guard event.keys.allSatisfy({ ["type", "key", "keyCode", "modifiers"].contains($0) }),
                  event["key"] != nil || event["keyCode"] != nil else { return false }
            if let key = event["key"] {
                guard let name = key.string, (1...32).contains(name.utf16.count) else { return false }
            }
            if let keyCode = event["keyCode"] {
                guard let code = keyCode.number, UInt8(exactly: code) != nil else { return false }
            }
            if let modifiers = event["modifiers"] {
                guard case let .array(values) = modifiers else { return false }
                var remaining: Set<String> = ["cmd", "shift", "opt", "ctrl"]
                for value in values {
                    guard let name = value.string, remaining.remove(name) != nil else { return false }
                }
            }
            return true
        default:
            return false
        }
    }

    private static func respond(_ status: String, to connection: NWConnection, keepAlive: Bool = false,
                                body: Data = Data(), headers: String = "") async throws {
        var bytes = Data(("HTTP/1.1 \(status)\r\nConnection: \(keepAlive ? "keep-alive" : "close")\r\n" +
                          "Content-Length: \(body.count)\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n" +
                          headers + "\r\n").utf8)
        bytes.append(body)
        try await PreviewSocket.send(bytes, to: connection)
    }

    private static func pipeVideo(to connection: NWConnection, client: MacClient, simulatorID: String, codec: String) async throws {
        try await withThrowingTaskGroup(of: Void.self) { group in
            // A WebKit decoder failure can close /video while the Mac has no
            // frame to send. Read the peer FIN so that the upstream closes too.
            group.addTask { _ = try await PreviewSocket.receive(connection) }
            group.addTask {
                let stream: PinnedHTTPStream
                do {
                    stream = try await client.openSimulatorStream(simulatorID: simulatorID, codec: codec)
                } catch {
                    try Task.checkCancellation()
                    try await respond("502 Bad Gateway", to: connection)
                    return
                }
                defer { stream.cancel() }
                try await withTaskCancellationHandler {
                    let type = stream.contentType
                    let valid = if codec == "h264" {
                        ["application/octet-stream", "video/h264"].contains(type.lowercased())
                    } else {
                        type.range(of: #"^multipart/x-mixed-replace; ?boundary=(?:"[A-Za-z0-9_.-]{1,70}"|[A-Za-z0-9_.-]{1,70})$"#,
                                   options: [.regularExpression, .caseInsensitive]) != nil
                    }
                    guard valid, !type.contains("\r"), !type.contains("\n") else {
                        try await respond("502 Bad Gateway", to: connection)
                        return
                    }
                    try await PreviewSocket.send(Data(("HTTP/1.1 200 OK\r\nConnection: close\r\nCache-Control: no-store\r\n" +
                                                       "X-Content-Type-Options: nosniff\r\nContent-Type: \(type)\r\n\r\n").utf8),
                                                 to: connection)
                    for try await data in stream.chunks {
                        try await PreviewSocket.send(data, to: connection)
                    }
                } onCancel: { stream.cancel() }
            }
            _ = try await group.next()
            group.cancelAll()
        }
    }

    private static let page = Data(#"""
        <!doctype html>
        <html lang="zh-Hans"><meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
        <style>
        body { margin:0; background:#111; color:white; font:16px system-ui; display:flex; flex-direction:column; height:100dvh }
        #screen { flex:1; min-height:0; display:grid; place-items:center; overflow:hidden }
        #screen, canvas, img { touch-action:none; user-select:none; -webkit-user-select:none; -webkit-touch-callout:none }
        canvas, img { grid-area:1/1; max-width:100%; max-height:100%; object-fit:contain }
        footer { display:flex; align-items:center; gap:12px; padding:10px }
        button { font:inherit; padding:10px } #state { font-size:12px }
        </style>
        <div id="screen"><canvas hidden></canvas><img hidden alt=""></div>
        <footer><button id="home">主屏幕</button><span id="state" role="status">连接画面…</span></footer>
        <script>
        const canvas = document.querySelector('canvas'), image = document.querySelector('img');
        const state = document.querySelector('#state');
        let videoStatus = state.textContent, inputError = '', clearInputError;
        function status() { state.textContent = inputError || videoStatus; }
        function videoState(value) { videoStatus = value; status(); }
        function reportInputError() {
          inputError = '操作未送达，正在恢复连接'; status();
          clearTimeout(clearInputError);
          clearInputError = setTimeout(() => { inputError = ''; status(); }, 3000);
        }

        const pending = [];
        let sending = false;
        function send(event) {
          if (event.type === 'move' && pending.at(-1)?.type === 'move') pending[pending.length - 1] = event;
          else pending.push(event);
          if (!sending) void pumpInput();
        }
        async function pumpInput() {
          sending = true;
          try {
            // Keep gesture events ordered even when WebKit has several live sockets.
            while (pending.length) {
              const event = pending.shift();
              try {
                const response = await fetch('/input', {
                  method:'POST', keepalive:true, headers:{'Content-Type':'application/json'}, body:JSON.stringify(event)
                });
                if (!response.ok) throw Error();
                inputError = ''; status();
              } catch (_) {
                // Never resubmit an ambiguous tap. The pinned transport already
                // retries a stale socket using the same upstream request ID.
                reportInputError();
              }
            }
          } finally { sending = false; }
        }
        // Only defer mouse clicks. A browser delivers both pointerups before dblclick.
        const mouseTaps = [];
        let clickTimer;
        function flushMouseTaps(keep = 0) {
          clearTimeout(clickTimer);
          while (mouseTaps.length > keep) send(mouseTaps.shift());
        }
        document.querySelector('#home').onclick = () => { flushMouseTaps(); send({button:'home'}); };

        let gesture;
        const point = (element, e) => {
          const rect = element.getBoundingClientRect();
          const clamp = n => Math.max(0, Math.min(1, n));
          return {x:clamp((e.clientX - rect.left) / rect.width), y:clamp((e.clientY - rect.top) / rect.height)};
        };
        const moved = e => Math.hypot(e.clientX - gesture.x, e.clientY - gesture.y) >= 10;
        function begin() {
          if (!gesture || gesture.began) return;
          clearTimeout(gesture.timer);
          flushMouseTaps();
          gesture.began = true;
          send({type:'begin', ...gesture.start});
        }
        function cancelGesture(e) {
          if (gesture?.id !== e.pointerId) return;
          clearTimeout(gesture.timer);
          if (gesture.mouse) flushMouseTaps();
          if (gesture.began) send({type:'end', ...gesture.last});
          gesture = undefined;
        }
        for (const el of [canvas, image]) {
          let lastPointerWasTouch = false;
          const fromTouch = e => e.pointerType ? e.pointerType === 'touch' : lastPointerWasTouch;
          el.onpointerdown = e => {
            lastPointerWasTouch = e.pointerType === 'touch';
            if (e.pointerType === 'mouse' && e.ctrlKey) return;
            if (gesture || !e.isPrimary || e.button !== 0) return;
            e.preventDefault();
            const mouse = e.pointerType === 'mouse';
            // Keep at most one preceding tap while a potential second click is held.
            flushMouseTaps(mouse ? 1 : 0);
            const start = point(el, e);
            gesture = {id:e.pointerId, x:e.clientX, y:e.clientY, time:performance.now(), start, last:start,
                       mouse, hold:mouse ? 350 : 45, began:false};
            el.setPointerCapture(e.pointerId);
            gesture.timer = setTimeout(begin, gesture.hold);
          };
          el.onpointermove = e => {
            if (gesture?.id !== e.pointerId) return;
            gesture.last = point(el, e);
            if (moved(e)) begin();
            if (gesture.began) send({type:'move', ...gesture.last});
          };
          el.onpointerup = e => {
            if (gesture?.id !== e.pointerId) return;
            const end = point(el, e);
            if (moved(e) || performance.now() - gesture.time >= gesture.hold) begin();
            clearTimeout(gesture.timer);
            if (gesture.mouse && !gesture.began) {
              mouseTaps.push({type:'tap', ...end});
              clickTimer = setTimeout(flushMouseTaps, 450);
            } else send({type:gesture.began ? 'end' : 'tap', ...end});
            gesture = undefined;
          };
          el.onpointercancel = el.onlostpointercapture = cancelGesture;
          el.oncontextmenu = e => {
            e.preventDefault();
            if (fromTouch(e)) return;
            flushMouseTaps();
            send({type:'rightClick', ...point(el, e)});
          };
          el.ondblclick = e => {
            e.preventDefault();
            if (fromTouch(e)) return;
            // A slow system double-click can arrive after the first tap was delivered.
            if (mouseTaps.length === 1) return flushMouseTaps();
            clearTimeout(clickTimer);
            mouseTaps.length = 0;
            send({type:'doubleTap', ...point(el, e)});
          };
          el.addEventListener('wheel', e => {
            e.preventDefault();
            flushMouseTaps();
            const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1;
            const delta = n => Math.max(-4000, Math.min(4000, -n * unit));
            send({type:'scroll', ...point(el, e), dx:delta(e.deltaX), dy:delta(e.deltaY)});
          }, {passive:false});
        }

        // Read each byte once. Frames spanning network chunks are copied once
        // into an exact-sized buffer, and complete frames can share a chunk.
        class Bytes {
          constructor(reader) { this.reader = reader; this.chunks = []; this.head = 0; this.offset = 0; this.length = 0; }
          async read(count) {
            while (this.length < count) {
              const {value, done} = await this.reader.read();
              if (done) throw Error('画面已断开');
              if (value.length) { this.chunks.push(value); this.length += value.length; }
            }
            const first = this.chunks[this.head];
            if (count === 0) return new Uint8Array(0);
            if (first.length - this.offset >= count) {
              const view = first.subarray(this.offset, this.offset + count);
              this.advance(count);
              return view;
            }
            const bytes = new Uint8Array(count);
            for (let written = 0; written < count;) {
              const part = this.chunks[this.head];
              const length = Math.min(count - written, part.length - this.offset);
              bytes.set(part.subarray(this.offset, this.offset + length), written);
              this.advance(length);
              written += length;
            }
            return bytes;
          }
          advance(count) {
            this.offset += count; this.length -= count;
            if (this.offset === this.chunks[this.head].length) {
              this.chunks[this.head++] = null; this.offset = 0;
              if (this.head >= 64 && this.head * 2 >= this.chunks.length) {
                this.chunks = this.chunks.slice(this.head); this.head = 0;
              }
            }
          }
        }

        function jpeg() {
          canvas.hidden = true; image.hidden = false;
          videoState('实时画面 · MJPEG');
          image.src = '/mjpeg';
        }
        image.onerror = () => { videoState('画面已断开，正在重连…'); setTimeout(jpeg, 1000); };
        async function h264() {
          const abort = new AbortController();
          const timeout = setTimeout(() => abort.abort(), 5000);
          let decoder, flushTimer;
          try {
            if (!window.VideoDecoder) return;
            const context = canvas.getContext('2d');
            if (!context) return;
            decoder = new VideoDecoder({
              output(frame) {
                try {
                  if (abort.signal.aborted) return;
                  if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
                    canvas.width = frame.displayWidth; canvas.height = frame.displayHeight;
                  }
                  context.drawImage(frame, 0, 0);
                  canvas.hidden = false;
                  clearTimeout(timeout);
                  videoState('实时画面 · H.264');
                } catch (_) { abort.abort(); } finally { frame.close(); }
              },
              error() { abort.abort(); }
            });
            const response = await fetch('/video', {signal:abort.signal});
            if (!response.ok || !response.body) return;
            const bytes = new Bytes(response.body.getReader());
            let needsKey = true, timestamp = 0;
            const scheduleFlush = () => {
              clearTimeout(flushTimer);
              flushTimer = setTimeout(() => {
                if (!abort.signal.aborted && decoder && decoder.state === 'configured' && decoder.decodeQueueSize > 0) {
                  decoder.flush().catch(() => {});
                }
              }, 40);
            };
            while (!abort.signal.aborted) {
              const header = await bytes.read(16);
              const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
              const length = view.getUint32(0), flags = view.getUint32(4);
              if (!length || length > 4000000) throw Error('画面数据异常');
              const data = await bytes.read(length);
              if (flags & 1) {
                if (data.length < 4) throw Error('画面配置无效');
                const codec = 'avc1.' + Array.from(data.subarray(1, 4), x => x.toString(16).padStart(2, '0')).join('');
                const config = {codec, description:data, optimizeForLatency:true, hardwareAcceleration:'prefer-hardware'};
                if (!(await VideoDecoder.isConfigSupported(config)).supported) return;
                if (abort.signal.aborted) return;
                clearTimeout(flushTimer);
                decoder.configure(config);
                needsKey = true;
              } else if (decoder.state === 'configured') {
                const key = Boolean(flags & 2);
                timestamp += 33333;
                if (needsKey && !key) continue;
                if (!key && decoder.decodeQueueSize >= 3) {
                  // Drop stale delta backlog without aborting H.264 to slow MJPEG.
                  needsKey = true;
                  continue;
                }
                decoder.decode(new EncodedVideoChunk({type:key ? 'key' : 'delta', timestamp, data}));
                needsKey = false;
                scheduleFlush();
              }
            }
          } finally {
            clearTimeout(timeout);
            clearTimeout(flushTimer);
            abort.abort();
            if (decoder && decoder.state !== 'closed') decoder.close();
          }
        }
        h264().catch(() => {}).finally(jpeg);
        </script></html>
        """#.utf8)
}
