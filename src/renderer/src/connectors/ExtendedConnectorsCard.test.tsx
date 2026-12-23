// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ExtendedConnectorsCard,
  extendedConnectorChannels,
  isValidJiraSiteUrl,
  type ExtendedConnectorRecord,
} from "./ExtendedConnectorsCard";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const sampleBots = [
  { id: "bot-1", name: "Release Bot" },
  { id: "bot-2", name: "Support Bot" },
];

describe("ExtendedConnectorsCard", () => {
  it("supports Lark/Feishu domain toggle, form validation, webhook copy, save, and test connection", async () => {
    const savedRecords: ExtendedConnectorRecord[] = [];
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === extendedConnectorChannels.list) return { connectors: savedRecords, bots: sampleBots };
      if (channel === extendedConnectorChannels.test) return { ok: true, message: "Tenant token acquired" };
      if (channel === extendedConnectorChannels.save) {
        const body = payload as Record<string, unknown>;
        const record: ExtendedConnectorRecord = {
          id: "lark-1",
          botId: String(body.botId),
          name: String(body.name),
          enabled: Boolean(body.enabled),
          config: {
            provider: "lark",
            domain: body.domain === "lark" ? "lark" : "feishu",
            appId: String(body.appId),
            appSecretSaved: true,
            allowedOpenIds: (body.allowedOpenIds as string[]) ?? [],
          },
        };
        savedRecords.push(record);
        return record;
      }
      if (channel === extendedConnectorChannels.toggle) return { ok: true };
      return null;
    });

    render(
      <ExtendedConnectorsCard
        language="en"
        invoke={invoke as never}
        bots={sampleBots}
        webhookBaseUrl="https://elo.example.com"
      />,
    );

    // Defaults to Feishu (open.feishu.cn) and toggles to Lark International (open.larksuite.com)
    const domainGroup = await screen.findByRole("radiogroup", { name: "Domain" });
    expect(within(domainGroup).getByRole("radio", { name: /Feishu 飞书/u })).toBeChecked();
    expect(screen.getByText("https://open.feishu.cn")).toBeInTheDocument();

    fireEvent.click(within(domainGroup).getByRole("radio", { name: /Lark International/u }));
    expect(within(domainGroup).getByRole("radio", { name: /Lark International/u })).toBeChecked();
    expect(screen.getByText("https://open.larksuite.com")).toBeInTheDocument();

    // Validation catches missing App ID and missing App Secret
    fireEvent.click(screen.getByRole("button", { name: "Save connector" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Enter a valid App ID.");

    fireEvent.change(screen.getByLabelText("App ID"), { target: { value: "cli_a1b2c3" } });
    fireEvent.click(screen.getByRole("button", { name: "Save connector" }));
    expect(screen.getByRole("alert")).toHaveTextContent("App Secret is required");

    // Masked secret inputs
    const appSecretInput = screen.getByLabelText("App Secret");
    expect(appSecretInput).toHaveAttribute("type", "password");
    expect(screen.getByLabelText("Encrypt Key (optional)")).toHaveAttribute("type", "password");
    expect(screen.getByLabelText("Verification Token (optional)")).toHaveAttribute("type", "password");

    fireEvent.change(appSecretInput, { target: { value: "sec_lark_super_secret" } });
    fireEvent.change(screen.getByLabelText("Encrypt Key (optional)"), { target: { value: "enc_key_123" } });
    fireEvent.change(screen.getByLabelText("Verification Token (optional)"), { target: { value: "ver_tok_456" } });
    fireEvent.change(screen.getByLabelText("Allowed Open IDs"), { target: { value: "ou_alpha, ou_beta" } });
    fireEvent.change(screen.getByLabelText("Bot assignment"), { target: { value: "bot-2" } });

    // Copy webhook URL helper
    fireEvent.click(screen.getByRole("button", { name: "Copy Webhook URL" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("https://elo.example.com/webhooks/lark/cli_a1b2c3"),
    );

    // Test Connection button
    fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Connection test passed · Tenant token acquired");

    // Save connector clears secrets from DOM and lists saved record
    fireEvent.click(screen.getByRole("button", { name: "Save connector" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        extendedConnectorChannels.save,
        expect.objectContaining({
          provider: "lark",
          domain: "lark",
          appId: "cli_a1b2c3",
          appSecret: "sec_lark_super_secret",
          encryptKey: "enc_key_123",
          verificationToken: "ver_tok_456",
          allowedOpenIds: ["ou_alpha", "ou_beta"],
          botId: "bot-2",
          enabled: true,
        }),
      ),
    );
    expect(screen.getByLabelText("App Secret")).toHaveValue("");
    expect(document.body.textContent).not.toContain("sec_lark_super_secret");

    const list = await screen.findByRole("list", { name: "Saved connections" });
    expect(within(list).getByText(/open\.larksuite\.com · cli_a1b2c3/u)).toBeInTheDocument();
  });

  it("toggles Telegram between Long Polling and Webhook mode and validates allowlist IDs", async () => {
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === extendedConnectorChannels.list) return { connectors: [], bots: sampleBots };
      if (channel === extendedConnectorChannels.save) {
        const body = payload as Record<string, unknown>;
        return {
          id: "tg-1",
          botId: String(body.botId),
          name: String(body.name),
          enabled: Boolean(body.enabled),
          config: {
            provider: "telegram",
            mode: body.mode === "webhook" ? "webhook" : "polling",
            botTokenSaved: true,
            webhookSecretSaved: Boolean(body.webhookSecret),
            allowedChatIds: (body.allowedChatIds as number[]) ?? [],
            allowedUserIds: (body.allowedUserIds as number[]) ?? [],
          },
        } satisfies ExtendedConnectorRecord;
      }
      return null;
    });

    render(<ExtendedConnectorsCard language="en" invoke={invoke as never} bots={sampleBots} />);

    // Switch to Telegram tab
    fireEvent.click(screen.getByRole("tab", { name: "Telegram" }));
    const modeGroup = screen.getByRole("radiogroup", { name: "Delivery mode" });
    expect(within(modeGroup).getByRole("radio", { name: /Long Polling — No public domain needed/u })).toBeChecked();

    // Webhook secret field is hidden in polling mode
    expect(screen.queryByLabelText("Webhook Secret Token (optional)")).toBeNull();
    expect(screen.getByText(/no public domain or inbound webhook required/i)).toBeInTheDocument();

    // Switch to Webhook mode reveals Webhook Secret Token and Webhook URL
    fireEvent.click(within(modeGroup).getByRole("radio", { name: "Webhook" }));
    expect(screen.getByLabelText("Webhook Secret Token (optional)")).toHaveAttribute("type", "password");
    expect(screen.getByRole("button", { name: "Copy Webhook URL" })).toBeInTheDocument();

    // Invalid bot token rejected
    fireEvent.change(screen.getByLabelText("Bot Token"), { target: { value: "bad token with spaces" } });
    fireEvent.click(screen.getByRole("button", { name: "Save connector" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Enter a valid Telegram Bot Token");

    // Chat ID 0 rejected; negative group chat ID accepted
    fireEvent.change(screen.getByLabelText("Bot Token"), { target: { value: "123456:ABC-DEF_789" } });
    fireEvent.change(screen.getByLabelText("Allowed Chat IDs"), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Save connector" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Chat IDs must be non-zero integers");

    // Non-positive User ID rejected
    fireEvent.change(screen.getByLabelText("Allowed Chat IDs"), { target: { value: "-1001234567890, 42" } });
    fireEvent.change(screen.getByLabelText("Allowed User IDs"), { target: { value: "-5" } });
    fireEvent.click(screen.getByRole("button", { name: "Save connector" }));
    expect(screen.getByRole("alert")).toHaveTextContent("User IDs must be positive integers");

    // Valid Webhook save
    fireEvent.change(screen.getByLabelText("Allowed User IDs"), { target: { value: "9001, 9002" } });
    fireEvent.change(screen.getByLabelText("Webhook Secret Token (optional)"), { target: { value: "tg_secret_hdr" } });
    fireEvent.click(screen.getByRole("button", { name: "Save connector" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        extendedConnectorChannels.save,
        expect.objectContaining({
          provider: "telegram",
          mode: "webhook",
          botToken: "123456:ABC-DEF_789",
          webhookSecret: "tg_secret_hdr",
          allowedChatIds: [-1001234567890, 42],
          allowedUserIds: [9001, 9002],
        }),
      ),
    );
    expect(screen.getByLabelText("Bot Token")).toHaveValue("");
  });

  it("validates Jira Cloud HTTPS site URL, email, and project key chips before submitting", async () => {
    expect(isValidJiraSiteUrl("https://team.atlassian.net")).toBe(true);
    expect(isValidJiraSiteUrl("http://team.atlassian.net")).toBe(false);
    expect(isValidJiraSiteUrl("https://user:pass@team.atlassian.net")).toBe(false);
    expect(isValidJiraSiteUrl("https://team.atlassian.net/?token=abc")).toBe(false);

    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === extendedConnectorChannels.list) return { connectors: [], bots: sampleBots };
      if (channel === extendedConnectorChannels.save) {
        const body = payload as Record<string, unknown>;
        return {
          id: "jira-1",
          botId: String(body.botId),
          name: String(body.name),
          enabled: Boolean(body.enabled),
          config: {
            provider: "jira",
            siteUrl: String(body.siteUrl),
            email: String(body.email),
            apiTokenSaved: true,
            projectKeys: (body.projectKeys as string[]) ?? [],
          },
        } satisfies ExtendedConnectorRecord;
      }
      return null;
    });

    render(<ExtendedConnectorsCard language="en" invoke={invoke as never} bots={sampleBots} />);
    fireEvent.click(screen.getByRole("tab", { name: "Jira Cloud" }));

    // Reject HTTP (non-HTTPS) site URL
    const siteInput = screen.getByLabelText("Site URL");
    fireEvent.change(siteInput, { target: { value: "http://acme.atlassian.net" } });
    expect(siteInput).toHaveAttribute("aria-invalid", "true");
    fireEvent.click(screen.getByRole("button", { name: "Save connector" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Site URL must be a valid https:// URL");
    expect(invoke).not.toHaveBeenCalledWith(extendedConnectorChannels.save, expect.anything());

    // Enter valid HTTPS URL, email, token, and project keys via chips
    fireEvent.change(siteInput, { target: { value: "https://acme.atlassian.net" } });
    expect(siteInput).toHaveAttribute("aria-invalid", "false");
    fireEvent.change(screen.getByLabelText("Account Email"), { target: { value: "dev@acme.test" } });
    const tokenInput = screen.getByLabelText("API Token");
    expect(tokenInput).toHaveAttribute("type", "password");
    fireEvent.change(tokenInput, { target: { value: "ATATT3xSecretToken" } });

    const projectInput = screen.getByLabelText("Bound Project Keys");
    fireEvent.change(projectInput, { target: { value: "eng, ops" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(screen.getByText("ENG")).toBeInTheDocument();
    expect(screen.getByText("OPS")).toBeInTheDocument();

    // Remove OPS chip, then submit
    fireEvent.click(screen.getByRole("button", { name: "Remove project OPS" }));
    expect(screen.queryByText("OPS")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Save connector" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        extendedConnectorChannels.save,
        expect.objectContaining({
          provider: "jira",
          siteUrl: "https://acme.atlassian.net",
          email: "dev@acme.test",
          apiToken: "ATATT3xSecretToken",
          projectKeys: ["ENG"],
          botId: "bot-1",
          enabled: true,
        }),
      ),
    );
    expect(tokenInput).toHaveValue("");
    expect(await screen.findByText(/https:\/\/acme\.atlassian\.net · ENG/u)).toBeInTheDocument();
  });

  it("falls back cleanly to local mode without emitting alerts when IPC channels are unavailable", async () => {
    const invoke = vi.fn(async () => {
      throw new Error("no handler registered");
    });

    render(<ExtendedConnectorsCard language="en" invoke={invoke as never} bots={sampleBots} />);
    expect(await screen.findByText("Local config mode")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
