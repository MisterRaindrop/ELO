import { describe, expect, it } from "vitest";
import { mergeRecognitionTerms } from "./recognition-dictionary";

describe("recognition dictionary import", () => {
  it("merges plain text terms without duplicates and respects the prompt budget", () => {
    const merged = mergeRecognitionTerms("TypeScript", "PostgreSQL\ntypescript\nDataFusion\n" + "X".repeat(230), "text");
    expect(merged).toMatchObject({ value: "TypeScript, PostgreSQL, DataFusion", added: 2, omitted: 1 });
  });

  it("uses the first CSV column and skips a header", () => {
    expect(mergeRecognitionTerms("", "词语,备注\nMotion,执行节点\nExecutorRun_hook,函数", "csv"))
      .toMatchObject({ value: "Motion, ExecutorRun_hook", added: 2 });
  });
});
