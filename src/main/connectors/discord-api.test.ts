import { describe, expect, it, vi } from "vitest";
import { ChatServiceError } from "./chat-http";
import { DiscordApi } from "./discord-api";

const token = "test-token";
const channelId = "500000000000000001";
const messageId = "600000000000000002";

describe("DiscordApi", () => {
  it.each([
    { label: "an empty body", body: null },
    { label: "an HTML error page", body: "<html>Something went wrong</html>" },
    { label: "an object without a message ID", body: "{}" },
    { label: "an invalid message ID", body: '{"id":"invalid"}' },
    { label: "a different message ID", body: '{"id":"600000000000000003"}' },
  ])("rejects a successful edit status with $label", async ({ body }) => {
    const api = new DiscordApi(async () => new Response(body, { status: 200 }));
    await expect(api.edit(token, channelId, messageId, { content: "Updated" }))
      .rejects.toThrow(new ChatServiceError("Discord 返回的消息格式无效。"));
  });

  it("accepts a message object for the edited message", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ id: messageId, content: "Updated" }));
    const api = new DiscordApi(fetcher);
    await expect(api.edit(token, channelId, messageId, { content: "Updated" })).resolves.toBeUndefined();
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(`https://discord.com/api/v10/channels/${channelId}/messages/${messageId}`,
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ content: "Updated", allowed_mentions: { parse: [] } }) }));
  });

  it("accepts an empty success response for typing", async () => {
    const api = new DiscordApi(async () => new Response(null, { status: 204 }));
    await expect(api.typing(token, channelId)).resolves.toBeUndefined();
  });
});
