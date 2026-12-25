// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultDisplaySettings, PROFILE_AVATAR_COLORS, type DisplaySettings } from "../display-settings";
import { ProfileSettingsPage, type ProfileSettingsPageProps } from "./ProfileSettingsPage";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderProfile({ language = "zh-CN", onOpenProviderAccounts }: Partial<Pick<ProfileSettingsPageProps, "language" | "onOpenProviderAccounts">> = {}) {
  const onChange = vi.fn<(next: DisplaySettings) => void>();
  function ControlledProfile() {
    const [value, setValue] = useState(defaultDisplaySettings);
    return (
      <ProfileSettingsPage
        language={language}
        value={value}
        onChange={(next) => { onChange(next); setValue(next); }}
        onOpenProviderAccounts={onOpenProviderAccounts}
      />
    );
  }
  const { container, unmount } = render(<ControlledProfile />);
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  const upload = (file: File) => fireEvent.change(input, { target: { files: [file] } });
  return { onChange, input, upload, unmount };
}

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const pngUrl = `data:image/png;base64,${png}`;
const pngFile = () => new File([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], "avatar.png", { type: "image/png" });

function mockImage(decode: () => Promise<void> = async () => {}) {
  vi.stubGlobal("Image", class {
    naturalWidth = 480;
    naturalHeight = 320;
    decode = decode;
  });
}

describe("ProfileSettingsPage", () => {
  it.each([
    ["zh-CN", "本地用户", "本地", "用户名", "恢复默认", "上传头像"],
    ["en", "Local user", "LU", "Display name", "Reset", "Upload avatar"],
  ] as const)("previews, edits and resets the local name in %s", (language, fallback, initials, label, reset, upload) => {
    const { onChange } = renderProfile({ language });
    const name = screen.getByRole("textbox", { name: label });
    const [preview] = screen.getAllByRole("button", { name: upload });
    expect(name).toHaveValue("");
    expect(name).toHaveAttribute("maxlength", "64");
    expect(screen.getByText(fallback)).toBeVisible();
    expect(preview).toHaveTextContent(initials);
    expect(screen.queryByRole("button", { name: reset })).toBeNull();

    fireEvent.change(name, { target: { value: "   " } });
    expect(screen.getByText(fallback)).toBeVisible();
    expect(screen.queryByRole("button", { name: reset })).toBeNull();
    fireEvent.change(name, { target: { value: "  Ada 小林  " } });
    expect(onChange).toHaveBeenLastCalledWith({ ...defaultDisplaySettings, profileDisplayName: "  Ada 小林  " });
    expect(screen.getByText("Ada 小林")).toBeVisible();
    expect(preview).toHaveTextContent("A小");

    fireEvent.click(screen.getByRole("button", { name: reset }));
    expect(onChange).toHaveBeenLastCalledWith(defaultDisplaySettings);
    expect(name).toHaveValue("");
    expect(screen.getByText(fallback)).toBeVisible();
    expect(preview).toHaveTextContent(initials);
    expect(screen.queryByRole("button", { name: reset })).toBeNull();
  });

  it("marks the selected swatch, updates the monogram and supports arrow keys", () => {
    const { onChange } = renderProfile({ language: "en" });
    const group = within(screen.getByRole("radiogroup", { name: "Avatar color" }));
    expect(group.getAllByRole("radio")).toHaveLength(8);
    for (const { labelEn } of PROFILE_AVATAR_COLORS) {
      expect(group.getByRole("radio", { name: labelEn })).toHaveAttribute("title", labelEn);
    }
    const gold = group.getByRole("radio", { name: "Warm Gold", checked: true });
    const blue = group.getByRole("radio", { name: "Sky Blue" });
    fireEvent.click(blue);
    expect(onChange).toHaveBeenCalledWith({ ...defaultDisplaySettings, profileAvatarColor: "#3b82f6" });
    expect(gold).toHaveAttribute("aria-checked", "false");
    expect(blue).toHaveAttribute("aria-checked", "true");
    expect(blue).toHaveTextContent("✓");
    expect(screen.getAllByRole("button", { name: "Upload avatar" })[0]).toHaveStyle({ backgroundColor: "#3b82f6" });

    fireEvent.keyDown(blue, { key: "ArrowRight" });
    expect(group.getByRole("radio", { name: "Violet", checked: true })).toHaveFocus();
  });

  it("opens the same hidden picker from both buttons and allows removing and reusing a PNG without canvas", async () => {
    mockImage();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const { input, onChange, upload } = renderProfile();
    expect(input).not.toBeVisible();
    expect(input).toHaveAttribute("accept", "image/png,image/jpeg,image/webp,image/gif");
    const click = vi.spyOn(input, "click");
    const [preview, action] = screen.getAllByRole("button", { name: "上传头像" });
    fireEvent.click(preview);
    fireEvent.click(action);
    expect(click).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "移除头像" })).toBeNull();

    const file = pngFile();
    const resetPicker = vi.spyOn(input, "value", "set");
    upload(file);
    const remove = await screen.findByRole("button", { name: "移除头像" });
    expect(resetPicker).toHaveBeenCalledWith("");
    expect(onChange).toHaveBeenCalledWith({ ...defaultDisplaySettings, profileAvatarDataUrl: pngUrl });
    expect(within(preview).getByAltText("")).toHaveAttribute("src", pngUrl);
    fireEvent.click(remove);
    expect(onChange).toHaveBeenLastCalledWith(defaultDisplaySettings);
    expect(remove).not.toBeInTheDocument();
    expect(preview).toHaveTextContent("本地");
    upload(file);
    expect(await screen.findByRole("button", { name: "移除头像" })).toBeVisible();
    expect(onChange).toHaveBeenCalledTimes(3);
  });

  it.each(["webp", "jpeg"])("center-crops to 160 × 160 and saves a %s image", async (format) => {
    mockImage();
    const drawImage = vi.fn();
    const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    const url = `data:image/${format};base64,QUJD`;
    const encode = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(url);
    if (format === "jpeg") encode.mockReturnValueOnce(pngUrl);
    const { onChange, upload } = renderProfile();
    upload(pngFile());
    await waitFor(() => expect(onChange).toHaveBeenCalledOnce());
    expect(context.mock.contexts[0]).toMatchObject({ width: 160, height: 160 });
    expect(drawImage).toHaveBeenCalledWith(expect.objectContaining({ src: pngUrl }), 80, 0, 320, 320, 0, 0, 160, 160);
    expect(encode).toHaveBeenNthCalledWith(1, "image/webp", 0.88);
    expect(encode).toHaveBeenLastCalledWith(`image/${format}`, 0.88);
    expect(onChange).toHaveBeenCalledWith({ ...defaultDisplaySettings, profileAvatarDataUrl: url });
  });

  it.each([
    { name: "text.txt", type: "text/plain", size: 4, message: "PNG" },
    { name: "avatar.svg", type: "image/svg+xml", size: 6, message: "PNG" },
    { name: "big.jpg", type: "image/jpeg", size: 5 * 1024 * 1024 + 1, message: "5 MB" },
  ])("rejects $name before reading the file", async ({ name, type, size, message }) => {
    const read = vi.spyOn(FileReader.prototype, "readAsDataURL");
    const { onChange, upload } = renderProfile();
    upload(new File([new Uint8Array(size)], name, { type }));
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(read).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("reports a file read failure and clears it when a retry succeeds", async () => {
    vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementationOnce(function (this: FileReader) {
      this.dispatchEvent(new ProgressEvent("error"));
    });
    const { onChange, upload } = renderProfile({ language: "en" });
    upload(pngFile());
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not read");
    expect(onChange).not.toHaveBeenCalled();
    upload(pngFile());
    expect(await screen.findByRole("button", { name: "Remove avatar" })).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("falls back after decode failure only when the original data URL fits local storage", async () => {
    mockImage(async () => { throw new Error("Decode failed"); });
    const { onChange, upload } = renderProfile({ language: "en" });
    upload(new File([new Uint8Array(262_485)], "avatar.png", { type: "image/png" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("too large to save");
    expect(onChange).not.toHaveBeenCalled();
    upload(pngFile());
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ ...defaultDisplaySettings, profileAvatarDataUrl: pngUrl }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("preserves changes made while the file is being read", async () => {
    const { onChange, upload } = renderProfile();
    upload(pngFile());
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "新名字" } });
    fireEvent.click(screen.getByRole("radio", { name: "松林绿" }));
    await screen.findByRole("button", { name: "移除头像" });
    expect(onChange).toHaveBeenLastCalledWith({
      ...defaultDisplaySettings, profileDisplayName: "新名字", profileAvatarColor: "#4a7c59", profileAvatarDataUrl: pngUrl,
    });
  });

  it("ignores an older upload that finishes after removal", async () => {
    const { onChange, upload } = renderProfile();
    upload(pngFile());
    const remove = await screen.findByRole("button", { name: "移除头像" });
    let finish!: () => void;
    const decode = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    mockImage(decode);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    upload(pngFile());
    await waitFor(() => expect(decode).toHaveBeenCalledOnce());
    fireEvent.click(remove);
    await act(async () => { finish(); });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith(defaultDisplaySettings);
    expect(screen.queryByRole("button", { name: "移除头像" })).toBeNull();
  });

  it("offers the provider account shortcut only when wired up", () => {
    const { unmount } = renderProfile({ language: "en" });
    expect(screen.getByText("Account & sync")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Manage AI provider accounts" })).toBeNull();
    unmount();
    const onOpenProviderAccounts = vi.fn();
    const { onChange } = renderProfile({ onOpenProviderAccounts });
    fireEvent.click(screen.getByRole("button", { name: "管理 AI 提供商账户" }));
    expect(onOpenProviderAccounts).toHaveBeenCalledOnce();
    expect(onChange).not.toHaveBeenCalled();
  });
});
