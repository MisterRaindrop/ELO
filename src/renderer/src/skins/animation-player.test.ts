import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnimationPlayer, type FrameDecoder } from "./animation-player";

function frame(duration = 100000): VideoFrame { return { duration, close: vi.fn() } as unknown as VideoFrame; }
function decoder(): FrameDecoder { return { close: vi.fn(), decode: vi.fn(async () => ({ image: frame(), complete: true })) }; }
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
describe("background animation lifetime", () => {
  it("freezes without decoding, resumes at the next frame, and releases caches on each loop", async () => {
    const first = decoder(), second = decoder(), draw = vi.fn(), error = vi.fn();
    const open = vi.fn().mockResolvedValueOnce(first).mockResolvedValue(second);
    const player = new AnimationPlayer(open, 3, draw, error);
    await vi.advanceTimersByTimeAsync(500); expect(open).not.toHaveBeenCalled();
    player.setPlaying(true); await vi.advanceTimersByTimeAsync(0);
    expect(draw).toHaveBeenLastCalledWith(expect.anything(), 0);
    expect(draw.mock.calls[0][0].close).toHaveBeenCalledOnce();
    player.setPlaying(false);
    expect(first.close).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2000); expect(draw).toHaveBeenCalledOnce();
    player.setPlaying(true); await vi.advanceTimersByTimeAsync(0);
    expect(draw).toHaveBeenLastCalledWith(expect.anything(), 1);
    await vi.advanceTimersByTimeAsync(100);
    expect(draw).toHaveBeenLastCalledWith(expect.anything(), 2);
    expect(second.close).toHaveBeenCalledOnce();
    player.dispose(); await vi.advanceTimersByTimeAsync(2000);
    expect(draw).toHaveBeenCalledTimes(3); expect(error).not.toHaveBeenCalled();
  });
  it("discards and closes late frames after pause, and never paints a replaced skin", async () => {
    const d = decoder(), draw = vi.fn(), late = frame();
    let resolve!: (result: { image: VideoFrame; complete: boolean }) => void;
    vi.mocked(d.decode).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const player = new AnimationPlayer(async () => d, 3, draw, vi.fn());
    player.setPlaying(true); await vi.advanceTimersByTimeAsync(0);
    player.dispose(); resolve({ image: late, complete: true }); await vi.advanceTimersByTimeAsync(0);
    expect(late.close).toHaveBeenCalledOnce(); expect(draw).not.toHaveBeenCalled(); expect(d.close).toHaveBeenCalledOnce();
  });
  it("serializes rapid pause/resume even if opening a decoder is still pending", async () => {
    let ready!: (decoder: FrameDecoder) => void;
    const late = decoder(), next = decoder(), draw = vi.fn();
    const open = vi.fn().mockImplementationOnce(() => new Promise((resolve) => { ready = resolve; })).mockResolvedValue(next);
    const player = new AnimationPlayer(open, 3, draw, vi.fn());
    player.setPlaying(true); await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 10; i++) { player.setPlaying(false); player.setPlaying(true); }
    expect(open).toHaveBeenCalledOnce();
    ready(late); await vi.advanceTimersByTimeAsync(1);
    expect(late.close).toHaveBeenCalledOnce(); expect(open).toHaveBeenCalledTimes(2);
    expect(draw).toHaveBeenCalledOnce(); player.dispose();
  });
  it("stops once on corrupt frames, including a failed draw, without leaking or retrying forever", async () => {
    const d = decoder(), error = vi.fn(), image = frame();
    vi.mocked(d.decode).mockResolvedValue({ image, complete: true });
    const player = new AnimationPlayer(async () => d, 3, () => { throw new Error("damaged frame"); }, error);
    player.setPlaying(true); await vi.advanceTimersByTimeAsync(2000);
    player.setPlaying(false); player.setPlaying(true); await vi.advanceTimersByTimeAsync(2000);
    expect(error).toHaveBeenCalledOnce(); expect(image.close).toHaveBeenCalledOnce(); expect(d.close).toHaveBeenCalledOnce();
    player.dispose(); expect(d.close).toHaveBeenCalledOnce();
  });
});
