import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MobileSimulatorRTC, type RtcPeer } from "./mobile-simulator-rtc";
import { allowedCandidateAddress, MAX_CANDIDATES, validateCandidate, validateDescription } from "./mobile-simulator-rtc-validation";
import { candidate, description, localFingerprint, remoteFingerprint, selectedPair } from "./mobile-simulator-rtc.test-support";

vi.mock("node:os", async (original) => ({
  ...await original<typeof import("node:os")>(),
  networkInterfaces: () => ({ en0: [
    { address: "192.168.7.130", cidr: "192.168.7.130/25", internal: false },
    { address: "fd00:1234::1", cidr: "fd00:1234::1/64", internal: false },
  ] }),
}));

describe("RTC signalling validation", () => {
  it("recognizes a single identity repeated at media level and accepts eligible inline candidates", () => {
    const sdp = description().replace("a=mid:0", "a=mid:0\r\na=" + candidate)
      .replace("a=mid:1", "a=mid:1\r\na=fingerprint:sha-256 " + remoteFingerprint.toLowerCase());
    expect(validateDescription(sdp, false)).toEqual({ fingerprint: remoteFingerprint, ufrag: "ios1", candidateCount: 1 });
  });

  it.each([
    ["extra audio", "m=audio 9 UDP/TLS/RTP/SAVPF 111"], ["second video", "m=video 9 UDP/TLS/RTP/SAVPF 96"],
    ["second app", "m=application 9 UDP/DTLS/SCTP webrtc-datachannel"],
    ["conflicting fingerprint", "a=fingerprint:sha-256 " + localFingerprint],
    ["other ICE identity", "a=ice-ufrag:fake"], ["SDES", "a=crypto:1 arbitrary"],
    ["UDP redirect", "c=IN IP4 169.254.169.254"], ["legacy DTLS", "a=dtls-version:1.0"],
    ["encryption override", "a=disableEncryption:true"], ["untrusted TURN", "a=x-url:TuRnS:outside.invalid"],
    ["smuggled ICE", "a=Candidate:1 1 udp 42 127.1.2.3 80 typ host"],
    ["hidden media", " m=audio 9 RTP/AVP 0"], ["bad line break", "a=x:y\rm=audio 9 RTP/AVP 0"],
    ["inline TCP", "a=" + candidate.replace("udp", "tcp")], ["wrong ufrag", "a=" + candidate + " ufrag test"],
    ["implicit candidates", "a=remote-candidates:1 127.0.0.1 123"],
  ])("rejects %s", (_, line) => {
    expect(() => validateDescription(description() + line + "\r\n", false)).toThrow();
  });

  it.each([
    ["UDP/TLS/RTP/SAVPF", "RTP/AVP"], ["UDP/TLS/RTP/SAVPF", "RTP/SAVPF"],
    ["UDP/DTLS/SCTP", "TCP/DTLS/SCTP"], ["webrtc-datachannel", "other"],
    ["sha-256", "sha-1"], [remoteFingerprint, "AA:BB"], ["a=setup:active", "a=setup:actpass"],
    ["a=sctp-port:5000", "a=inactive"], ["a=ice-ufrag:ios1", "a=ice-ufrag:x"],
  ])("disallows replacement of %s by %s", (from, to) => {
    expect(() => validateDescription(description().replace(from, to), false)).toThrow();
  });

  it.each(["192.168.7.142", "fd00:1234::4", "203.0.113.2", "2001:db8::1111"])("allows %s", (ip) => {
    expect(allowedCandidateAddress(ip)).toBe(true);
  });
  it.each(["127.0.0.1", "0.0.0.0", "169.254.169.254", "100.100.100.200", "168.63.129.16", "10.0.0.5",
    "172.16.44.8", "192.168.7.130", "192.168.7.127", "192.168.7.255", "192.168.7.128", "224.0.0.1",
    "255.255.255.255", "::1", "ff02::1", "fe80::1%en0", "fd00:1235::3", "fd00:ec2::254",
    "::ffff:127.0.0.1", "::ffff:c0a8:0701", "64:ff9b::a9fe:a9fe", "localhost", "127.1", "0x7f000001",
  ])("rejects %s", (ip) => {
    expect(allowedCandidateAddress(ip)).toBe(false);
  });
  it.each([" ufrag other", " raddr 127.0.0.1 rport 80", " tcptype active", " network-id 3 network-id 4",
    "\r\na=ice-ufrag:fake", " url turn:evil.invalid", " generation", " ufrag ios1 ufrag ios1",
  ])("checks candidate extensions %j", (suffix) => {
    expect(() => validateCandidate({ candidate: candidate + suffix, ufrag: "ios1" }, "ios1")).toThrow();
  });
});

describe("RTC attached to one simulator", () => {
  const target = { windowID: 1, pid: 42, bundleID: "test" };
  const simulatorID = "test", owner = "owner";
  let rtc: MobileSimulatorRTC;
  let request: ReturnType<typeof vi.fn<RtcPeer["request"]>>;
  const terminate = vi.fn();
  const signal = (action: string, body: Record<string, unknown> = {}) =>
    rtc.signal(owner, action, { simulatorID, ...(action === "open" ? {} : { generation: 1 }), ...body });
  const answer = () => signal("answer", { sdpAnswer: description() });
  const connected = async () => {
    await signal("open"); await answer();
    rtc.onEvent(selectedPair);
    await vi.advanceTimersByTimeAsync(0);
  };
  beforeEach(() => {
    vi.useFakeTimers();
    terminate.mockReset();
    request = vi.fn(async (type, body) => type === "rtcOpen" || type === "rtcRestart"
      ? { sdpOffer: description(true, Number(body.generation)) } : {});
    rtc = new MobileSimulatorRTC(simulatorID, owner, target, { request },
      { terminate, stopVideo: vi.fn(), isAuthorized: () => true });
  });
  afterEach(() => { rtc.dispose(); vi.useRealTimers(); });

  it("freezes L3 during negotiation, enforces a single generation and cools down promotions", async () => {
    expect(rtc.allowsInput("L3")).toBe(true);
    await signal("open");
    expect(rtc.state).toBe("negotiating");
    expect(rtc.allowsInput("data", 1) || rtc.allowsInput("L3")).toBe(false);
    await answer();
    rtc.onEvent(selectedPair);
    expect(rtc.state).toBe("switching");
    await vi.advanceTimersByTimeAsync(0);
    expect(rtc.state).toBe("L1");
    expect(rtc.allowsInput("data", 1)).toBe(true);
    expect(rtc.allowsInput("data", 2) || rtc.allowsInput("L3")).toBe(false);
    rtc.onEvent({ ...selectedPair, remote: "relay" });
    await vi.advanceTimersByTimeAsync(0);
    expect(rtc.state).toBe("L2");
    expect(request).toHaveBeenCalledWith("rtcActivate", { generation: 1, state: "L2", maxFPS: 30, maxBitrate: 2_500_000 });
    rtc.onEvent(selectedPair);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(rtc.state).toBe("L2");
    await vi.advanceTimersByTimeAsync(1);
    expect(rtc.state).toBe("L1");
    rtc.onEvent({ type: "disconnected", generation: 1 });
    expect(rtc.state).toBe("switching");
    await vi.advanceTimersByTimeAsync(0);
    expect(rtc.state).toBe("L3");
    expect(rtc.allowsInput("L3", 1)).toBe(true);
    await expect(signal("open")).rejects.toMatchObject({ status: 409 });
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(signal("open")).resolves.toMatchObject({ generation: 2 });
    await signal("close", { generation: 2 });
    expect(rtc.state).toBe("closed");
    expect(terminate).toHaveBeenCalledOnce();
  });

  it("times out after five seconds, with no need for a poll or active HTTP stream", async () => {
    await signal("open");
    await vi.advanceTimersByTimeAsync(4_999);
    expect(rtc.active).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(rtc.state).toBe("L3");
    expect(request).toHaveBeenCalledWith("rtcClose", { generation: 1, fallbackToL3: true });
  });

  it("waits for the SDP acknowledgement before accepting the selected pair", async () => {
    await signal("open");
    let ack!: () => void;
    request.mockImplementationOnce(() => new Promise((resolve) => { ack = () => resolve({}); }));
    const pending = answer();
    rtc.onEvent(selectedPair);
    expect(rtc.state).toBe("negotiating");
    expect(request.mock.calls.map(([type]) => type)).not.toContain("rtcActivate");
    ack();
    await pending;
    expect(rtc.state).toBe("L1");
  });

  it("drops late credentials after revocation with no helper call or receipt", async () => {
    const release = vi.fn(async () => {});
    const server = { urls: ["turn:relay.example"], username: "temporary", credential: "private" };
    const turn = { issue: async () => ({ mac: server, iphone: server }), release };
    rtc = new MobileSimulatorRTC(simulatorID, owner, target, { request },
      { terminate, stopVideo: vi.fn(), isAuthorized: () => true, turn });
    const pending = signal("open");
    rtc.dispose();
    await expect(pending).rejects.toMatchObject({ status: 410 });
    expect(request).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledWith(simulatorID);
  });

  it("refuses transport overrides and disallows candidate injection before answering", async () => {
    await signal("open");
    await expect(signal("ice", { candidate, ufrag: "ios1" })).rejects.toThrow();
    await expect(signal("answer", { disableEncryption: true, sdpAnswer: description() }))
      .rejects.toMatchObject({ code: "rtc_security_error" });
    expect(rtc.state).toBe("closed");
  });

  it("isolates generation cursors, wakes one poll and rejects all stale messages on restart", async () => {
    await connected();
    const first = await signal("poll", { cursor: 0 }) as { cursor: number };
    await expect(signal("poll", { cursor: first.cursor + 1 })).rejects.toThrow();
    const poll = signal("poll", { cursor: first.cursor });
    await expect(signal("poll", { cursor: first.cursor })).rejects.toMatchObject({ status: 429 });
    const value = { candidate, ufrag: "mac1" };
    rtc.onEvent({ type: "candidate", candidate: value, generation: 1 });
    await expect(poll).resolves.toMatchObject({ candidates: [value], cursor: first.cursor + 1 });
    const stalePoll = expect(signal("poll", { cursor: first.cursor + 1 })).rejects.toMatchObject({ status: 409 });
    await expect(signal("restart")).resolves.toMatchObject({ generation: 2 });
    await stalePoll;
    expect(request).toHaveBeenCalledWith("rtcRestart", expect.objectContaining({ generation: 2, iceRestart: true }));
    expect(rtc.allowsInput("data", 1) || rtc.allowsInput("data", 2) || rtc.allowsInput("L3")).toBe(false);
    for (const action of ["poll", "restart", "answer", "ice", "close"]) await expect(signal(action)).rejects.toMatchObject({ status: 409 });
    rtc.onEvent({ type: "securityError", generation: 1 });
    rtc.onEvent({ type: "candidate", generation: 1, candidate: value });
    await expect(signal("poll", { cursor: 0, generation: 2 })).resolves.toMatchObject({ candidates: [], state: "switching" });
    await signal("answer", { generation: 2, sdpAnswer: description(false, 2) });
    rtc.onEvent({ ...selectedPair, generation: 2, local: "relay" });
    await vi.advanceTimersByTimeAsync(0);
    expect(rtc.state).toBe("L2");
  });

  it("cancels a long poll on path change without touching the peer", async () => {
    await connected();
    const cursor = (await signal("poll", { cursor: 0 }) as { cursor: number }).cursor;
    const abort = new AbortController();
    const poll = rtc.signal(owner, "poll", { simulatorID, generation: 1, cursor }, abort.signal);
    abort.abort();
    await expect(poll).rejects.toThrow();
    expect(rtc.state).toBe("L1");
    const next = signal("poll", { cursor });
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(next).resolves.toMatchObject({ cursor, candidates: [], state: "L1" });
  });

  it("binds ufrag and counts SDP plus trickle candidates together", async () => {
    await signal("open");
    await signal("answer", { sdpAnswer: description() + "a=" + candidate });
    for (const bad of [{ candidate }, { candidate, ufrag: "other" }, { candidate: candidate + " ufrag other", ufrag: "ios1" }]) {
      await expect(signal("ice", bad)).rejects.toThrow();
    }
    for (let i = 1; i < MAX_CANDIDATES; i++) await signal("ice", { candidate: { candidate, ufrag: "ios1" } });
    await expect(signal("ice", { candidate, ufrag: "ios1" })).rejects.toMatchObject({ status: 429 });
    expect(request.mock.calls.filter(([type]) => type === "rtcIce")).toHaveLength(MAX_CANDIDATES - 1);
  });

  it.each([{ ...selectedPair, dtlsVersion: "1.0" }, { ...selectedPair, remoteFingerprint: localFingerprint },
    { ...selectedPair, localFingerprint: remoteFingerprint }, { type: "securityError", generation: 1 } as const])(
    "closes on handshake/security errors without falling back", async (event) => {
      await signal("open"); await answer();
      rtc.onEvent(event);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(rtc.state).toBe("closed");
      expect(terminate).toHaveBeenCalledOnce();
      expect(request.mock.calls.map(([type]) => type)).not.toContain("rtcClose");
      expect(rtc.allowsInput("L3")).toBe(false);
    });

  it("prevents a delayed fallback acknowledgement from reviving a failed session", async () => {
    await connected();
    let ack!: () => void;
    request.mockImplementationOnce(() => new Promise((resolve) => { ack = () => resolve({}); }));
    const close = signal("close", { fallbackToL3: true });
    rtc.onEvent({ type: "securityError", generation: 1 });
    ack();
    await expect(close).rejects.toMatchObject({ status: 410 });
    expect(rtc.state).toBe("closed");
  });

  it("pins the peer certificate across ICE restart", async () => {
    await connected();
    await signal("restart");
    await expect(signal("answer", { generation: 2, sdpAnswer: description(false, 2).replace(remoteFingerprint, localFingerprint) }))
      .rejects.toMatchObject({ code: "rtc_security_error" });
    expect(rtc.state).toBe("closed");
  });

  it("does not expose raw SDP or secrets thrown by the helper", async () => {
    request.mockRejectedValueOnce(new Error("secret-credential-" + description()));
    await expect(signal("open")).rejects.toMatchObject({ code: "rtc_closed", message: "RTC 会话已关闭" });
    expect(rtc.state).toBe("closed");
  });
});
