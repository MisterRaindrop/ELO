import { describe, expect, it } from "vitest";
import {
  applyManagedFence,
  computeInstructionRev,
  containsReservedFenceMarker,
  inspectInstructionText,
  parseManagedFence,
  removeManagedFence,
} from "./instruction-editor";

const options = { profile: "moshi-hub", placement: "bottom", composedBody: "Managed\npolicy" } as const;
const end = "<!-- moshi:managed:end -->";
const begin = `<!-- moshi:managed:begin version=1 profile=${options.profile} rev=${computeInstructionRev(options.composedBody)} -->`;

function applied(text: string | null, overrides: Partial<Parameters<typeof applyManagedFence>[1]> = {}) {
  const result = applyManagedFence(text, { ...options, ...overrides });
  if (!result.ok) throw new Error(result.message);
  return result.nextText;
}

describe("managed instruction fences", () => {
  it("hashes normalized text while retaining interior whitespace", () => {
    const rev = computeInstructionRev("first\nlast");
    expect(rev).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(computeInstructionRev("\uFEFFfirst\r\nlast\r\r\n")).toBe(rev);
    expect(computeInstructionRev("first \nlast")).not.toBe(rev);
  });

  it.each(["```", "~~~"])("ignores full-line markers inside %s Markdown examples", (delimiter) => {
    const longer = delimiter + delimiter[0];
    const user = [
      `   ${longer}markdown`, begin, delimiter, end, `${longer} still code`, begin,
      `  ${longer} `, "User paragraph\n",
    ].join("\n");
    expect(parseManagedFence(user)).toMatchObject({ state: "absent" });
    const text = applied(user);
    expect(text.startsWith(user)).toBe(true);
    expect(inspectInstructionText(text, options).state).toBe("installed");
    expect(removeManagedFence(text, options)).toEqual({ ok: true, nextText: user, changed: true });
  });

  it("preserves the BOM, dominant CRLF, and every outside byte when switching placement", () => {
    const user = "\r\n# 🧪 User content  \r\n\r\nKeep this LF\nand no final newline";
    const original = "\uFEFF" + user;
    const bottom = applied(original);
    expect(bottom).toBe(`\uFEFF${user}\r\n${begin}\r\nManaged\r\npolicy\r\n${end}`);
    expect(parseManagedFence(bottom)).toMatchObject({
      state: "present", hasBom: true, lineEnding: "\r\n",
      fence: {
        beginStart: bottom.indexOf(begin), beginEnd: bottom.indexOf(begin) + begin.length + 2,
        endStart: bottom.indexOf(end), endEnd: bottom.length, body: "Managed\r\npolicy",
      },
    });
    expect(inspectInstructionText(bottom, { ...options, placement: "top" }).state).toBe("update_available");
    const top = applied(bottom, { placement: "top" });
    expect(top).toBe(`\uFEFF${begin}\r\nManaged\r\npolicy\r\n${end}\r\n${user}`);
    expect(inspectInstructionText(top, options).state).toBe("update_available");
    expect(applied(top)).toBe(bottom);
    expect(removeManagedFence(top, options)).toEqual({ ok: true, nextText: original, changed: true });
    expect(removeManagedFence(bottom, options)).toEqual({ ok: true, nextText: original, changed: true });
  });

  it.each(["x", "x\n", "x\n\n\n", "\nx\r", "\uFEFF", "\uFEFF\r\n", ""])(
    "round-trips outside text %j without changing its whitespace",
    (user) => {
      for (const placement of ["top", "bottom"] as const) {
        const text = applied(user, { placement });
        expect(applyManagedFence(text, { ...options, placement })).toMatchObject({ ok: true, changed: false });
        expect(removeManagedFence(text, options)).toEqual({ ok: true, nextText: user, changed: true });
      }
    },
  );

  it("removes a fence between user sections without trimming the surrounding whitespace", () => {
    const prefix = "# User  \n\n\n";
    const suffix = "\n# More\r\n  \r\n";
    const middle = `${prefix}${begin}\nManaged\npolicy\n${end}\n${suffix}`;
    expect(removeManagedFence(middle, options)).toEqual({ ok: true, changed: true, nextText: prefix + suffix });
  });

  it("detects drift and requires force to replace or remove the managed edits", () => {
    const original = "# User\n";
    const drifted = applied(original).replace("Managed\npolicy", "User's changed policy");
    expect(inspectInstructionText(drifted, options)).toMatchObject({
      state: "drift", currentRev: computeInstructionRev("User's changed policy"),
      expectedRev: computeInstructionRev(options.composedBody), existingManaged: "User's changed policy",
    });
    const confirmation = {
      ok: false, needsConfirmation: true, confirmationReason: "drift", existingManaged: "User's changed policy",
    };
    expect(applyManagedFence(drifted, options)).toMatchObject({ ...confirmation, composedBody: options.composedBody });
    expect(removeManagedFence(drifted, options)).toMatchObject(confirmation);
    expect(applied(drifted, { force: true })).toBe(applied(original));
    expect(removeManagedFence(drifted, { ...options, force: true })).toMatchObject({ ok: true, nextText: original });
  });

  it("detects another profile and binds or removes its fence only with force", () => {
    const foreign = applied("User", { profile: "dev" });
    expect(inspectInstructionText(foreign, options)).toMatchObject({ state: "other_profile", detectedProfile: "dev" });
    const confirmation = { ok: false, needsConfirmation: true, confirmationReason: "other_profile" };
    expect(applyManagedFence(foreign, options)).toMatchObject(confirmation);
    expect(removeManagedFence(foreign, options)).toMatchObject(confirmation);
    expect(applied(foreign, { force: true })).toBe(applied("User"));
    expect(removeManagedFence(foreign, { ...options, force: true })).toMatchObject({ ok: true, nextText: "User" });
  });

  it.each([
    begin, end, `${end}\n${begin}\n${end}`, `${begin}\n${begin}\n${end}`, `${begin}\n${end}\n${end}`,
    `${begin.replace("version=1", "version=2")}\n${end}`,
    `${begin.replace("profile=moshi-hub", "profile=../dev")}\n${end}`,
    `${begin.replace(/sha256:[0-9a-f]+/, "sha256:deadbeef")}\n${end}`,
    `${begin}\n<!-- moshi:managed:end extra -->`,
  ])("rejects malformed fence pairs even with force (%j)", (text) => {
    expect(inspectInstructionText(text, options).state).toBe("malformed_fence");
    expect(applyManagedFence(text, { ...options, force: true })).toMatchObject({ ok: false });
    expect(removeManagedFence(text, { ...options, force: true })).toMatchObject({ ok: false });
  });

  it("rejects reserved whole lines even in a pasted fenced code sample", () => {
    const composedBody = `~~~\r\n  <!--   moshi:managed:begin broken --> \r\n~~~`;
    expect(containsReservedFenceMarker(composedBody)).toBe(true);
    expect(containsReservedFenceMarker(`Inline: ${end}`)).toBe(false);
    expect(applyManagedFence(null, { ...options, composedBody, force: true })).toMatchObject({
      ok: false, message: expect.stringContaining("reserved"),
    });
  });

  it("refuses to write a fence that an open Markdown code block would hide", () => {
    expect(applyManagedFence("~~~\nuser code\n", options)).toMatchObject({ ok: false });
    expect(applyManagedFence(null, { ...options, composedBody: "~~~\nmanaged code\n" })).toMatchObject({ ok: false });
    expect(applyManagedFence("~~~\nuser code\n", { ...options, placement: "top" })).toMatchObject({ ok: true });
  });

  it("reports empty sources and removes a previously installed block when the source is cleared", () => {
    const empty = { ...options, composedBody: "" };
    expect(inspectInstructionText(null, empty).state).toBe("empty_source");
    expect(inspectInstructionText(null, options).state).toBe("not_installed");
    expect(inspectInstructionText(applied("User"), empty).state).toBe("update_available");
    expect(applyManagedFence(applied("User"), empty)).toMatchObject({ ok: true, nextText: "User", changed: true });
    expect(applyManagedFence(null, empty)).toMatchObject({ ok: true, nextText: "", changed: false });
    expect(removeManagedFence(null, options)).toEqual({ ok: true, nextText: "", changed: false });
  });
});
