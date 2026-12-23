// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AppearancePage } from "./AppearancePage";
import { TerminalPage } from "./TerminalPage";
import { defaultDisplaySettings } from "../display-settings";

afterEach(cleanup);

it("places terminal typography under Appearance and Orca-style behaviour under Terminal", () => {
  const onChange = vi.fn();
  const props = { language: "en" as const, value: defaultDisplaySettings, onChange };
  const view = render(<AppearancePage {...props} onLanguageChange={vi.fn()} />);
  expect(screen.getByRole("radiogroup", { name: "Terminal theme" })).toBeInTheDocument();
  // Terminal typography Advanced disclosure holds Font weight, Bold font weight, Line height, Ligatures.
  const advancedButtons = screen.getAllByRole("button", { name: /Advanced/ });
  fireEvent.click(advancedButtons[1]!);
  fireEvent.change(screen.getByRole("spinbutton", { name: "Font weight" }), { target: { value: "500" } });
  expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ terminalFontWeight: 500 }));
  view.unmount();

  render(<TerminalPage {...props} />);
  expect(screen.queryByRole("radiogroup", { name: "Terminal theme" })).toBeNull();

  // GPU acceleration segmented control
  const gpuGroup = screen.getByRole("radiogroup", { name: "GPU acceleration" });
  fireEvent.click(gpuGroup.querySelectorAll<HTMLButtonElement>("button")[1]!);
  expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ terminalGpu: "on" }));

  // Color contrast segmented control -> Off sets ratio to 1
  const contrastGroup = screen.getByRole("radiogroup", { name: "Color contrast" });
  fireEvent.click(contrastGroup.querySelectorAll<HTMLButtonElement>("button")[1]!);
  expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ terminalMinimumContrastRatio: 1 }));

  // Scroll speed slider card
  fireEvent.change(screen.getByRole("slider", { name: "TUI scroll speed" }), { target: { value: "3" } });
  expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ terminalTuiScrollSensitivity: 3 }));

  // Focus follows mouse & OSC 52 switches
  fireEvent.click(screen.getByRole("switch", { name: "Focus follows mouse" }));
  expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ terminalFocusFollowsMouse: true }));

  fireEvent.click(screen.getByRole("switch", { name: "Allow TUI clipboard writes (OSC 52)" }));
  expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ terminalAllowOsc52Clipboard: false }));

  // Word separators & JIS Yen
  fireEvent.change(screen.getByRole("textbox", { name: "Word separators" }), { target: { value: " /" } });
  expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ terminalWordSeparator: " /" }));

  fireEvent.click(screen.getByRole("switch", { name: "JIS Yen (¥) to Backslash (\\)" }));
  expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ terminalJisYenToBackslash: true }));

  expect(screen.getByText(/tmux history is separate/)).toBeInTheDocument();
});

it("lets numeric fields be cleared while typing and restores invalid edits on blur", () => {
  render(<AppearancePage language="en" value={defaultDisplaySettings} onChange={vi.fn()} onLanguageChange={vi.fn()} />);
  fireEvent.click(screen.getAllByRole("button", { name: /Advanced/ })[1]!);
  const weight = screen.getByRole("spinbutton", { name: "Font weight" });
  fireEvent.change(weight, { target: { value: "" } });
  expect(weight).toHaveValue(null);
  fireEvent.blur(weight);
  expect(weight).toHaveValue(400);
});
