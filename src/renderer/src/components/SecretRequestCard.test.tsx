// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { secretRequestChannels, type SecretRequestView } from "../../../shared/secret-requests";
import { SecretRequestCard } from "./SecretRequestCard";

function makeRequest(overrides: Partial<SecretRequestView> = {}): SecretRequestView {
  return {
    id: "req-1",
    callerLabel: "Codex Worker",
    name: "OPENAI_API_KEY",
    label: "OpenAI API Key",
    reason: "Needed to run model evaluation",
    envVar: "OPENAI_API_KEY",
    delivery: "file",
    ttlSeconds: 300,
    createdAt: "2026-12-12T08:00:00.000Z",
    expiresAt: "2026-12-12T08:05:00.000Z",
    savedKeychainAvailable: false,
    ...overrides,
  };
}

describe("SecretRequestCard", () => {
  let listener: ((requests: SecretRequestView[]) => void) | undefined;
  let invoke: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    listener = undefined;
    invoke = vi.fn(async (channel: string) => {
      if (channel === secretRequestChannels.list) return [];
      return { resolved: true };
    });
    Object.defineProperty(window, "moshi", {
      configurable: true,
      value: {
        invoke,
        onSecretRequestsChanged: (cb: (requests: SecretRequestView[]) => void) => {
          listener = cb;
          return () => {
            listener = undefined;
          };
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    document.querySelector(".hub-layout")?.remove();
  });

  it("renders masked password input via overlayRoot, submits with optional Keychain save, and clears input immediately", async () => {
    const layout = document.createElement("div");
    layout.className = "hub-layout";
    document.body.appendChild(layout);

    render(<SecretRequestCard language="en" />);
    expect(screen.queryByTestId("secret-request-card")).toBeNull();

    act(() => {
      listener?.([makeRequest(), makeRequest({ id: "req-2", name: "OTHER_KEY", label: "Other Key" })]);
    });

    const card = await screen.findByTestId("secret-request-card");
    expect(card.closest(".hub-layout")).toBe(layout);
    expect(screen.getByTestId("secret-request-queue").textContent).toContain("1 / 2");

    const input = screen.getByTestId("secret-request-input") as HTMLInputElement;
    expect(input.type).toBe("password");
    expect(input.getAttribute("autocomplete")).toBe("off");
    expect(input.getAttribute("spellcheck")).toBe("false");

    fireEvent.change(input, { target: { value: "sk-test-secret-value" } });
    fireEvent.click(screen.getByTestId("secret-request-save-keychain"));
    fireEvent.click(screen.getByTestId("secret-request-approve"));

    // Input cleared immediately upon submit
    expect(input.value).toBe("");
    expect(invoke).toHaveBeenCalledWith(secretRequestChannels.submit, {
      id: "req-1",
      value: "sk-test-secret-value",
      saveToKeychain: true,
    });
  });

  it("supports reusing a saved Keychain secret directly in Main without sending any secret value", async () => {
    render(<SecretRequestCard language="en" />);
    act(() => {
      listener?.([makeRequest({ savedKeychainAvailable: true })]);
    });

    const useSavedButton = await screen.findByTestId("secret-request-use-keychain");
    fireEvent.click(useSavedButton);

    expect(invoke).toHaveBeenCalledWith(secretRequestChannels.submit, {
      id: "req-1",
      useSavedKeychain: true,
    });
  });

  it("denies request via Deny button and clears typed input", async () => {
    render(<SecretRequestCard language="zh-CN" />);
    act(() => {
      listener?.([makeRequest()]);
    });

    const input = (await screen.findByTestId("secret-request-input")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "partial-typed-secret" } });
    fireEvent.click(screen.getByTestId("secret-request-deny"));

    expect(input.value).toBe("");
    expect(invoke).toHaveBeenCalledWith(secretRequestChannels.cancel, { id: "req-1" });
  });
});
