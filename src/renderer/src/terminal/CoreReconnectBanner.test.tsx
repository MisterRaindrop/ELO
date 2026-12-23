// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoreReconnectBanner } from "./CoreReconnectBanner";

afterEach(() => {
  cleanup();
});

describe("CoreReconnectBanner", () => {
  it("renders nothing when core is connected", () => {
    const { container } = render(<CoreReconnectBanner state="connected" language="zh-CN" />);
    expect(container.firstChild).toBeNull();
  });

  it("renders non-intrusive bilingual reconnecting status with attempt counter and manual retry action", () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      <CoreReconnectBanner state="reconnecting" language="zh-CN" attempt={2} onRetry={onRetry} />,
    );

    const status = screen.getByRole("status");
    expect(status.getAttribute("data-core-connection-state")).toBe("reconnecting");
    expect(status.textContent).toContain("核心服务正在重启");
    expect(status.textContent).toContain("第 2 次尝试");

    const retryButton = screen.getByRole("button", { name: "立即重试" });
    fireEvent.click(retryButton);
    expect(onRetry).toHaveBeenCalledOnce();

    rerender(<CoreReconnectBanner state="reconnecting" language="en" attempt={3} onRetry={onRetry} />);
    expect(screen.getByRole("status").textContent).toContain("Core service is restarting");
    expect(screen.getByRole("status").textContent).toContain("Attempt 3");
    expect(screen.getByRole("button", { name: "Retry now" })).toBeTruthy();
  });

  it("renders alert role for disconnected state with reason detail and disables button while retrying", () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      <CoreReconnectBanner
        state="disconnected"
        language="en"
        attempt={4}
        reason="IPC pipe closed"
        onRetry={onRetry}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert.getAttribute("data-core-connection-state")).toBe("disconnected");
    expect(alert.textContent).toContain("Disconnected from core service");
    expect(alert.textContent).toContain("Attempt 4");
    expect(alert.textContent).toContain("IPC pipe closed");

    const reconnectButton = screen.getByRole("button", { name: "Reconnect" });
    fireEvent.click(reconnectButton);
    expect(onRetry).toHaveBeenCalledOnce();

    rerender(
      <CoreReconnectBanner
        state="disconnected"
        language="zh-CN"
        retrying
        onRetry={onRetry}
      />,
    );
    const busyButton = screen.getByRole("button", { name: "正在重连…" }) as HTMLButtonElement;
    expect(busyButton.disabled).toBe(true);
    fireEvent.click(busyButton);
    expect(onRetry).toHaveBeenCalledOnce();
  });
});
