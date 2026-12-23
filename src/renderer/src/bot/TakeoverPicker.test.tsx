// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentBackendDescription } from "../../../shared/execution-contracts";
import { TakeoverPicker } from "./ExecutionViews";

afterEach(cleanup);

const capabilities = { enforcesReadOnly: true, resume: true, approvals: true, questions: true, locations: ["local"] as const };
const backends: AgentBackendDescription[] = [
  { id: "codex", label: "Codex", capabilities, availability: { ok: true } },
  { id: "claude", label: "Claude", capabilities, availability: { ok: false, reason: "未找到 Claude Code CLI" } },
];

describe("TakeoverPicker native backends", () => {
  it("offers a new session per backend and keeps unavailable ones disabled with the reason", () => {
    const onCreateNative = vi.fn();
    render(<TakeoverPicker options={[]} initial={[]} nativeBackends={backends} onCancel={vi.fn()} onConfirm={vi.fn()} onCreateNative={onCreateNative} />);
    fireEvent.click(screen.getByRole("button", { name: "Codex…" }));
    expect(onCreateNative).toHaveBeenCalledWith("codex", { hostId: "moshi-core" });
    const claude = screen.getByRole("button", { name: "Claude…" });
    expect(claude).toHaveProperty("disabled", true);
    expect(claude.getAttribute("title")).toBe("未找到 Claude Code CLI");
  });

  it("creates a remote session only with an absolute path typed for the chosen host", () => {
    const onCreateNative = vi.fn();
    const remoteCapable = backends.map((backend) => ({ ...backend, capabilities: { ...backend.capabilities, locations: ["local", "ssh"] as const } }));
    render(<TakeoverPicker options={[]} initial={[]} nativeBackends={remoteCapable} nativeHosts={[{ id: "host-a", name: "host-a" }]}
      onCancel={vi.fn()} onConfirm={vi.fn()} onCreateNative={onCreateNative} />);
    fireEvent.change(screen.getByRole("combobox", { name: "运行位置" }), { target: { value: "host-a" } });
    const codex = screen.getByRole("button", { name: "Codex" });
    expect(codex).toHaveProperty("disabled", true);
    fireEvent.change(screen.getByRole("textbox", { name: "远程项目路径" }), { target: { value: " /root/repo " } });
    // Local availability does not matter remotely: Claude is missing on this Mac but can run on the host.
    expect(screen.getByRole("button", { name: "Claude" })).toHaveProperty("disabled", false);
    fireEvent.click(codex);
    expect(onCreateNative).toHaveBeenCalledWith("codex", { hostId: "host-a", cwd: "/root/repo" });
  });

  it("asks for a worktree only for a project on this Mac", () => {
    const onCreateNative = vi.fn();
    render(<TakeoverPicker options={[]} initial={[]} nativeBackends={backends} nativeHosts={[{ id: "host-a", name: "host-a" }]} onCancel={vi.fn()} onConfirm={vi.fn()} onCreateNative={onCreateNative} />);
    fireEvent.click(screen.getByRole("checkbox", { name: /独立 worktree/u }));
    fireEvent.click(screen.getByRole("button", { name: "Codex…" }));
    expect(onCreateNative).toHaveBeenCalledWith("codex", { hostId: "moshi-core", worktree: true });
    fireEvent.change(screen.getByRole("combobox", { name: "运行位置" }), { target: { value: "host-a" } });
    expect(screen.queryByRole("checkbox", { name: /独立 worktree/u })).toBeNull();
  });
});
