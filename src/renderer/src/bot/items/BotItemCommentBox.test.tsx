// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BotItemCommentBox } from "./BotItemCommentBox";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("allocates only accepted image previews and revokes on removal, send and unmount", async () => {
  const create = vi.fn(() => "blob:preview");
  const revoke = vi.fn();
  vi.stubGlobal("URL", { createObjectURL: create, revokeObjectURL: revoke });
  const invoke = vi.fn().mockResolvedValue({ id: "saved", kind: "image" });
  const onSend = vi.fn().mockResolvedValue(undefined);
  const view = render(<BotItemCommentBox client={{ invoke, onChanged: vi.fn() }} replyingTo={null} onSend={onSend} />);
  const image = new File(["x"], "x.png", { type: "image/png" });
  const paste = (...files: File[]) => fireEvent.paste(view.container.querySelector("textarea")!, { clipboardData: { files } });
  paste(image, image);
  await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  fireEvent.click(view.container.querySelector("li button")!);
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:preview");
  paste(image);
  await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
  fireEvent.click(view.container.querySelector(".bot-item-comment__send")!);
  await waitFor(() => expect(revoke).toHaveBeenCalledTimes(2));
  expect(onSend).toHaveBeenCalledWith("", [{ id: "saved", kind: "image", label: "x.png" }], false);
  paste(image);
  await waitFor(() => expect(create).toHaveBeenCalledTimes(3));
  view.unmount();
  expect(revoke).toHaveBeenCalledTimes(3);
});
