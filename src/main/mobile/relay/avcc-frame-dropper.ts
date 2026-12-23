export const MAX_RECORD_BYTES = 4_000_000;
const HEADER_BYTES = 16;

export class AvccFrameDropper {
  private readonly header = Buffer.alloc(HEADER_BYTES);
  private headerBytes = 0;
  private record?: Buffer;
  private recordBytes = 0;
  private latestConfig?: Buffer;
  private configDelivered = false;
  private droppingUntilKeyframe = false;
  private awaitingConfig = false;
  private stopped = false;
  private epoch = 0;
  private readonly counts = { droppedFrames: 0, emittedFrames: 0, configResends: 0 };
  private readonly highWaterBytes: number;
  private readonly lowWaterBytes: number;

  constructor(private readonly getBacklogBytes: () => number,
    private readonly emit: (record: Buffer) => void,
    { highWaterBytes = 128 * 1024, lowWaterBytes = 32 * 1024 } = {}) {
    if (!Number.isSafeInteger(highWaterBytes) || !Number.isSafeInteger(lowWaterBytes)
      || lowWaterBytes < 0 || highWaterBytes <= lowWaterBytes) throw new RangeError("Invalid AVCC watermarks");
    this.highWaterBytes = highWaterBytes;
    this.lowWaterBytes = lowWaterBytes;
  }

  get configEpoch(): number { return this.epoch; }
  get metrics() { return { ...this.counts }; }

  push(chunk: Buffer): void {
    for (let offset = 0; offset < chunk.length && !this.stopped;) {
      if (!this.record) {
        const end = Math.min(chunk.length, offset + HEADER_BYTES - this.headerBytes);
        this.headerBytes += chunk.copy(this.header, this.headerBytes, offset, end);
        offset = end;
        if (this.headerBytes < HEADER_BYTES) return;
        const length = this.header.readUInt32BE(0);
        if (length > MAX_RECORD_BYTES) {
          this.dispose();
          throw new RangeError(`AVCC record exceeds ${MAX_RECORD_BYTES} bytes`);
        }
        this.record = Buffer.allocUnsafe(HEADER_BYTES + length);
        this.header.copy(this.record);
        this.recordBytes = HEADER_BYTES;
        this.headerBytes = 0;
      }
      const end = Math.min(chunk.length, offset + this.record.length - this.recordBytes);
      this.recordBytes += chunk.copy(this.record, this.recordBytes, offset, end);
      offset = end;
      if (this.recordBytes === this.record.length) {
        const record = this.record;
        this.record = undefined;
        this.accept(record);
      }
    }
  }

  finish(): void {
    const incomplete = this.headerBytes !== 0 || this.record !== undefined;
    this.dispose();
    if (incomplete) throw new Error("Incomplete AVCC record");
  }

  dispose(): void {
    this.stopped = true;
    this.headerBytes = this.recordBytes = 0;
    this.latestConfig = this.record = undefined;
  }

  private accept(record: Buffer): void {
    const flags = record.readUInt32BE(4);
    const backlog = this.getBacklogBytes();
    if (backlog >= this.highWaterBytes) {
      this.droppingUntilKeyframe = true;
      this.configDelivered = false;
    }
    if (flags & 1) {
      // Flags are transport metadata. Only the dimensions and avcC bytes define an epoch.
      if (!this.latestConfig || !record.subarray(8).equals(this.latestConfig.subarray(8))) this.epoch++;
      this.latestConfig = record;
      this.configDelivered = false;
      this.awaitingConfig = false;
      if (!this.droppingUntilKeyframe) {
        this.emit(record);
        this.configDelivered = true;
      }
      return;
    }
    if (this.latestConfig &&
        (record.readUInt32BE(8) !== this.latestConfig.readUInt32BE(8) ||
         record.readUInt32BE(12) !== this.latestConfig.readUInt32BE(12))) {
      this.droppingUntilKeyframe = true;
      this.awaitingConfig = true;
      this.configDelivered = false;
    }
    if (this.droppingUntilKeyframe) {
      if (this.awaitingConfig || !this.latestConfig || !(flags & 2) || backlog > this.lowWaterBytes) {
        this.counts.droppedFrames++;
        return;
      }
      // A dropped access unit invalidates the downstream decode chain even if
      // it already received this configuration. Always replay it before the IDR.
      if (!this.configDelivered) {
        this.emit(this.latestConfig);
        this.counts.configResends++;
        this.configDelivered = true;
      }
      this.droppingUntilKeyframe = false;
    }
    this.emit(record);
    this.counts.emittedFrames++;
  }
}
