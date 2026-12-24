import { describe, expect, it } from "vitest";
import type { CdpCookie, CookieWriteOptions } from "../contracts";
import { cookieCoordinateKey } from "./coordinates";
import { canRemoveShadow, type ShadowCheck } from "./shadow-removal";

const gitlab = "gitlab.example.com";
const payroll = "payroll.example.com";
const options: CookieWriteOptions = {
  scope: { mode: "host", host: gitlab, includeDomainCookies: true },
  enableChips: false,
  enableShadowRemoval: true,
};

function check(old: Partial<CdpCookie> = {}, next: Partial<CdpCookie> = {}): ShadowCheck {
  const current: CdpCookie = {
    name: "theme",
    domain: gitlab,
    path: "/app/user",
    value: "blue",
    secure: true,
    httpOnly: false,
    session: true,
    expires: -1,
    ...old,
  };
  const replacement: CdpCookie = {
    name: "theme",
    domain: ".example.com",
    path: "/app",
    value: "green",
    secure: true,
    httpOnly: false,
    session: true,
    expires: -1,
    ...next,
  };
  return {
    before: { ...current },
    current,
    replacement,
    confirmed: new Map([[cookieCoordinateKey(replacement)!, replacement.value]]),
  };
}

describe("shadow removal policy", () => {
  it("never authorizes a payroll host-only slot during a GitLab parent-domain import", () => {
    for (const scope of [options.scope, { mode: "selected" as const, hosts: [gitlab, "sso.example.com"] }]) {
      for (const domain of [payroll, `.${payroll}`, `sub.${gitlab}`, "notexample.com"]) {
        const state = check({ domain });
        const baselineCoordinates = new Set([cookieCoordinateKey(state.before)!]);
        expect(canRemoveShadow(state, { ...options, scope, baselineCoordinates })).toBe(false);
      }
      expect(canRemoveShadow(check(), { ...options, scope })).toBe(true);
    }
  });

  it("requires the opt-in, a still-current confirmation and an active operation", () => {
    const state = check();
    expect(canRemoveShadow(state, { ...options, enableShadowRemoval: false })).toBe(false);
    expect(canRemoveShadow(state, { ...options, shouldContinue: () => false })).toBe(false);
    expect(canRemoveShadow({ ...state, confirmed: new Map() }, options)).toBe(false);
    expect(canRemoveShadow({ ...state, replacement: { ...state.replacement, value: "changed" } }, options)).toBe(false);
    const confirmed = new Map(state.confirmed);
    confirmed.set(cookieCoordinateKey(state.current)!, state.current.value);
    expect(canRemoveShadow({ ...state, confirmed }, options)).toBe(false);
  });

  it("protects exact and unreadable source slots and locally created or changed slots", () => {
    const state = check();
    const protectedSlot = { name: "theme", domain: gitlab, path: "/app/user" };
    const baselineCoordinates = new Set([cookieCoordinateKey(state.current)!]);
    expect(canRemoveShadow(state, { ...options, baselineCoordinates })).toBe(true);
    expect(canRemoveShadow(state, { ...options, baselineCoordinates: new Set() })).toBe(false);
    expect(canRemoveShadow({ ...state, before: { ...state.before, path: "/new" } }, options)).toBe(false);
    expect(
      canRemoveShadow({ ...state, current: { ...state.current, value: "local" } }, { ...options, baselineCoordinates }),
    ).toBe(false);
    for (const partition of [{ status: "unpartitioned" }, { status: "unreadable", reason: "unknown" }] as const) {
      expect(canRemoveShadow(state, { ...options, protectedSlots: [{ ...protectedSlot, partition }] })).toBe(false);
    }
  });

  it("requires intersecting domain scopes, a path boundary, the same name and the same enabled partition", () => {
    expect(canRemoveShadow(check({ path: "/apple" }), options)).toBe(false);
    expect(canRemoveShadow(check({ path: "/" }), options)).toBe(false);
    expect(canRemoveShadow(check({ name: "other" }), options)).toBe(false);
    expect(
      canRemoveShadow(check(), { ...options, scope: { mode: "host", host: gitlab, includeDomainCookies: false } }),
    ).toBe(false);
    expect(canRemoveShadow(check(), { ...options, scope: { mode: "selected", hosts: [] } })).toBe(false);
    expect(canRemoveShadow(check(), { ...options, scope: { mode: "all", confirmationId: "" } })).toBe(false);
    expect(
      canRemoveShadow(check({ domain: payroll }, { domain: gitlab }), {
        ...options,
        scope: { mode: "selected", hosts: [payroll, gitlab] },
      }),
    ).toBe(false);
    const partitionKey = { topLevelSite: "https://example.org", hasCrossSiteAncestor: false };
    const chips = { ...options, enableChips: true };
    expect(canRemoveShadow(check({ partitionKey }), chips)).toBe(false);
    expect(canRemoveShadow(check({ partitionKey }, { partitionKey }), options)).toBe(false);
    expect(canRemoveShadow(check({ partitionKey }, { partitionKey }), chips)).toBe(true);
    expect(
      canRemoveShadow(
        check({ partitionKey }, { partitionKey: { ...partitionKey, hasCrossSiteAncestor: true } }),
        chips,
      ),
    ).toBe(false);
  });
});
