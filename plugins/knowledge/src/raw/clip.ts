// Tool output over 4 KB keeps its first and last 2 KB (DESIGN §8.2 精简). Sizes are UTF-8 bytes;
// a cut never splits a character or a redaction marker.

export const CLIP_LIMIT = 4096;
export const CLIP_KEEP = 2048;

/** Before redaction: a generous window around the parts `clipMiddle` keeps, so redacting a 50 MB
 * output does not cost 50 MB of regex work. A secret that crosses this cut lies outside what is kept. */
export const PRECLIP_KEEP = 64 * 1024;

export function preclip(text: string): string {
  if (text.length <= PRECLIP_KEEP * 2 + 1024) return text;
  return `${text.slice(0, PRECLIP_KEEP)}\n${text.slice(-PRECLIP_KEEP)}`;
}

export function clipMiddle(text: string, limit = CLIP_LIMIT, keep = CLIP_KEEP, originalBytes?: number): string {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= limit) return text;
  const head = avoidMarkerCut(headBytes(text, keep), "head");
  const tail = avoidMarkerCut(tailBytes(text, keep), "tail");
  const total = originalBytes && originalBytes > bytes ? originalBytes : bytes;
  const dropped = Math.max(0, total - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8"));
  return `${head}\n…[省略 ${dropped} 字节]…\n${tail}`;
}

function charBytes(code: number): number {
  return code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
}

function headBytes(text: string, max: number): string {
  let bytes = 0;
  let index = 0;
  while (index < text.length) {
    const code = text.codePointAt(index) ?? 0;
    const size = charBytes(code);
    if (bytes + size > max) break;
    bytes += size;
    index += code > 0xffff ? 2 : 1;
  }
  return text.slice(0, index);
}

function tailBytes(text: string, max: number): string {
  let bytes = 0;
  let index = text.length;
  while (index > 0) {
    const low = text.charCodeAt(index - 1);
    const pair = isLowSurrogate(low) && index > 1 && isHighSurrogate(text.charCodeAt(index - 2));
    const code = pair ? text.codePointAt(index - 2) ?? 0 : low;
    const size = charBytes(code);
    if (bytes + size > max) break;
    bytes += size;
    index -= pair ? 2 : 1;
  }
  return text.slice(index);
}

function avoidMarkerCut(part: string, side: "head" | "tail"): string {
  if (side === "head") {
    const open = part.lastIndexOf("[已");
    if (open >= 0 && open > part.length - 40 && !part.slice(open).includes("]")) return part.slice(0, open);
    return part;
  }
  const close = part.indexOf("]");
  const open = part.indexOf("[");
  if (close >= 0 && close < 40 && (open < 0 || open > close) && !/\s/u.test(part.slice(0, close))) return part.slice(close + 1);
  return part;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}
