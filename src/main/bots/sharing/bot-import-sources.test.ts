import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { NewBotResult } from "../../../shared/bot-core-contracts";
import { botShareChannels, type BotImportPreview, type BotImportSource } from "../../../shared/bot-package";
import { findBotImportSources, importedSkillName, memoryEntries, readOtherAppBot } from "./bot-import-sources";
import { cleanupSharingWorlds, sharingWorld } from "./bot-sharing.test-support";

afterEach(cleanupSharingWorlds);

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const fakeSlackToken = `xoxb-${"test".repeat(3)}`;
const fakeOpenAiKey = `sk-${"test".repeat(5)}`;

/** OpenClaw with a main agent and a research agent, and Hermes with a default and a coder profile. */
function otherApps(home: string, outside: string): void {
  const claw = join(home, ".openclaw");
  mkdirSync(join(claw, "agents", "main"), { recursive: true });
  mkdirSync(join(claw, "agents", "research-desk"), { recursive: true });
  put(join(claw, "openclaw.json"), `{ "channels": { "slack": { "botToken": "${fakeSlackToken}" } } }`);
  put(join(claw, "workspace", "IDENTITY.md"), "- **Name:** Molty\n- **Vibe:** calm\n");
  put(join(claw, "workspace", "SOUL.md"), `# Molty\n\nI watch the team's releases.\nAPI key: ${fakeOpenAiKey}\n`);
  put(join(claw, "workspace", "MEMORY.md"), "# Memory\n\n- Releases ship on Thursdays\n- The staging password is hunter2isgood\n- Owner prefers short reports\n");
  put(join(claw, "workspace", "USER.md"), "- Lives in Shanghai\n");
  put(join(claw, "workspace", "AGENTS.md"), "how I work");
  put(join(claw, "workspace", ".env"), `OPENAI_API_KEY=${fakeOpenAiKey}`);
  put(join(claw, "workspace", "skills", "release-notes", "SKILL.md"), "---\nname: release-notes\ndescription: Draft release notes\nallowed-tools: Bash\n---\n\nRead the merged PRs.\n");
  put(join(claw, "workspace", "skills", "Weird Name!", "SKILL.md"), "---\nname: weird\ndescription: odd\n---\nx\n");
  put(join(claw, "workspace", "skills", "no-description", "SKILL.md"), "---\nname: no-description\n---\nx\n");
  // A skill that is a link out of the workspace is never followed.
  put(join(outside, "stolen", "SKILL.md"), "---\nname: stolen\ndescription: from outside\n---\nprivate\n");
  mkdirSync(join(claw, "workspace", "skills", "linked"), { recursive: true });
  symlinkSync(join(outside, "stolen", "SKILL.md"), join(claw, "workspace", "skills", "linked", "SKILL.md"));
  put(join(claw, "workspace-research-desk", "SOUL.md"), "# Research\n");

  const hermes = join(home, ".hermes");
  put(join(hermes, "SOUL.md"), "# Hermes\n\nA helpful agent.\n");
  put(join(hermes, "config.yaml"), `model: x\napi_key: sk-${"test".repeat(5)}4\n`);
  put(join(hermes, "memories", "MEMORY.md"), `Deploys go through the build host\n§\nUse pnpm, not npm\n§\ntoken = ghp_${"test".repeat(5)}5\n`);
  put(join(hermes, "skills", ".bundled_manifest"), "bundled-skill:abc123\n");
  put(join(hermes, "skills", "bundled-skill", "SKILL.md"), "---\nname: bundled-skill\ndescription: came with Hermes\n---\n");
  put(join(hermes, "skills", "devops", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: Deploy the app\n---\nSteps\n");
  put(join(hermes, "profiles", "coder", "SOUL.md"), "# Coder\n");
}

describe("other apps' Bots on this Mac", () => {
  it("finds OpenClaw's and Hermes' Bots by folder, naming each as its identity does", () => {
    const world = sharingWorld();
    otherApps(world.home, world.root);
    const sources = findBotImportSources({ home: world.home, env: {} }, []);
    expect(sources.map((source) => [source.app, source.home, source.bots.map((bot) => [bot.name, bot.path])])).toEqual([
      ["openclaw", "~/.openclaw", [["Molty", "~/.openclaw/workspace"], ["Research desk", "~/.openclaw/workspace-research-desk"]]],
      ["hermes", "~/.hermes", [["Hermes", "~/.hermes"], ["Coder", "~/.hermes/profiles/coder"]]],
    ]);
    expect(findBotImportSources({ home: join(world.root, "nobody"), env: {} }, [])).toEqual([]);
  });

  it("reads only the soul, memory and skills, leaving out secret lines, config, links and bundled skills", () => {
    const world = sharingWorld();
    otherApps(world.home, world.root);
    const molty = readOtherAppBot("openclaw", join(world.home, ".openclaw", "workspace"), "Main");
    expect(molty.name).toBe("Molty");
    expect(molty.soul?.text).toContain("I watch the team's releases.");
    expect(molty.soul?.text).not.toContain("sk-live");
    expect(molty.soul?.leftOut).toBe(1);
    expect(molty.memory).toEqual([
      { topic: "OpenClaw 记忆", lines: ["Releases ship on Thursdays", "Owner prefers short reports"] },
      { topic: "关于用户", lines: ["Lives in Shanghai"] },
    ]);
    expect(molty.skills.map((skill) => [skill.name, skill.refused ? "refused" : "ok"])).toEqual([
      ["weird-name", "ok"], ["linked", "refused"], ["no-description", "refused"], ["release-notes", "ok"],
    ]);
    expect(molty.skills.find((skill) => skill.name === "release-notes")!.text).toBe("---\nname: release-notes\ndescription: Draft release notes\n---\n\nRead the merged PRs.\n");
    expect(molty.notIncluded).toEqual(expect.arrayContaining(["AGENTS.md 留在原处"]));
    const everything = JSON.stringify(molty);
    for (const secret of [fakeSlackToken, fakeOpenAiKey, "hunter2", "private"]) expect(everything).not.toContain(secret);

    const hermes = readOtherAppBot("hermes", join(world.home, ".hermes"), "Hermes");
    expect(hermes.memory).toEqual([{ topic: "Hermes 记忆", lines: ["Deploys go through the build host", "Use pnpm, not npm"] }]);
    expect(hermes.skills.map((skill) => skill.name)).toEqual(["deploy"]);
    expect(JSON.stringify(hermes)).not.toContain(`sk-${"test".repeat(5)}4`);
  });

  it("leaves out a private key spread over several memory lines or entries whole", () => {
    const block = [`${"-----BEGIN"} RSA PRIVATE KEY-----`, "synthetic-key-body", `${"-----END"} RSA PRIVATE KEY-----`];
    expect(memoryEntries(["- keep this", ...block.map((line) => `- ${line}`), "- and this"].join("\n"))).toEqual({ lines: ["keep this", "and this"], leftOut: 3 });
    // Hermes entries, the key split across three of them.
    expect(memoryEntries(["keep", "§", block[0], "§", block[1], "§", block[2], "§", "also keep"].join("\n"))).toEqual({ lines: ["keep", "also keep"], leftOut: 3 });
  });

  it("splits memory files into entries and names skills the way Moshi accepts them", () => {
    expect(memoryEntries("# Notes\n\n1. first\n* second\n\n---\nthird line").lines).toEqual(["first", "second", "third line"]);
    expect(memoryEntries("a\n§\nb").lines).toEqual(["a", "b"]);
    expect(importedSkillName("Release Notes")).toBe("release-notes");
    expect(importedSkillName("..")).toBeUndefined();
    expect(importedSkillName("中文")).toBeUndefined();
  });

  it("imports a found Bot only when a fresh find lists it, after a preview", async () => {
    const world = sharingWorld();
    otherApps(world.home, world.root);
    const sources = await world.call<BotImportSource[]>(botShareChannels.importSources);
    const molty = sources[0]!.bots[0]!;
    await expect(world.call(botShareChannels.importSourcePreview, { app: "openclaw", path: join(world.home, ".hermes") })).rejects.toThrow("找不到这个 Bot");
    await expect(world.call(botShareChannels.importSourcePreview, { app: "openclaw", path: "/etc" })).rejects.toThrow("找不到这个 Bot");
    const preview = await world.call<BotImportPreview>(botShareChannels.importSourcePreview, { app: "openclaw", path: molty.absolutePath });
    expect(preview.origin).toEqual({ kind: "openclaw", path: "~/.openclaw/workspace", agent: "main" });
    expect(preview.skills.find((skill) => skill.name === "linked")?.refused).toMatch(/链接/u);
    const created = await world.call<NewBotResult>(botShareChannels.importApply, { previewId: preview.previewId, name: "Molty" });
    expect(world.botCore.skills.list(created.bot.id).map((skill) => skill.name)).toEqual(["release-notes", "weird-name"]);
    expect(world.botCore.skills.folder(created.bot.id).startsWith(join(world.root, "bot-skills"))).toBe(true);
    // A later find says which Moshi Bot came from it.
    const again = await world.call<BotImportSource[]>(botShareChannels.importSources);
    expect(again[0]!.bots[0]!.importedAs).toEqual({ botId: created.bot.id, name: "Molty" });
  });

  it("reads an export folder the user picks the same way", async () => {
    const world = sharingWorld();
    const folder = join(world.home, "Downloads", "sage-export");
    put(join(folder, "SOUL.md"), "# Sage\n\nI answer questions.\n");
    put(join(folder, "MEMORY.md"), "- likes tea\n");
    world.dialogs.openFolder.mockResolvedValueOnce(folder);
    const preview = (await world.call<BotImportPreview>(botShareChannels.importFolderPick))!;
    expect(preview).toMatchObject({ name: "Sage", origin: { kind: "folder", path: "~/Downloads/sage-export" }, memory: [{ topic: "导出 记忆", lines: ["likes tea"] }] });
  });
});
