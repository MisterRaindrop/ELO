import { StringDecoder } from "node:string_decoder";
import { describe, expect, it, vi } from "vitest";
import {
  createIncrementalNdjsonFramer,
  createNdjsonParser,
  encodeNdjson,
  NdjsonLineTooLongError,
  type IncrementalNdjsonFramerOptions,
  type NdjsonRejectedRecord,
} from "./ndjson-framer";

function fixture(options?: IncrementalNdjsonFramerOptions) {
  const records: Array<[unknown, string]> = [];
  const rejected: NdjsonRejectedRecord[] = [];
  const framer = createIncrementalNdjsonFramer(
    (record, line) => records.push([record, line]),
    (rejection) => rejected.push(rejection),
    options,
  );
  return { framer, records, rejected };
}

describe("incremental NDJSON framing", () => {
  it("frames decoded UTF-8 split inside code points, CRLF, and multiple records per chunk", () => {
    const { framer, records, rejected } = fixture();
    const decoder = new StringDecoder("utf8");
    const first = '{"text":"雪🙂"}\r';
    const bytes = Buffer.from(first);
    for (const byte of bytes) framer.feed(decoder.write(Buffer.from([byte])));
    expect(records).toEqual([]);

    framer.feed(decoder.end(Buffer.from("\n\n \t\r\ntrue\nnull\n")));
    expect(records).toEqual([[{ text: "雪🙂" }, first], [true, "true"], [null, "null"]]);
    expect(rejected).toEqual([]);
  });

  it("filters raw lines before parsing, reports bad JSON, and continues in order", () => {
    const acceptLine = vi.fn((line: string) => !line.startsWith("skip"));
    const { framer, records, rejected } = fixture({ acceptLine });
    framer.feed('1\nskip this non-JSON line\n{"missing":}\n2\n');

    expect(records).toEqual([[1, "1"], [2, "2"]]);
    expect(rejected).toEqual([{ kind: "invalid-json", line: '{"missing":}', error: expect.any(SyntaxError) }]);
    expect(acceptLine.mock.calls).toEqual([["1"], ["skip this non-JSON line"], ['{"missing":}'], ["2"]]);
  });

  it("accepts the exact UTF-8 byte limit and discards each oversized line once", () => {
    const { framer, records, rejected } = fixture({ maxLineBytes: 6 });
    framer.feed('"éé');
    framer.feed('"\n"éé');
    framer.feed('é"');
    framer.feed("discarded continuation");
    framer.feed('\ntrue\n"éééé"\n0\n');

    expect(records).toEqual([["éé", '"éé"'], [true, "true"], [0, "0"]]);
    expect(rejected).toEqual([
      { kind: "line-too-long", maxLineBytes: 6, observedBytes: 8, prefix: '"ééé"' },
      { kind: "line-too-long", maxLineBytes: 6, observedBytes: 10, prefix: '"éééé"' },
    ]);
  });

  it("retains at most 64 KiB of diagnostic prefix across fragments", () => {
    const prefix = "é".repeat(32 * 1024);
    const { framer, records, rejected } = fixture({ maxLineBytes: 65_537 });
    framer.feed(prefix);
    framer.feed("é\n1\n");
    framer.feed(`${prefix}é\n2\n`);

    expect(records).toEqual([[1, "1"], [2, "2"]]);
    expect(rejected).toEqual(Array.from({ length: 2 }, () => ({
      kind: "line-too-long", maxLineBytes: 65_537, observedBytes: 65_538, prefix,
    })));
  });

  it("keeps queued records ahead of new bytes when the consumer pauses again during resume", () => {
    let paused = false;
    const received: unknown[] = [];
    const reject = vi.fn();
    const framer = createIncrementalNdjsonFramer((record) => {
      received.push(record);
      if (record === 1 || record === 2) paused = true;
    }, reject, { shouldPause: () => paused });

    framer.feed('1\n2\n{"id":');
    framer.feed('3}\n4\n{"id":');
    framer.resume();
    expect(received).toEqual([1]);

    paused = false;
    framer.resume();
    expect(received).toEqual([1, 2]);

    paused = false;
    framer.feed("5}\n6\n");
    expect(received).toEqual([1, 2, { id: 3 }, 4]);
    framer.resume();
    framer.resume();
    expect(received).toEqual([1, 2, { id: 3 }, 4, { id: 5 }, 6]);
    expect(reject).not.toHaveBeenCalled();
  });

  it("drops a paused suffix beyond its byte budget and resumes at the next delimiter", () => {
    let paused = true;
    const { framer, records, rejected } = fixture({ maxLineBytes: 16, shouldPause: () => paused });
    const oversized = "é".repeat(32 * 1024 + 1);
    framer.feed(`1\n2\n${oversized}`);
    framer.feed("discard this too");
    framer.feed("\n3\n4");
    expect(records).toEqual([[1, "1"]]);

    paused = false;
    framer.resume();
    expect(records).toEqual([[1, "1"], [2, "2"], [3, "3"]]);
    expect(framer.takeTail()).toBe("4");
    expect(rejected).toEqual([{
      kind: "line-too-long", maxLineBytes: 65_536, observedBytes: 65_538, prefix: oversized.slice(0, -1),
    }]);
  });

  it("reports complete-record queue overflow once and resets the pause state", () => {
    let paused = true;
    const { framer, records, rejected } = fixture({ shouldPause: () => paused });
    const queueLimit = 64 * 1024 * 1024;
    framer.feed("1\n2\n");
    // Each blank line is individually valid. The size limit applies to their total queued bytes.
    const overflow = "\n".repeat(queueLimit - 1);
    framer.feed(overflow);
    framer.feed("3\n");
    expect(records).toEqual([[1, "1"]]);
    expect(rejected).toEqual([{
      kind: "line-too-long", maxLineBytes: queueLimit, observedBytes: queueLimit + 1,
      droppedCompleteRecords: true, prefix: "\n".repeat(64 * 1024),
    }]);

    paused = false;
    framer.resume();
    expect(records).toEqual([[1, "1"], [2, "2"]]);
    framer.reset();
    paused = true;
    framer.feed("4\n5\n");
    paused = false;
    framer.resume();
    expect(records).toEqual([[1, "1"], [2, "2"], [4, "4"], [5, "5"]]);
    expect(rejected).toHaveLength(1);
  });

  it("returns an unterminated EOF tail once without parsing it in unbounded mode", () => {
    const { framer, records, rejected } = fixture({ maxLineBytes: Infinity });
    framer.feed('1\n{"text":');
    framer.feed('"unterminated record"}');

    expect(framer.takeTail()).toBe('{"text":"unterminated record"}');
    expect(framer.takeTail()).toBe("");
    expect(records).toEqual([[1, "1"]]);
    expect(rejected).toEqual([]);
  });

  it("omits an oversized EOF tail and accepts new records after reset", () => {
    const { framer, records, rejected } = fixture({ maxLineBytes: 0 });
    framer.feed("123");
    expect(framer.takeTail()).toBe("");
    framer.reset();
    framer.feed("1\n");
    expect(records).toEqual([[1, "1"]]);
    expect(rejected).toEqual([{ kind: "line-too-long", maxLineBytes: 1, observedBytes: 3, prefix: "123" }]);
  });
});

describe("NDJSON parser and encoder", () => {
  it("encodes a newline-terminated message and rejects by UTF-8 byte length", () => {
    expect(encodeNdjson("雪", 5)).toBe('"雪"\n');
    expect(() => encodeNdjson("雪", 4)).toThrow(new NdjsonLineTooLongError(5, 4));
    expect(() => encodeNdjson("雪", 4)).toThrow(NdjsonLineTooLongError);
  });

  it("reports parser errors and resets a fragment before reuse", () => {
    const onMessage = vi.fn();
    const onError = vi.fn();
    const parser = createNdjsonParser(onMessage, onError, { maxLineBytes: 4 });
    parser.feed("?\n12345\ntrue\n12");
    parser.reset();
    parser.feed("3\n");

    expect(onMessage.mock.calls).toEqual([[true], [3]]);
    expect(onError.mock.calls).toEqual([
      [expect.any(SyntaxError)],
      [new Error("NDJSON line exceeds max 4 bytes (5 bytes received)")],
    ]);
  });

  it("can omit the error callback without losing later messages", () => {
    const onMessage = vi.fn();
    createNdjsonParser(onMessage).feed("?\n1\n");
    expect(onMessage).toHaveBeenCalledExactlyOnceWith(1);
  });
});
