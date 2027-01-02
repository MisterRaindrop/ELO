// The network between two machines of the lab: a TCP forwarder whose link can be broken on purpose.
import { createServer, connect, type AddressInfo, type Socket } from "node:net";

export type Fault =
  /** Every connection is reset and new ones are closed at once, like a cable pulled or Wi-Fi turned off. */
  | "cut"
  /** Nothing arrives and nothing is refused: a VPN or NAT that silently forgot the connection. */
  | "blackhole"
  /** The host hears us but its answers are lost: what was sent has happened and nobody knows. */
  | "mute"
  /** What we send is lost: it never happened. */
  | "deaf";

export class Link {
  private readonly pairs = new Set<[Socket, Socket]>();
  private fault: Fault | null = null;
  private delayMs = 0;
  private upstream: number;
  private readonly server = createServer((near) => this.accept(near));

  private constructor(upstream: number) {
    this.upstream = upstream;
  }

  static async open(upstream: number): Promise<Link> {
    const link = new Link(upstream);
    await new Promise<void>((resolve, reject) => {
      link.server.once("error", reject).listen(0, "127.0.0.1", resolve);
    });
    return link;
  }

  get port(): number {
    return (this.server.address() as AddressInfo).port;
  }

  /** A restarted container publishes another port; the address the app knows stays the same. */
  retarget(upstream: number): void {
    this.upstream = upstream;
  }

  break(fault: Fault): void {
    this.fault = fault;
    if (fault === "cut") this.reset();
    else for (const pair of this.pairs) this.hold(pair);
  }

  heal(): void {
    this.fault = null;
    for (const pair of this.pairs) for (const socket of pair) socket.resume();
  }

  /** One-way delay added to every chunk. */
  slow(delayMs: number): void {
    this.delayMs = delayMs;
  }

  async close(): Promise<void> {
    this.reset();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private stuck(pair: [Socket, Socket]): Socket[] {
    if (this.fault === "blackhole") return pair;
    if (this.fault === "deaf") return [pair[0]];
    return this.fault === "mute" ? [pair[1]] : [];
  }

  private hold(pair: [Socket, Socket]): void {
    for (const socket of this.stuck(pair)) socket.pause();
  }

  private reset(): void {
    for (const pair of this.pairs) for (const socket of pair) socket.resetAndDestroy();
    this.pairs.clear();
  }

  private accept(near: Socket): void {
    near.on("error", () => undefined);
    if (this.fault === "cut") {
      near.resetAndDestroy();
      return;
    }
    const far = connect({ host: "127.0.0.1", port: this.upstream });
    const pair: [Socket, Socket] = [near, far];
    this.pairs.add(pair);
    this.pipe(near, far, pair);
    this.pipe(far, near, pair);
    this.hold(pair);
  }

  private pipe(from: Socket, to: Socket, pair: [Socket, Socket]): void {
    from.setNoDelay(true);
    from.on("error", () => undefined);
    const later = (run: () => void) => {
      if (this.delayMs) setTimeout(run, this.delayMs);
      else run();
    };
    from.on("data", (chunk: Buffer) =>
      later(() => {
        if (!to.destroyed && !to.write(chunk)) {
          from.pause();
          to.once("drain", () => {
            if (!this.stuck(pair).includes(from)) from.resume();
          });
        }
      }),
    );
    from.on("close", () => {
      this.pairs.delete(pair);
      later(() => to.destroy());
    });
  }
}
