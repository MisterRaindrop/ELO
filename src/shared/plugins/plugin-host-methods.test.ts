import { describe, expect, it } from "vitest";
import { gatePluginHostCall, getPluginHostMethodSpec, PLUGIN_HOST_METHODS } from "./plugin-host-methods";

describe("plugin capability gate", () => {
  const all = ["hosts:read", "remote:read", "agent:read", "storage:own", "secrets:own", "settings:own", "model:complete", "notifications:show", "mcp:provide"] as const;

  it("grants a declared capability on the right surface", () => {
    expect(gatePluginHostCall({ grantedCapabilities: ["remote:read"], surface: "worker" }, "remote.readFile")).toMatchObject({ granted: true });
    expect(gatePluginHostCall({ grantedCapabilities: [], surface: "worker" }, "badge.set")).toMatchObject({ granted: true });
  });

  it("refuses unknown methods, including inherited object keys", () => {
    expect(gatePluginHostCall({ grantedCapabilities: [...all], surface: "worker" }, "terminal.write")).toMatchObject({ granted: false, code: "unknown_method" });
    expect(gatePluginHostCall({ grantedCapabilities: [...all], surface: "worker" }, "toString")).toMatchObject({ granted: false, code: "unknown_method" });
    expect(getPluginHostMethodSpec("__proto__")).toBeUndefined();
  });

  it("refuses a missing capability", () => {
    expect(gatePluginHostCall({ grantedCapabilities: ["hosts:read"], surface: "worker" }, "remote.readFile")).toMatchObject({ granted: false, code: "capability_denied" });
    expect(gatePluginHostCall({ grantedCapabilities: [], surface: "worker" }, "secrets.get")).toMatchObject({ granted: false, code: "capability_denied" });
  });

  it("keeps panels to the panel methods and workers off them", () => {
    expect(gatePluginHostCall({ grantedCapabilities: [...all], surface: "panel" }, "remote.readFile")).toMatchObject({ granted: false, code: "not_permitted" });
    expect(gatePluginHostCall({ grantedCapabilities: [...all], surface: "panel" }, "secrets.get")).toMatchObject({ granted: false, code: "not_permitted" });
    expect(gatePluginHostCall({ grantedCapabilities: [...all], surface: "worker" }, "shell.openExternal")).toMatchObject({ granted: false, code: "not_permitted" });
    expect(gatePluginHostCall({ grantedCapabilities: [], surface: "panel" }, "plugin.request")).toMatchObject({ granted: true });
  });

  it("refuses everything for a disabled plugin", () => {
    for (const method of Object.keys(PLUGIN_HOST_METHODS)) {
      const spec = getPluginHostMethodSpec(method)!;
      expect(gatePluginHostCall({ grantedCapabilities: null, surface: spec.surfaces[0]! }, method)).toMatchObject({ granted: false });
    }
  });

  it("validates params strictly", () => {
    const read = getPluginHostMethodSpec("remote.readFile")!;
    expect(read.params.safeParse({ hostId: "h", path: "~/.claude/x", offset: 3, maxBytes: 10 }).success).toBe(true);
    expect(read.params.safeParse({ hostId: "h", path: "~/x", maxBytes: 9 * 1024 * 1024 }).success).toBe(false);
    expect(read.params.safeParse({ hostId: "h", path: "~/x", extra: 1 }).success).toBe(false);
    expect(read.params.safeParse({ hostId: "h", path: "a\0b" }).success).toBe(false);
    expect(getPluginHostMethodSpec("secrets.get")!.params.safeParse({ key: "../x" }).success).toBe(false);
  });

  it.each([["model.status", "model:complete"], ["mcp.status", "mcp:provide"]] as const)("requires the worker capability for %s and accepts no arguments", (method, capability) => {
    expect(gatePluginHostCall({ grantedCapabilities: [capability], surface: "worker" }, method)).toMatchObject({ granted: true });
    expect(gatePluginHostCall({ grantedCapabilities: [], surface: "worker" }, method)).toMatchObject({ code: "capability_denied" });
    expect(gatePluginHostCall({ grantedCapabilities: [capability], surface: "panel" }, method)).toMatchObject({ code: "not_permitted" });
    expect(PLUGIN_HOST_METHODS[method].params.safeParse(undefined).success).toBe(true);
    expect(PLUGIN_HOST_METHODS[method].params.safeParse({ pluginKey: "other" }).success).toBe(false);
  });

  it("validates model purposes and settings targets against their allowlists", () => {
    const complete = PLUGIN_HOST_METHODS["model.complete"].params;
    expect(complete.safeParse({ system: "s", prompt: "p" }).success).toBe(true);
    for (const purpose of ["summary", "experience", "skill", "report"]) {
      expect(complete.safeParse({ system: "s", prompt: "p", purpose }).success).toBe(true);
    }
    expect(complete.safeParse({ system: "s", prompt: "p", purpose: "other" }).success).toBe(false);
    const settings = PLUGIN_HOST_METHODS["shell.openSettings"].params;
    for (const target of ["knowledge", "providerAccounts", "agents"]) {
      expect(settings.safeParse({ target }).success).toBe(true);
    }
    expect(settings.safeParse({ target: "plugins" }).success).toBe(false);
    expect(settings.safeParse({ target: "agents", gesture: 1 }).success).toBe(false);
    expect(gatePluginHostCall({ grantedCapabilities: [], surface: "worker" }, "shell.openSettings")).toMatchObject({ code: "not_permitted" });
  });
});
