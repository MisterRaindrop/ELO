import { describe, expect, it } from "vitest";
import { slackAppManifest, discordInviteUrl } from "./chat-connectors";
import { discordPlainText, markdownToSlack, slackMentionedUsers, slackPlainText, stripLeadingDiscordMention, stripLeadingSlackMention } from "./chat-markup";

describe("Slack markup as words", () => {
  it("names mentions and channels, shows links with their address, and keeps the writer's other text", () => {
    const people = new Map([["U0DANA", "Dana"]]);
    const channels = new Map([["C0GEN", "general"]]);
    expect(slackPlainText("<@U0DANA> see <#C0GEN> and <https://x.dev/a?b=1|the doc> &lt;b&gt; &amp; <!here>", people, channels))
      .toBe("@Dana see #general and the doc (https://x.dev/a?b=1) <b> & @here");
    expect(slackPlainText("<@U0NOBODY> <#C0GONE> <javascript:alert(1)|click> <not a token>")).toBe("@某人 #频道 click <not a token>");
    expect(slackPlainText("<@U0X|labelled> <!subteam^S0ABC|@devs>")).toBe("@labelled @devs");
    expect(slackMentionedUsers("<@U0A> <@U0B|b> <@U0A>")).toEqual(["U0A"]);
    expect(stripLeadingSlackMention("<@U0BOT>, <@U0BOT> 帮我看下", "U0BOT")).toBe("帮我看下");
  });

  it("turns a reply's markdown into mrkdwn that can't mention, broadcast or link on its own", () => {
    expect(markdownToSlack("## 结果\n**通过** ~~失败~~ [文档](https://x.dev/a|b) <@U0DANA> <!channel> a & b"))
      .toBe("*结果*\n*通过* ~失败~ <https://x.dev/a%7Cb|文档> &lt;@U0DANA&gt; &lt;!channel&gt; a &amp; b");
    expect(markdownToSlack("```\n**not bold** <x>\n```")).toBe("```\n**not bold** &lt;x&gt;\n```");
  });
});

describe("Discord markup as words", () => {
  it("names user mentions from the message, and roles, channels and emoji plainly", () => {
    const people = new Map([["300000000000000009", "dana"]]);
    expect(discordPlainText("<@300000000000000009> <@!300000000000000009> <@&400000000000000001> <#500000000000000005> <:party:600000000000000006>", people))
      .toBe("@dana @dana @某个角色 #频道 :party:");
    expect(stripLeadingDiscordMention("<@!100000000000000001> 你好", "100000000000000001")).toBe("你好");
  });
});

describe("setup helpers", () => {
  it("asks Slack for Socket Mode, the events Moshi reads and interactivity, with no request URL", () => {
    const manifest = slackAppManifest("小助手") as { settings: Record<string, unknown>; oauth_config: { scopes: { bot: string[] } }; display_information: { name: string } };
    expect(manifest.display_information.name).toBe("小助手");
    expect(manifest.settings).toMatchObject({ socket_mode_enabled: true, interactivity: { is_enabled: true }, event_subscriptions: { bot_events: expect.arrayContaining(["app_mention", "message.im", "message.channels"]) } });
    expect(JSON.stringify(manifest)).not.toMatch(/request_url|redirect_urls/u);
    expect(manifest.oauth_config.scopes.bot).toEqual(expect.arrayContaining(["chat:write", "app_mentions:read", "im:history", "users:read"]));
  });

  it("links to Discord's own authorize page, only for a real application id", () => {
    expect(discordInviteUrl("200000000000000002")).toBe("https://discord.com/oauth2/authorize?client_id=200000000000000002&scope=bot&permissions=309237713920");
    expect(discordInviteUrl("x&redirect_uri=https://evil")).toBeNull();
  });
});
