import { runInNewContext } from "node:vm";
import type { WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import { matchSignInPage, pageShowsSignInField } from "./sign-in-page";

describe("matchSignInPage", () => {
  it.each([
    "/users/sign_in",
    "/gitlab/users/sign_in",
    "/gitlab/users/sign_in/continue",
    "/login",
    "/Log-In",
    "/log_in",
    "/logon",
    "/en/signin",
    "/sign-in",
    "/sign_in",
    "/signon",
    "/ServiceLogin",
    "/authenticate",
    "/session",
    "/sessions/new",
    "/login.php?next=/home",
    "/%6cogin",
  ])("accepts %s without requiring a field", (path) => {
    expect(matchSignInPage(`https://GitLab.example.co.uk:8443${path}`)).toEqual({
      host: "gitlab.example.co.uk",
      site: "example.co.uk",
      needsField: false,
    });
  });

  it.each(["login", "signin", "auth", "sso", "accounts", "id", "identity"])(
    "requires a visible field on %s subdomains unless the path is explicit",
    (label) => {
      const host = `${label}.project.github.io`;
      expect(matchSignInPage(`https://${host}/welcome`)).toEqual({ host, site: "project.github.io", needsField: true });
      expect(matchSignInPage(`https://${host}/login`)?.needsField).toBe(false);
    },
  );

  it.each([
    "oauth",
    "oauth2",
    "authorize",
    "consent",
    "device",
    "callback",
    "logout",
    "signout",
    "sign-out",
    "%63allback",
  ])("rejects %s anywhere in the path even with a matching host and path", (part) => {
    expect(matchSignInPage(`https://accounts.example.com/login/continue/${part}/new`)).toBeNull();
  });

  it.each(["docs", "doc", "guide", "guides", "help", "blog", "wiki", "articles", "reference"])(
    "rejects the %s prefix even on a sign-in subdomain",
    (prefix) => {
      expect(matchSignInPage(`https://login.example.com/${prefix}/login`)).toBeNull();
    },
  );

  it.each([
    "not a URL",
    "http://example.com/login",
    "file:///login",
    "https://localhost/login",
    "https://sso.localhost/login",
    "https://127.1/login",
    "https://[::1]/login",
    "https://8.8.8.8/login",
    "https://[2001:db8::1]/login",
    "https://intranet/login",
    "https://co.uk/login",
    "https://github.io/login",
    "https://bad..example.com/login",
    "https://.example.com/login",
    "https://bad_host.example.com/login",
    "https://-bad.example.com/login",
    "https://example.com/a/b/login",
    "https://example.com/a/b/users/sign_in",
    "https://example.com/?redirect=/login",
    "https://example.com/login-guide",
    "https://shop.auth.example.com/",
    "https://example.com/session/remove",
    "https://example.com/sessions/new/reset",
  ])("rejects %s", (url) => {
    expect(matchSignInPage(url)).toBeNull();
  });
});

function probeGuest(execute: WebContents["executeJavaScriptInIsolatedWorld"]): WebContents {
  return {
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
    executeJavaScriptInIsolatedWorld: execute,
  } as WebContents;
}

// Exercise the actual constant passed to Electron, with a synthetic DOM and no page data.
async function probe(attributes: Record<string, string | boolean | number | undefined>) {
  const field = {
    type: "text",
    id: "",
    name: "",
    get value(): never {
      throw new Error("must not inspect user input");
    },
    getAttribute: (key: string) => attributes[key] ?? null,
    getBoundingClientRect: () => ({ width: attributes.width ?? 200, height: 20 }),
    checkVisibility: () => !attributes.hidden,
    matches: (selector: string) => selector === ":disabled" && !!attributes.disabledAncestor,
    ...attributes,
  };
  const execute = vi.fn(async (world: number, scripts: Electron.WebSource[]) => {
    return runInNewContext(scripts[0].code, {
      document: { querySelectorAll: (selector: string) => (selector === "input" ? [field] : []) },
      getComputedStyle: () => ({ visibility: "visible", opacity: attributes.opacity ?? "1", display: "block" }),
    });
  });
  const result = await pageShowsSignInField(probeGuest(execute));
  expect(execute).toHaveBeenCalledWith(1211, [{ code: expect.any(String) }]);
  return result;
}

describe("pageShowsSignInField", () => {
  it.each([
    { type: "password" },
    { type: "email" },
    { name: "UserName" },
    { id: "emailAddress" },
    { id: "login" },
    { name: "account-number" },
    { name: "identifier" },
    { autocomplete: "section-a USERNAME" },
    { autocomplete: "webauthn" },
    { autocomplete: "current-password" },
  ])("recognizes a visible credential field %o", async (attributes) => {
    expect(await probe(attributes)).toBe(true);
  });

  it.each([
    { type: "password", autocomplete: "new-password webauthn" },
    { type: "email", disabled: true },
    { type: "password", disabledAncestor: true },
    { name: "user", hidden: true },
    { id: "email", width: 0 },
    { type: "password", opacity: 0 },
    { type: "password", readOnly: true },
    { name: "search" },
    { type: "checkbox", id: "login" },
    { autocomplete: "not-username" },
  ])("ignores %o", async (attributes) => {
    expect(await probe(attributes)).toBe(false);
  });

  it("does not execute while loading or destroyed and fails closed on errors or non-boolean results", async () => {
    const execute = vi.fn().mockResolvedValueOnce("yes").mockRejectedValueOnce(new Error("navigated"));
    const guest = probeGuest(execute);
    guest.isLoadingMainFrame = () => true;
    expect(await pageShowsSignInField(guest)).toBe(false);
    guest.isLoadingMainFrame = () => false;
    guest.isDestroyed = () => true;
    expect(await pageShowsSignInField(guest)).toBe(false);
    expect(execute).not.toHaveBeenCalled();
    guest.isDestroyed = () => false;
    expect(await pageShowsSignInField(guest)).toBe(false);
    expect(await pageShowsSignInField(guest)).toBe(false);
    expect(execute.mock.calls[0][1]).toEqual(execute.mock.calls[1][1]);
  });
});
