/**
 * Compact ISO/IEC 18004 QR Code (Byte mode, Error Correction Level M, Versions 1–20)
 * SVG renderer with zero external dependencies.
 * Supports payloads up to 666 UTF-8 bytes (covering `elo-uplink://pair/v1?...` URIs).
 */

import { useMemo } from "react";

// ECC Level M table for Versions 1..20: [totalCodewords, ecCodewordsPerBlock, group1Blocks, group1Data, group2Blocks, group2Data]
const VERSION_TABLE_M: ReadonlyArray<readonly [number, number, number, number, number, number]> = [
  [0, 0, 0, 0, 0, 0], // dummy 0
  [26, 10, 1, 16, 0, 0], // V1
  [44, 16, 1, 28, 0, 0], // V2
  [70, 26, 1, 44, 0, 0], // V3
  [100, 18, 2, 32, 0, 0], // V4
  [134, 24, 2, 43, 0, 0], // V5
  [172, 16, 4, 27, 0, 0], // V6
  [196, 18, 4, 31, 0, 0], // V7
  [242, 22, 2, 38, 2, 39], // V8
  [292, 22, 3, 36, 2, 37], // V9
  [346, 26, 4, 43, 1, 44], // V10
  [404, 30, 1, 50, 4, 51], // V11
  [466, 22, 6, 36, 2, 37], // V12
  [532, 22, 8, 37, 1, 38], // V13
  [581, 24, 4, 40, 5, 41], // V14
  [655, 24, 5, 41, 5, 42], // V15
  [733, 28, 7, 45, 3, 46], // V16
  [815, 28, 10, 46, 1, 47], // V17
  [901, 26, 9, 43, 4, 44], // V18
  [991, 26, 3, 44, 11, 45], // V19
  [1085, 26, 3, 41, 13, 42], // V20
];

const ALIGNMENT_POSITIONS: ReadonlyArray<readonly number[]> = [
  [], // 0
  [], // V1
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
  [6, 26, 50, 74],
  [6, 30, 54, 78],
  [6, 30, 56, 82],
  [6, 30, 58, 86],
  [6, 34, 62, 90],
];

function gfMultiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function rsGenerator(degree: number): Uint8Array {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < degree; j += 1) {
      result[j] = gfMultiply(result[j], root);
      if (j + 1 < degree) result[j] ^= result[j + 1];
    }
    root = gfMultiply(root, 0x02);
  }
  return result;
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGenerator(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    for (let j = 0; j < ecCount; j += 1) {
      rem[j] ^= gfMultiply(gen[j], factor);
    }
  }
  return rem;
}

function selectVersion(byteLen: number): number {
  for (let v = 1; v < VERSION_TABLE_M.length; v += 1) {
    const [, , g1b, g1d, g2b, g2d] = VERSION_TABLE_M[v];
    const dataCodewords = g1b * g1d + g2b * g2d;
    const countBits = v <= 9 ? 8 : 16;
    const requiredBits = 4 + countBits + byteLen * 8;
    if (requiredBits <= dataCodewords * 8) return v;
  }
  throw new Error("QR payload exceeds maximum supported length");
}

function appendBits(bits: number[], value: number, len: number): void {
  for (let i = len - 1; i >= 0; i -= 1) {
    bits.push((value >>> i) & 1);
  }
}

function encodeCodewords(bytes: Uint8Array, version: number): Uint8Array {
  const [, ecPerBlock, g1b, g1d, g2b, g2d] = VERSION_TABLE_M[version];
  const totalData = g1b * g1d + g2b * g2d;
  const bits: number[] = [];
  // Byte mode indicator (0100)
  appendBits(bits, 0b0100, 4);
  appendBits(bits, bytes.length, version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i += 1) {
    appendBits(bits, bytes[i], 8);
  }
  const capacityBits = totalData * 8;
  appendBits(bits, 0, Math.min(4, capacityBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const data = new Uint8Array(totalData);
  const usedBytes = bits.length / 8;
  for (let i = 0; i < usedBytes; i += 1) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) b = (b << 1) | bits[i * 8 + j];
    data[i] = b;
  }
  for (let i = usedBytes, pad = 0; i < totalData; i += 1, pad ^= 1) {
    data[i] = pad === 0 ? 0xec : 0x11;
  }

  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < g1b; i += 1) {
    const block = data.subarray(offset, offset + g1d);
    offset += g1d;
    dataBlocks.push(block);
    ecBlocks.push(rsRemainder(block, ecPerBlock));
  }
  for (let i = 0; i < g2b; i += 1) {
    const block = data.subarray(offset, offset + g2d);
    offset += g2d;
    dataBlocks.push(block);
    ecBlocks.push(rsRemainder(block, ecPerBlock));
  }

  const out: number[] = [];
  const maxDataLen = Math.max(g1d, g2d);
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) out.push(block[i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i += 1) {
    for (const ec of ecBlocks) {
      out.push(ec[i]);
    }
  }
  return new Uint8Array(out);
}

function formatBitsM(mask: number): number {
  // ECC Level M indicator = 00
  const data = (0b00 << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function versionBits(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  }
  return (version << 12) | rem;
}

function maskPredicate(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function penaltyScore(modules: Uint8Array, size: number): number {
  let score = 0;
  const at = (r: number, c: number): number => modules[r * size + c];

  // Rule 1: adjacent modules in row/column
  for (let r = 0; r < size; r += 1) {
    let run = 1;
    for (let c = 1; c < size; c += 1) {
      if (at(r, c) === at(r, c - 1)) {
        run += 1;
      } else {
        if (run >= 5) score += run - 2;
        run = 1;
      }
    }
    if (run >= 5) score += run - 2;
  }
  for (let c = 0; c < size; c += 1) {
    let run = 1;
    for (let r = 1; r < size; r += 1) {
      if (at(r, c) === at(r - 1, c)) {
        run += 1;
      } else {
        if (run >= 5) score += run - 2;
        run = 1;
      }
    }
    if (run >= 5) score += run - 2;
  }

  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = at(r, c);
      if (v === at(r, c + 1) && v === at(r + 1, c) && v === at(r + 1, c + 1)) {
        score += 3;
      }
    }
  }

  // Rule 4: dark ratio balance
  let dark = 0;
  for (let i = 0; i < modules.length; i += 1) dark += modules[i];
  const k = Math.floor(Math.abs(dark * 20 - modules.length * 10) / modules.length);
  score += k * 10;
  return score;
}

export interface QrMatrix {
  version: number;
  size: number;
  modules: Uint8Array;
}

export function generateQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const version = selectVersion(bytes.length);
  const size = version * 4 + 17;
  const base = new Uint8Array(size * size);
  const isFunction = new Uint8Array(size * size);

  const setFn = (r: number, c: number, dark: boolean): void => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    base[r * size + c] = dark ? 1 : 0;
    isFunction[r * size + c] = 1;
  };

  // Timing patterns
  for (let i = 0; i < size; i += 1) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // Finder patterns + separators
  const drawFinder = (cr: number, cc: number): void => {
    for (let dr = -4; dr <= 4; dr += 1) {
      for (let dc = -4; dc <= 4; dc += 1) {
        const dist = Math.max(Math.abs(dr), Math.abs(dc));
        setFn(cr + dr, cc + dc, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(3, size - 4);
  drawFinder(size - 4, 3);

  // Alignment patterns
  const align = ALIGNMENT_POSITIONS[version];
  for (let i = 0; i < align.length; i += 1) {
    for (let j = 0; j < align.length; j += 1) {
      if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) {
        continue;
      }
      const cr = align[i];
      const cc = align[j];
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          setFn(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  // Reserve format info & dark module (never overwrite timing row/col 6!)
  for (let i = 0; i <= 8; i += 1) {
    if (i === 6) continue;
    setFn(8, i, false);
    setFn(i, 8, false);
  }
  for (let i = 0; i < 8; i += 1) {
    setFn(8, size - 1 - i, false);
    setFn(size - 1 - i, 8, false);
  }
  setFn(size - 8, 8, true);

  // Version info (>= V7)
  if (version >= 7) {
    const vBits = versionBits(version);
    for (let i = 0; i < 18; i += 1) {
      const bit = ((vBits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFn(a, b, bit);
      setFn(b, a, bit);
    }
  }

  // Place data + EC bits in zigzag columns
  const codewords = encodeCodewords(bytes, version);
  let bitIdx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const c = right - j;
        const upward = ((right + 1) & 2) === 0;
        const r = upward ? size - 1 - vert : vert;
        const idx = r * size + c;
        if (!isFunction[idx]) {
          let dark = false;
          if (bitIdx < codewords.length * 8) {
            dark = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) !== 0;
          }
          base[idx] = dark ? 1 : 0;
          bitIdx += 1;
        }
      }
    }
  }

  // Evaluate all 8 masks and pick lowest penalty
  let bestModules = new Uint8Array(base);
  let bestScore = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = new Uint8Array(base);
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        const idx = r * size + c;
        if (!isFunction[idx] && maskPredicate(mask, r, c)) {
          candidate[idx] ^= 1;
        }
      }
    }
    // Draw format bits
    const fBits = formatBitsM(mask);
    const setFmt = (r: number, c: number, bitIndex: number): void => {
      candidate[r * size + c] = ((fBits >>> bitIndex) & 1);
    };
    for (let i = 0; i <= 5; i += 1) setFmt(8, i, 14 - i);
    setFmt(8, 7, 8);
    setFmt(8, 8, 7);
    setFmt(7, 8, 6);
    for (let i = 0; i < 6; i += 1) setFmt(5 - i, 8, 5 - i);
    for (let i = 0; i < 8; i += 1) setFmt(8, size - 1 - i, i);
    for (let i = 0; i < 7; i += 1) setFmt(size - 7 + i, 8, 8 + i);
    candidate[(size - 8) * size + 8] = 1;

    const score = penaltyScore(candidate, size);
    if (score < bestScore) {
      bestScore = score;
      bestModules = candidate;
    }
  }

  return { version, size, modules: bestModules };
}

export function QrCodeSvg({
  value,
  pixelSize = 200,
  label = "QR Code",
}: {
  value: string;
  pixelSize?: number;
  label?: string;
}): React.JSX.Element | null {
  const pathData = useMemo(() => {
    try {
      const { size, modules } = generateQrMatrix(value);
      const quiet = 4;
      const viewSize = size + quiet * 2;
      const parts: string[] = [];
      for (let r = 0; r < size; r += 1) {
        for (let c = 0; c < size; c += 1) {
          if (modules[r * size + c]) {
            parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
          }
        }
      }
      return { viewSize, d: parts.join("") };
    } catch {
      return undefined;
    }
  }, [value]);

  if (!pathData) {
    return (
      <p className="dialog-warning" role="status" data-testid="oob-pairing-qr-fallback">
        QR payload is too long to encode; copy and paste the pairing URI instead.
      </p>
    );
  }

  return (
    <svg
      role="img"
      aria-label={label}
      data-testid="oob-pairing-qr"
      width={pixelSize}
      height={pixelSize}
      viewBox={`0 0 ${pathData.viewSize} ${pathData.viewSize}`}
      shapeRendering="crispEdges"
      style={{ background: "#ffffff", borderRadius: 8, display: "block" }}
    >
      <rect width={pathData.viewSize} height={pathData.viewSize} fill="#ffffff" />
      <path d={pathData.d} fill="#000000" />
    </svg>
  );
}
