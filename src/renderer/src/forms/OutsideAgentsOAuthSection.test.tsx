// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildOAuthSnippets,
  deriveProtectedResourceMetadataUrl,
  OAUTH_ACCESS_TTL_MS,
  oauthMcpChannels,
  OutsideAgentsOAuthSection,
  type AuthorizedOAuthClient,
} from "./OutsideAgentsOAuthSection";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const ISSUED_AT = Date.UTC(2026, 5, 1, 12, 0, 0);
const SAMPLE_CLIENTS: AuthorizedOAuthClient[] = [
  {
    clientId: "cli-claude-01",
    clientName: "Claude Code CLI",
    scope: "supervised",
    issuedAt: ISSUED_AT,
    expiresAt: ISSUED_AT + OAUTH_ACCESS_TTL_MS,
  },
  {
    clientId: "cli-chatgpt-02",
    clientName: "ChatGPT Connector",
    scope: "read-only",
    issuedAt: ISSUED_AT,
  },
];

describe("OutsideAgentsOAuthSection", () => {
  it("generates accurate setup snippets for Claude Code, Codex, and ChatGPT / Generic OAuth MCP", async () => {
    const endpoint = "https://elo.team.example/mcp";
    expect(deriveProtectedResourceMetadataUrl(endpoint)).toBe(
      "https://elo.team.example/.well-known/oauth-protected-resource",
    );

    const snippets = buildOAuthSnippets(endpoint);
    expect(snippets.claudeCode).toBe(
      "claude mcp add --transport http elo https://elo.team.example/mcp && claude mcp login elo",
    );
    expect(snippets.codex).toBe(
      "codex mcp add elo --url https://elo.team.example/mcp && codex mcp login elo",
    );
    expect(snippets.generic).toContain("https://elo.team.example/mcp");
    expect(snippets.generic).toContain("S256");

    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const invoke = vi.fn(async (channel: string) => {
      if (channel === oauthMcpChannels.status) {
        return {
          endpointUrl: endpoint,
          running: true,
          clients: [],
        };
      }
      return null;
    });

    render(<OutsideAgentsOAuthSection language="en" invoke={invoke as never} />);

    expect(await screen.findByTestId("oauth-mcp-endpoint-url")).toHaveTextContent(endpoint);
    expect(screen.getByTestId("oauth-mcp-metadata-url")).toHaveTextContent(
      "https://elo.team.example/.well-known/oauth-protected-resource",
    );
    expect(screen.getByTestId("oauth-snippet-claude")).toHaveTextContent(snippets.claudeCode);
    expect(screen.getByTestId("oauth-snippet-codex")).toHaveTextContent(snippets.codex);
    expect(screen.getByTestId("oauth-snippet-generic")).toHaveTextContent("PKCE (S256)");

    fireEvent.click(screen.getByRole("button", { name: "Copy Claude Code setup" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(snippets.claudeCode));

    fireEvent.click(screen.getByRole("button", { name: "Copy Codex setup" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(snippets.codex));

    fireEvent.click(screen.getByRole("button", { name: "Copy ChatGPT / Generic OAuth MCP setup" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(snippets.generic));
  });

  it("selects scope and generates & displays a one-time pairing code", async () => {
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === oauthMcpChannels.status) {
        return {
          endpointUrl: "http://127.0.0.1:47821/mcp",
          running: true,
          clients: [],
        };
      }
      if (channel === oauthMcpChannels.createPairingCode) {
        return {
          code: "pair_9f8e7d6c5b4a3210",
          scope: (payload as { scope: string }).scope,
        };
      }
      return null;
    });

    render(<OutsideAgentsOAuthSection language="en" invoke={invoke as never} />);

    const scopeGroup = await screen.findByRole("radiogroup", { name: "Grant scope" });
    expect(within(scopeGroup).getByRole("radio", { name: "Read only" })).toBeChecked();

    fireEvent.click(within(scopeGroup).getByRole("radio", { name: "Full access" }));
    expect(within(scopeGroup).getByRole("radio", { name: "Full access" })).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Generate One-Time Pairing Code" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(oauthMcpChannels.createPairingCode, { scope: "full-access" }),
    );

    expect(await screen.findByTestId("oauth-pairing-code")).toHaveTextContent("pair_9f8e7d6c5b4a3210");
  });

  it("renders the authorized OAuth clients table with 30-day expiry and revokes a client", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === oauthMcpChannels.status) {
        return {
          endpointUrl: "http://127.0.0.1:47821/mcp",
          running: true,
          clients: SAMPLE_CLIENTS,
        };
      }
      if (channel === oauthMcpChannels.revokeClient) {
        return { revoked: true };
      }
      return null;
    });

    render(<OutsideAgentsOAuthSection language="en" invoke={invoke as never} />);

    const table = await screen.findByRole("table", { name: "Authorized OAuth Clients" });
    expect(within(table).getByText("Claude Code CLI")).toBeInTheDocument();
    expect(within(table).getByText("ChatGPT Connector")).toBeInTheDocument();
    expect(within(table).getByText("Supervised")).toBeInTheDocument();
    expect(within(table).getByText("Read only")).toBeInTheDocument();
    // 30-day expiry after Jun 1, 2026 is Jul 1, 2026
    expect(within(table).getAllByText(/Jul 1, 2026/u).length).toBeGreaterThanOrEqual(2);

    fireEvent.click(within(table).getByRole("button", { name: "Revoke Claude Code CLI" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(oauthMcpChannels.revokeClient, { clientId: "cli-claude-01" }),
    );
    await waitFor(() => expect(within(table).queryByText("Claude Code CLI")).toBeNull());
    expect(within(table).getByText("ChatGPT Connector")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Revoked OAuth access for “Claude Code CLI”.");
  });

  it("works cleanly in zh-CN local preview mode without IPC", async () => {
    render(<OutsideAgentsOAuthSection language="zh-CN" initialEndpointUrl="https://my-mac.ts.net/mcp" />);

    expect(screen.getByRole("region", { name: "外部 Agent（OAuth 2.1 MCP）" })).toBeInTheDocument();
    expect(screen.getByTestId("oauth-mcp-endpoint-url")).toHaveTextContent("https://my-mac.ts.net/mcp");
    fireEvent.click(screen.getByRole("button", { name: "生成一次性配对码" }));
    const codeEl = await screen.findByTestId("oauth-pairing-code");
    expect(codeEl.textContent?.length).toBeGreaterThanOrEqual(16);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
