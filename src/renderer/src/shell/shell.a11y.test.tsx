// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot } from "../../../shared/contracts";
import type { RateLimitsSnapshot } from "../../../shared/rate-limits";
import { ImageLightbox, type LightboxImage } from "../components/ImageLightbox";
import { ActivityRail, type ActivityRailProps } from "./ActivityRail";
import { StatusBar } from "./StatusBar";
import { UsageQuotaPopover } from "./UsageQuotaPopover";

const NOW_MS = Date.parse("2026-11-25T08:00:00.000Z");

const host = (id: string): HostSnapshot => ({
  host: {
    id,
    displayName: id,
    address: `${id}.test`,
    sshPort: 22,
    username: "dev",
    authKind: "ssh-agent",
    preferredTransport: "ssh",
    createdAt: "",
    updatedAt: "",
  },
  runtimeState: "online",
  sessions: [],
});

const rateLimits: RateLimitsSnapshot = {
  refreshing: false,
  lastUpdatedAt: "2026-11-25T07:55:00.000Z",
  providers: [
    {
      provider: "claude",
      plan: "Team",
      status: "ok",
      updatedAt: "2026-11-25T07:55:00.000Z",
      windows: [
        { id: "5h", label: "5h", detailLabel: "5 小时窗口", detailLabelEn: "5-hour window", usedPercent: 25 },
      ],
    },
    {
      provider: "codex",
      plan: "Pro",
      status: "ok",
      updatedAt: "2026-11-25T07:55:00.000Z",
      windows: [
        { id: "weekly", label: "周", labelEn: "Wk", detailLabel: "每周窗口", detailLabelEn: "Weekly window", usedPercent: 60 },
      ],
    },
  ],
};

beforeEach(() => {
  const store = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, String(value)); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => { store.clear(); },
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Shell and overlay accessibility", () => {
  it("links StatusBar quota triggers to UsageQuotaPopover via aria-controls, exposes polite live status, and restores focus on Escape", () => {
    render(
      <StatusBar
        language="en"
        hosts={[host("dev-box")]}
        hookStatuses={{}}
        checking={true}
        syncing={false}
        onRecheck={vi.fn()}
        onOpenHost={vi.fn()}
        onOpenHosts={vi.fn()}
        core={{ ok: true, label: "Healthy" }}
        terminals={4}
        rateLimits={rateLimits}
      />,
    );

    const coreStatus = screen.getByRole("status");
    expect(coreStatus).toHaveAttribute("aria-live", "polite");
    expect(screen.getByLabelText("Open terminals: 4")).toHaveTextContent("4");
    expect(screen.getByRole("button", { name: "Recheck hosts and hooks" })).toHaveAttribute("aria-busy", "true");

    const codexTrigger = screen.getByRole("button", { name: /Codex/ });
    expect(codexTrigger).toHaveAttribute("aria-expanded", "false");
    expect(codexTrigger).not.toHaveAttribute("aria-controls");

    codexTrigger.focus();
    fireEvent.click(codexTrigger);

    const dialog = screen.getByRole("dialog", { name: "Agent usage and quotas" });
    expect(dialog).toHaveAttribute("aria-modal", "false");
    expect(dialog.id).toBeTruthy();
    expect(codexTrigger).toHaveAttribute("aria-expanded", "true");
    expect(codexTrigger).toHaveAttribute("aria-controls", dialog.id);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Agent usage and quotas" })).toBeNull();
    expect(codexTrigger).toHaveFocus();
  });

  it("supports listbox keyboard navigation (ArrowDown, ArrowUp, Home, End) and exposes progressbar semantics in UsageQuotaPopover", () => {
    render(
      <UsageQuotaPopover
        language="en"
        rateLimits={rateLimits}
        onClose={vi.fn()}
        nowMs={NOW_MS}
      />,
    );

    const listbox = screen.getByRole("listbox", { name: "Agents" });
    const options = within(listbox).getAllByRole("option");
    expect(options).toHaveLength(2);

    fireEvent.focus(options[0]!);
    options[0]!.focus();
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    const firstBar = screen.getByRole("progressbar", { name: /Weekly window 60%/ });
    expect(firstBar).toHaveAttribute("aria-valuenow", "60");
    expect(firstBar).toHaveAttribute("aria-valuemin", "0");
    expect(firstBar).toHaveAttribute("aria-valuemax", "100");

    fireEvent.keyDown(options[0]!, { key: "ArrowDown" });
    expect(options[1]).toHaveFocus();
    expect(options[1]).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("progressbar", { name: /5-hour window 25%/ })).toHaveAttribute("aria-valuenow", "25");

    fireEvent.keyDown(options[1]!, { key: "Home" });
    expect(options[0]).toHaveFocus();

    fireEvent.keyDown(options[0]!, { key: "End" });
    expect(options[1]).toHaveFocus();

    fireEvent.keyDown(options[1]!, { key: "ArrowUp" });
    expect(options[0]).toHaveFocus();
  });

  it("announces empty and loading states politely in UsageQuotaPopover", () => {
    const { rerender } = render(
      <UsageQuotaPopover
        language="en"
        rateLimits={{ refreshing: true, providers: [] }}
        onRefresh={vi.fn()}
        onClose={vi.fn()}
        nowMs={NOW_MS}
      />,
    );

    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).toHaveTextContent("Loading agent quotas…");
    expect(screen.getByRole("button", { name: "Refresh usage" })).toHaveAttribute("aria-busy", "true");

    rerender(
      <UsageQuotaPopover
        language="en"
        rateLimits={{ refreshing: false, providers: [] }}
        onRefresh={vi.fn()}
        onClose={vi.fn()}
        nowMs={NOW_MS}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("No live quotas available");
  });

  it("dismisses ActivityRail help menu on Tab and links shortcuts dialog via aria-labelledby", () => {
    const props: ActivityRailProps = {
      language: "en",
      homeActive: true,
      boardOpen: false,
      searchActive: false,
      autopilotActive: false,
      autopilotBadge: 0,
      pluginItems: [],
      sidebarVisible: true,
      onSelectHome: vi.fn(),
      onToggleBoard: vi.fn(),
      onOpenSearch: vi.fn(),
      onOpenAutomation: vi.fn(),
      onOpenPhone: vi.fn(),
      onOpenAutopilot: vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenCommandPalette: vi.fn(),
    };

    render(<ActivityRail {...props} />);
    const helpBtn = screen.getByRole("button", { name: "Help" });
    fireEvent.click(helpBtn);
    const menu = screen.getByRole("menu", { name: "Help" });
    fireEvent.keyDown(menu, { key: "Tab" });
    expect(screen.queryByRole("menu", { name: "Help" })).toBeNull();

    fireEvent.click(helpBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: "Keyboard shortcuts" }));
    const dialog = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
    const headingId = dialog.getAttribute("aria-labelledby");
    expect(headingId).toBeTruthy();
    expect(document.getElementById(headingId!)).toHaveTextContent("Keyboard shortcuts");
  });

  it("supports Home/End navigation and polite live caption announcements in ImageLightbox", () => {
    const images: LightboxImage[] = [
      { src: "blob:1", name: "alpha.png" },
      { src: "blob:2", name: "beta.png" },
      { src: "blob:3", name: "gamma.png" },
    ];
    function Harness() {
      const [index, setIndex] = useState(1);
      return <ImageLightbox images={images} index={index} language="en" onIndexChange={setIndex} onClose={vi.fn()} />;
    }
    render(<Harness />);

    const caption = screen.getByText("beta.png").closest("figcaption");
    expect(caption).toHaveAttribute("aria-live", "polite");
    expect(caption).toHaveAttribute("aria-atomic", "true");

    fireEvent.keyDown(window, { key: "End" });
    expect(screen.getByRole("img", { name: "gamma.png" })).toBeInTheDocument();
    expect(screen.getByText("3 / 3")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Home" });
    expect(screen.getByRole("img", { name: "alpha.png" })).toBeInTheDocument();
    expect(screen.getByText("1 / 3")).toBeInTheDocument();
  });

  it("declares :focus-visible rings and prefers-reduced-motion handling across shell and overlay stylesheets", () => {
    const files = [
      resolve(__dirname, "../components/image-lightbox.css"),
      resolve(__dirname, "../components/hover-tooltip.css"),
      resolve(__dirname, "./activity-rail.css"),
      resolve(__dirname, "./app-shell.css"),
      resolve(__dirname, "./usage-quota.css"),
    ];
    for (const file of files) {
      const css = readFileSync(file, "utf8");
      expect(css, `${file} should respect prefers-reduced-motion`).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    }
    for (const file of [files[0], files[2], files[3], files[4]]) {
      const css = readFileSync(file, "utf8");
      expect(css, `${file} should style :focus-visible`).toContain(":focus-visible");
    }
  });
});
