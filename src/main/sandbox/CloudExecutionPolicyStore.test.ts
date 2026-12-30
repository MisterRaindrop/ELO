import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CloudExecutionPolicyStore, isCloudAllowedForProject } from "./CloudExecutionPolicyStore";

const defaults = { allowCloudExecution: false };
const overrides = { "/work/private": false, "/work/public": true };
const enabled = { allowCloudExecution: true, projectOverrides: overrides };

describe("CloudExecutionPolicyStore", () => {
  let dataDirectory: string;
  let store: CloudExecutionPolicyStore;

  beforeEach(async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), "elo-cloud-policy-"));
    store = new CloudExecutionPolicyStore({ dataDirectory });
  });

  afterEach(async () => {
    await rm(dataDirectory, { recursive: true, force: true });
  });

  it("defaults to disabled without creating files and persists privately outside the sandbox settings", async () => {
    expect(store.filePath).toBe(join(dataDirectory, "cloud-execution-policy.json"));
    expect(await store.get()).toStrictEqual(defaults);
    expect(await readdir(dataDirectory)).toEqual([]);
    await store.set({ allowCloudExecution: true });
    await store.set({ projectOverrides: overrides });
    expect(JSON.parse(await readFile(store.filePath, "utf8"))).toEqual(enabled);
    expect(await new CloudExecutionPolicyStore({ dataDirectory }).get()).toEqual(enabled);
    if (process.platform !== "win32") expect((await stat(store.filePath)).mode & 0o777).toBe(0o600);
    expect(await readdir(dataDirectory)).toEqual(["cloud-execution-policy.json"]);
  });

  it("serializes partial writes, preserving overrides until explicitly replaced", async () => {
    await expect(Promise.all([
      store.set({ projectOverrides: overrides }),
      store.set({ allowCloudExecution: true }),
      store.set({ allowCloudExecution: false }),
    ])).resolves.toEqual([
      { ...defaults, projectOverrides: overrides },
      enabled,
      { ...defaults, projectOverrides: overrides },
    ]);
    expect(await store.get()).toEqual({ ...defaults, projectOverrides: overrides });
    expect(await store.set({ projectOverrides: {} })).toEqual({ ...defaults, projectOverrides: {} });
  });

  it("rejects invalid keys, types and unknown settings without changing the policy", async () => {
    await store.set(enabled);
    const before = await readFile(store.filePath, "utf8");
    const badKeys = ["", "  ", "/a\0b", "/a\n", "/a\tb", "/a\u007f", "x".repeat(4_097)];
    for (const value of [
      null, [], true, "on", { allowCloudExecution: "false" }, { allowCloudExecution: undefined },
      { projectOverrides: null }, { projectOverrides: [] }, { projectOverrides: undefined },
      { projectOverrides: { "/work": 1 } }, { ...enabled, mode: "off" },
      ...badKeys.map((key) => ({ projectOverrides: { [key]: true } })),
    ]) {
      await expect(store.set(value)).rejects.toThrow();
    }
    expect(await readFile(store.filePath, "utf8")).toBe(before);
  });

  it.each([
    "{", "null", "[]", "{}", '{"projectOverrides":{}}', '{"allowCloudExecution":"true"}',
    JSON.stringify({ ...enabled, extra: true }),
    JSON.stringify({ ...enabled, projectOverrides: { "/work": "false" } }),
    JSON.stringify({ ...enabled, projectOverrides: { "/bad\0key": true } }),
  ])("fails closed on damaged policy %s until fully replaced", async (contents) => {
    await writeFile(store.filePath, contents);
    await expect(store.get()).rejects.toThrow();
    await expect(store.set({ projectOverrides: {} })).rejects.toThrow();
    await expect(store.set({ allowCloudExecution: true })).rejects.toThrow();
    expect(await readFile(store.filePath, "utf8")).toBe(contents);
    await store.set(enabled);
    expect(await store.get()).toEqual(enabled);
  });

  it("cleans up a failed rename and permits subsequent writes", async () => {
    await mkdir(store.filePath);
    await expect(store.set(enabled)).rejects.toThrow();
    expect(await readdir(dataDirectory)).toEqual(["cloud-execution-policy.json"]);
    await rm(store.filePath, { recursive: true });
    await expect(store.set({ allowCloudExecution: true })).resolves.toEqual({ allowCloudExecution: true });
  });
});

describe("isCloudAllowedForProject", () => {
  it("honors both opt-ins and opt-outs after normalizing the key and the supplied project root", () => {
    const policy = { ...defaults, projectOverrides: { "/work/./public/": true } };
    expect(isCloudAllowedForProject(policy, "/work/other/../public")).toBe(true);
    expect(isCloudAllowedForProject(enabled, "/work//private/")).toBe(false);
    expect(isCloudAllowedForProject({ ...enabled, projectOverrides: { "/": false } }, "/")).toBe(false);
  });

  it("uses the global policy for absent paths and non-matching roots", () => {
    for (const project of [undefined, "", " ", "/work", "/work/private/child", "/work/private-2", "toString"]) {
      expect(isCloudAllowedForProject(enabled, project)).toBe(true);
      expect(isCloudAllowedForProject(defaults, project)).toBe(false);
    }
  });

  it("keeps a denial when equivalent paths have conflicting overrides", () => {
    const policy = { allowCloudExecution: true, projectOverrides: { "/work/": true, "/work": false } };
    expect(isCloudAllowedForProject(policy, "/work")).toBe(false);
  });
});
