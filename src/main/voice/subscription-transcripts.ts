import { randomUUID } from "node:crypto";
import { redactVoiceSecrets, type VoiceLivePayload } from "../../shared/voice";

type Role = "user" | "assistant";
interface Segment { id: string; role: Role; text: string }

/** Codex releases expose flat transcripts, canonical items, or both. Pick one
 * stream per call so mirrored notifications never duplicate spoken words. */
export class SubscriptionTranscripts {
  private stream?: "flat" | "canonical";
  private readonly items = new Map<string, Segment>();
  private readonly active = new Map<Role, Segment>();

  constructor(private readonly emit: (event: VoiceLivePayload) => void) {}

  receive(method: string, params: any): void {
    if (method === "thread/realtime/transcript/delta" || method === "thread/realtime/transcript/done") {
      if (this.stream === "canonical" || !this.isRole(params?.role)) return;
      const done = method.endsWith("/done");
      const text = done ? params.text : params.delta;
      if (typeof text !== "string" || !text) return;
      this.stream = "flat";
      const role = params.role;
      const segment = this.active.get(role) ?? { id: `flat-${randomUUID()}`, role, text: "" };
      segment.text = (done ? text : segment.text + text).slice(0, 40_000);
      this.publish(segment);
      // Input and output can overlap; completing one must not split the other.
      if (done) this.active.delete(role);
      else this.active.set(role, segment);
      return;
    }

    if (this.stream === "flat") return;
    if (method === "thread/realtime/item/started" || method === "thread/realtime/item/completed") {
      const item = params?.item;
      if (item?.type !== "transcriptSegment" || !this.isRole(item.role) || typeof item.id !== "string" || typeof item.text !== "string") return;
      this.stream = "canonical";
      const segment = { id: item.id, role: item.role, text: item.text.slice(0, 40_000) };
      this.items.set(segment.id, segment);
      this.publish(segment);
      if (this.items.size > 600) this.items.delete(this.items.keys().next().value!);
    } else if (method === "thread/realtime/item/transcript/delta") {
      const segment = this.items.get(params?.itemId);
      if (!segment || typeof params.delta !== "string") return;
      segment.text = (segment.text + params.delta).slice(0, 40_000);
      this.publish(segment);
    }
  }

  private isRole(value: unknown): value is Role { return value === "user" || value === "assistant"; }

  private publish(segment: Segment): void {
    this.emit({ type: "transcript", itemId: segment.id, role: segment.role, text: redactVoiceSecrets(segment.text) });
  }
}
