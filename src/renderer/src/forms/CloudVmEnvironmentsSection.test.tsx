// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EnvironmentRecipe } from "../../../shared/project-contract";
import {
  BUILTIN_CLOUD_VM_TEMPLATES,
  CloudVmEnvironmentsSection,
  formatEnvironmentRecipeYaml,
  type EnvironmentDiagnostic,
} from "./CloudVmEnvironmentsSection";
import { WorktreeVmBadge, type VmLifecycleState } from "../session/WorktreeVmBadge";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const configuredRecipes: Record<string, EnvironmentRecipe> = {
  "dev-box": {
    id: "dev-box",
    label: "Team DevContainer",
    provider: "devcontainer",
    connection: "docker-exec",
    autoSuspendIdleMinutes: 45,
    default: true,
    lifecycle: {
      create: "devcontainer up --workspace-folder \"$ELO_WORKTREE_PATH\"",
      suspend: "docker stop \"$ELO_CONTAINER_ID\"",
      resume: "docker start \"$ELO_CONTAINER_ID\"",
      destroy: "docker rm -f \"$ELO_CONTAINER_ID\"",
      doctor: "devcontainer --version && docker info",
    },
  },
  "fly-gpu": {
    id: "fly-gpu",
    label: "Fly GPU",
    provider: "fly",
    connection: "ssh",
    lifecycle: {
      create: "flyctl machine run",
      destroy: "flyctl machine destroy",
    },
  },
};

describe("CloudVmEnvironmentsSection", () => {
  it("renders configured elo.yaml environment recipes with metadata badges", () => {
    render(<CloudVmEnvironmentsSection language="en" recipes={configuredRecipes} />);

    const list = screen.getByRole("list", { name: "Configured elo.yaml recipes" });
    expect(within(list).getByText("Team DevContainer")).toBeInTheDocument();
    expect(within(list).getByText("dev-box")).toBeInTheDocument();
    expect(within(list).getByText("Default")).toBeInTheDocument();
    expect(within(list).getByText("Provider: DevContainer")).toBeInTheDocument();
    expect(within(list).getByText("Connection: docker-exec")).toBeInTheDocument();
    expect(within(list).getByText("Auto-suspend 45m")).toBeInTheDocument();

    expect(within(list).getByText("Fly GPU")).toBeInTheDocument();
    expect(within(list).getByText("Provider: Fly.io")).toBeInTheDocument();
    expect(within(list).getByText("Connection: ssh")).toBeInTheDocument();
  });

  it("switches across Docker, DevContainer, Modal, Fly.io, and Plain SSH templates and generates elo.yaml snippets", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    render(<CloudVmEnvironmentsSection language="en" />);

    const picker = screen.getByRole("group", { name: "Environment recipe templates" });
    const expectations: Array<{
      button: string;
      provider: string;
      connection: string;
      commandNeedle: string;
      supportsSuspend: boolean;
    }> = [
      {
        button: "Docker",
        provider: "provider: docker",
        connection: "connection: docker-exec",
        commandNeedle: "docker run -d",
        supportsSuspend: true,
      },
      {
        button: "DevContainer",
        provider: "provider: devcontainer",
        connection: "connection: docker-exec",
        commandNeedle: "devcontainer up",
        supportsSuspend: true,
      },
      {
        button: "Modal",
        provider: "provider: modal",
        connection: "connection: elo-serve",
        commandNeedle: "modal.Sandbox.create",
        supportsSuspend: false,
      },
      {
        button: "Fly.io",
        provider: "provider: fly",
        connection: "connection: ssh",
        commandNeedle: "flyctl machine run",
        supportsSuspend: true,
      },
      {
        button: "Plain SSH",
        provider: "provider: ssh",
        connection: "connection: ssh",
        commandNeedle: "BatchMode=yes",
        supportsSuspend: false,
      },
    ];

    for (const item of expectations) {
      const btn = within(picker).getByRole("button", { name: item.button });
      fireEvent.click(btn);
      expect(btn).toHaveAttribute("aria-pressed", "true");

      const snippet = screen.getByTestId("cloud-vm-yaml-snippet").textContent ?? "";
      expect(snippet).toContain("environments:");
      expect(snippet).toContain(item.provider);
      expect(snippet).toContain(item.connection);
      expect(snippet).toContain(item.commandNeedle);

      const lifecycleList = screen.getByRole("list", { name: "Lifecycle commands" });
      expect(within(lifecycleList).getByText("create")).toBeInTheDocument();
      expect(within(lifecycleList).getByText("suspend")).toBeInTheDocument();
      expect(within(lifecycleList).getByText("resume")).toBeInTheDocument();
      expect(within(lifecycleList).getByText("destroy")).toBeInTheDocument();
      expect(within(lifecycleList).getByText("doctor")).toBeInTheDocument();
      if (!item.supportsSuspend) {
        expect(within(lifecycleList).getAllByText("Not supported by this recipe").length).toBeGreaterThanOrEqual(2);
      }
    }

    fireEvent.click(screen.getByRole("button", { name: "Copy snippet" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0]?.[0]).toContain("provider: ssh");
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("formats valid elo.yaml snippets for every built-in template", () => {
    expect(BUILTIN_CLOUD_VM_TEMPLATES.map((t) => t.recipe.provider)).toEqual([
      "docker",
      "devcontainer",
      "modal",
      "fly",
      "ssh",
    ]);
    for (const preset of BUILTIN_CLOUD_VM_TEMPLATES) {
      const yaml = formatEnvironmentRecipeYaml(preset.recipe);
      expect(yaml).toContain(`  ${preset.recipe.id}:`);
      expect(yaml).toContain(`    provider: ${preset.recipe.provider}`);
      expect(yaml).toContain(`    connection: ${preset.recipe.connection}`);
      expect(yaml).toContain("    lifecycle:");
      expect(yaml).toContain("      create:");
      expect(yaml).toContain("      destroy:");
    }
  });

  it("runs Doctor diagnostics and renders pass/fail check rows", async () => {
    const diagnostics: EnvironmentDiagnostic[] = [
      { check: "docker", passed: true, message: "Docker Engine 27.1.0 reachable" },
      { check: "devcontainer", passed: false, message: "devcontainer CLI not found in PATH" },
    ];
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "cloudVm:doctor") return diagnostics;
      return undefined;
    });

    render(
      <CloudVmEnvironmentsSection
        language="en"
        recipes={configuredRecipes}
        workspaceRoot="/repo/app"
        invoke={invoke as never}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Run Doctor: Team DevContainer" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "cloudVm:doctor",
        expect.objectContaining({ recipeId: "dev-box", workspaceRoot: "/repo/app" }),
      ),
    );

    expect(await screen.findByText("Doctor diagnostics · Team DevContainer")).toBeInTheDocument();
    expect(screen.getByText("Checks require attention")).toBeInTheDocument();
    expect(screen.getByText("Docker Engine 27.1.0 reachable")).toBeInTheDocument();
    expect(screen.getByText("devcontainer CLI not found in PATH")).toBeInTheDocument();
    expect(screen.getByText("Pass")).toBeInTheDocument();
    expect(screen.getByText("Fail")).toBeInTheDocument();
  });
});

describe("WorktreeVmBadge", () => {
  it("transitions cleanly through Suspend -> Resume -> Destroy VM states and Doctor", async () => {
    let resolveSuspend!: (value: VmLifecycleState) => void;
    const onSuspend = vi.fn(
      () =>
        new Promise<VmLifecycleState>((resolve) => {
          resolveSuspend = resolve;
        }),
    );
    const onResume = vi.fn(async (): Promise<VmLifecycleState> => "running");
    const onDestroy = vi.fn(async (): Promise<VmLifecycleState> => "unprovisioned");
    const onDoctor = vi.fn(async (): Promise<EnvironmentDiagnostic[]> => [
      { check: "flyctl", passed: true, message: "OK" },
    ]);

    render(
      <WorktreeVmBadge
        language="en"
        state="running"
        provider="fly"
        onSuspend={onSuspend}
        onResume={onResume}
        onDestroy={onDestroy}
        onDoctor={onDoctor}
      />,
    );

    const pill = () => screen.getByRole("button", { name: /Fly\.io VM/u });
    expect(pill()).toHaveAttribute("data-vm-state", "running");

    // Suspend: running -> suspending -> suspended
    fireEvent.click(pill());
    const menu = screen.getByRole("menu", { name: "VM lifecycle actions" });
    expect(within(menu).getByRole("menuitem", { name: "Suspend VM" })).toBeEnabled();
    expect(within(menu).getByRole("menuitem", { name: "Resume VM" })).toBeDisabled();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Suspend VM" }));

    expect(pill()).toHaveAttribute("data-vm-state", "suspending");
    resolveSuspend("suspended");
    await waitFor(() => expect(pill()).toHaveAttribute("data-vm-state", "suspended"));
    expect(onSuspend).toHaveBeenCalledTimes(1);

    // Resume: suspended -> running
    fireEvent.click(pill());
    const resumeMenu = screen.getByRole("menu", { name: "VM lifecycle actions" });
    expect(within(resumeMenu).getByRole("menuitem", { name: "Suspend VM" })).toBeDisabled();
    expect(within(resumeMenu).getByRole("menuitem", { name: "Resume VM" })).toBeEnabled();
    fireEvent.click(within(resumeMenu).getByRole("menuitem", { name: "Resume VM" }));
    await waitFor(() => expect(pill()).toHaveAttribute("data-vm-state", "running"));
    expect(onResume).toHaveBeenCalledTimes(1);

    // Doctor check inside menu
    fireEvent.click(pill());
    fireEvent.click(screen.getByRole("menuitem", { name: "Doctor" }));
    expect(await screen.findByText("Doctor: 1/1 checks passed")).toBeInTheDocument();

    // Destroy: running -> unprovisioned
    fireEvent.click(screen.getByRole("menuitem", { name: "Destroy VM" }));
    await waitFor(() => expect(pill()).toHaveAttribute("data-vm-state", "unprovisioned"));
    expect(onDestroy).toHaveBeenCalledTimes(1);
  });

  it("shows error state when a lifecycle transition fails", async () => {
    const onSuspend = vi.fn(async () => {
      throw new Error("VM host unreachable");
    });

    render(
      <WorktreeVmBadge
        language="en"
        state="running"
        provider="docker"
        onSuspend={onSuspend}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Docker VM/u }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Suspend VM" }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Docker VM/u })).toHaveAttribute("data-vm-state", "error"),
    );
    fireEvent.click(screen.getByRole("button", { name: /Docker VM/u }));
    expect(screen.getByRole("alert")).toHaveTextContent("VM host unreachable");
  });

  it("renders Hibernated · Click to Resume pill and KeepAlive reason tooltip", async () => {
    const onWake = vi.fn().mockResolvedValue(undefined);
    const view = render(
      <WorktreeVmBadge
        language="en"
        hibernation={{
          hibernated: true,
          agentId: "codex",
          hibernatedReason: "Idle for 30m in background.",
          onWake,
        }}
      />,
    );

    const wakeBtn = screen.getByRole("button", { name: "Hibernated · Click to Resume" });
    expect(wakeBtn).toHaveAttribute("title", "Idle for 30m in background. (codex)");
    fireEvent.click(wakeBtn);
    await waitFor(() => expect(onWake).toHaveBeenCalledTimes(1));

    view.rerender(
      <WorktreeVmBadge
        language="en"
        hibernation={{
          hibernated: false,
          keepAliveReason: "mobileAttached",
        }}
      />,
    );

    const awakePill = screen.getByRole("status", { name: /Awake/u });
    expect(awakePill).toHaveAttribute(
      "title",
      "Kept awake: a mobile or web remote client is currently attached.",
    );
  });
});
