import { validateAnimation } from "../../../shared/skin-media";

export const ANIMATION_UNAVAILABLE = "当前环境无法播放此格式，已保留静态封面 / Animation unavailable; showing its poster";
export async function openAnimation(bytes: Uint8Array<ArrayBuffer>): Promise<ImageDecoder> {
  const info = validateAnimation(bytes);
  if (typeof ImageDecoder === "undefined" || !await ImageDecoder.isTypeSupported(info.mime)) throw new Error(ANIMATION_UNAVAILABLE);
  const decoder = new ImageDecoder({ data: bytes, type: info.mime, preferAnimation: true });
  try {
    await Promise.all([decoder.tracks.ready, decoder.completed]);
    const track = decoder.tracks.selectedTrack;
    if (!track?.animated || track.frameCount !== info.frames) throw new Error(ANIMATION_UNAVAILABLE);
    return decoder;
  } catch (error) { decoder.close(); throw error; }
}

export type FrameDecoder = Pick<ImageDecoder, "decode" | "close">;
// Only one decode is in flight, frames are closed as soon as painted, and
// pausing releases the codec while retaining the canvas and next frame index.
// Wallpaper playback deliberately loops, regardless of a GIF's finite count.
export class AnimationPlayer {
  private decoder?: FrameDecoder;
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private disposed = false;
  private failed = false;
  private inFlight = false;
  private generation = 0;
  private index = 0;
  constructor(
    private readonly factory: () => Promise<FrameDecoder>,
    private readonly frameCount: number,
    private readonly draw: (frame: VideoFrame, index: number) => void,
    private readonly onError: (error: unknown) => void,
  ) {}

  setPlaying(value: boolean): void {
    if (this.disposed || this.failed || this.running === value) return;
    this.running = value;
    if (value) this.schedule(0);
    else {
      this.generation++;
      clearTimeout(this.timer); this.timer = undefined;
      this.decoder?.close(); this.decoder = undefined;
    }
  }
  dispose(): void { this.setPlaying(false); this.disposed = true; }

  private schedule(delay: number): void {
    if (!this.running || this.disposed || this.failed || this.inFlight || this.timer !== undefined) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.tick(); }, delay);
  }
  private async tick(): Promise<void> {
    if (!this.running || this.disposed || this.failed || this.inFlight) return;
    this.inFlight = true;
    const generation = this.generation;
    let delay = 0;
    const current = (): boolean => !this.disposed && this.running && generation === this.generation;
    try {
      if (!this.decoder) {
        const opened = await this.factory();
        if (!current()) { opened.close(); return; }
        this.decoder = opened;
      }
      const { image } = await this.decoder.decode({ frameIndex: this.index, completeFramesOnly: true });
      try {
        if (!current()) return;
        this.draw(image, this.index);
        delay = image.duration && image.duration > 0 ? Math.max(20, image.duration / 1000) : 100;
        this.index = (this.index + 1) % this.frameCount;
        // Also release implementation-owned frame caches at every loop.
        if (this.index === 0) { this.decoder.close(); this.decoder = undefined; }
      } finally { image.close(); }
    } catch (error) {
      if (current()) {
        this.failed = true;
        this.decoder?.close(); this.decoder = undefined;
        this.onError(error);
      }
    } finally {
      this.inFlight = false;
      this.schedule(generation === this.generation ? delay : 0);
    }
  }
}
