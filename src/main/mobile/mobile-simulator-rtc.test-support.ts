import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MobileSimulator } from "./mobile-simulator";

export const localFingerprint = Array(32).fill("01").join(":");
export const remoteFingerprint = Array(32).fill("FE").join(":");
export function description(offer = false, generation = 1) {
  return [
    "v=0", "o=- 123 2 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=group:BUNDLE 0 1",
    "a=fingerprint:sha-256 " + (offer ? localFingerprint : remoteFingerprint),
    "a=setup:" + (offer ? "actpass" : "active"), "a=ice-ufrag:" + (offer ? "mac" : "ios") + generation,
    "a=ice-pwd:" + "a".repeat(22) + generation,
    "m=video 9 UDP/TLS/RTP/SAVPF 96", "c=IN IP4 0.0.0.0", "a=mid:0",
    "a=rtcp-mux", "a=rtpmap:96 H264/90000", offer ? "a=sendonly" : "a=recvonly",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "c=IN IP4 0.0.0.0", "a=mid:1", "a=sctp-port:5000", "",
  ].join("\r\n");
}

export const candidate = "candidate:1 1 udp 2130706431 203.0.113.42 50000 typ host";
export const selectedPair = { type: "connected", generation: 1, local: "host", remote: "srflx",
  dtlsVersion: "1.2", localFingerprint, remoteFingerprint } as const;

// Exercise the actual inherited socketpairs, line framing and media parser
// without a desktop, camera, Xcode or an external ICE service.
export async function socketpairSimulator(directory: string, mode: "rtc" | "legacy" | "mismatch" | "stubborn" = "rtc") {
  const binary = join(directory, "test-capture.cjs");
  const window = { id: "win:101", kind: "macos", windowID: 101, pid: 42, bundleID: "app.test", name: "test" };
  await writeFile(binary, `#!${process.execPath}
    const args = process.argv.slice(2);
    const window = ${JSON.stringify(window)};
    const mode = ${JSON.stringify(mode)};
    if (args[0] === "--help") console.log("--control-fd --media-fd");
    else if (args[0] === "--list") console.log(JSON.stringify({ windows: [window] }));
    else {
      const flag = name => args[args.indexOf(name) + 1];
      if (flag("--window") !== "101" || flag("--pid") !== "42" || flag("--bundle-id") !== window.bundleID) process.exit(2);
      const {Socket} = require("node:net");
      const control = new Socket({fd: +flag("--control-fd"), writable: true, readable: true});
      const media = new Socket({fd: +flag("--media-fd"), writable: true, readable: true});
      const send = obj => control.write(JSON.stringify(obj) + "\\n");
      const event = body => send({type:"rtcEvent", body});
      const frames = Buffer.from([0,0,0,1,0,0,0,1,0,0,0,16,0,0,0,16,1, 0,0,0,1,0,0,0,2,0,0,0,16,0,0,0,16,2]);
      if (mode === "stubborn") { process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); }
      let leases = 0, lastInput;
      require("node:readline").createInterface({input: control}).on("line", line => {
        const {type,id,body} = JSON.parse(line);
        if (type === "lease") { leases++; return; }
        if (type === "keyframe") { media.write(frames.subarray(0,5)); media.write(frames.subarray(5)); return; }
        if (type === "revoke" || type === "disconnect") return;
        if (type === "input") lastInput = body;
        if (type === "inspect") return send({id,ok:true,result:{leases,lastInput}});
        if (type === "rtcOpen" || type === "rtcRestart") {
          if (body.disableEncryption !== false || body.minDtlsVersion !== "1.2" || body.inputEnabled !== false ||
              body.tcpCandidates !== false || body.captureTarget.pid !== 42) return send({id,ok:false});
          const sdpOffer = ${JSON.stringify(description(true))}.replace("mac1","mac" + body.generation)
            .replace("a".repeat(22) + "1", "a".repeat(22) + body.generation);
          event({type:"candidate",generation:body.generation,candidate:{candidate:${JSON.stringify(candidate)},ufrag:"mac" + body.generation}});
          return send({id,ok:true,result:{sdpOffer,token:"never-return",port:9999}});
        }
        send({id,ok:true});
        if (type === "rtcAnswer") event({... ${JSON.stringify(selectedPair)},generation:body.generation});
      });
      send({...window, type:"ready",rtc: mode !== "legacy",pid:mode === "mismatch" ? 123 : 42});
    }
  `, { mode: 0o755 });
  return new MobileSimulator("", "", () => "local", process.execPath, "darwin", binary);
}
