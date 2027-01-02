import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { settingsGroups } from "../forms/settings-catalog";
import {
  commandIds,
  commandLabels,
  ELO_COMMANDS,
  ELO_MENUS,
  SETTINGS_COMMANDS,
  toMenuKitAuditManifest,
} from "./command-registry";

const audit = process.env.MENU_KIT_AUDIT ?? join(homedir(), ".gemini/config/skills/menu-kit/scripts/audit.mjs");

describe("ELO command registry", () => {
  // The upstream checker is installed separately from the app's npm dependencies.
  it.skipIf(!existsSync(audit)).each(["zh-CN", "en"] as const)("passes every menu-kit audit rule in %s", (language) => {
    const dir = mkdtempSync(join(tmpdir(), "elo-menu-"));
    try {
      const manifest = join(dir, "commands.json");
      writeFileSync(manifest, JSON.stringify(toMenuKitAuditManifest(language)));
      const result = spawnSync(process.execPath, [audit, manifest], { encoding: "utf8" });
      expect(result.status, result.stderr + result.stdout).toBe(0);
      expect(result.stdout).toContain("没有问题");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exports plain localized fields and keeps every id and full name distinct", () => {
    expect(toMenuKitAuditManifest()).toEqual(toMenuKitAuditManifest("zh-CN"));
    for (const language of ["zh-CN", "en"] as const) {
      const { commands, menus } = toMenuKitAuditManifest(language);
      expect(Object.keys(menus)).toEqual(Object.keys(ELO_MENUS));
      expect(Object.keys(commands)).toEqual(commandIds);
      const full = new Set<string>();
      for (const [id, command] of Object.entries(commands)) {
        expect(command.label, id).toBeTruthy();
        expect(command.full, id).toBeTruthy();
        expect(command.find, id).toBeTruthy();
        expect(command).not.toHaveProperty("liveKey");
        expect(command).not.toHaveProperty("menuId");
        expect(full.has(command.full), id).toBe(false);
        full.add(command.full);
        if (command.danger) {
          expect(command.zone).toBe("end");
          expect(command.key).toBeUndefined();
        }
      }
      expect(menus.conversation.object).toBe(language === "en" ? "Conversation" : "对话");
      expect(commands["chat.pin"].on?.label).toBe(language === "en" ? "Unpin" : "取消固定");
    }
  });

  it("enforces the stricter per-bar caps, single entry points, one-level choices and zone order without exemptions", () => {
    const seen = new Set<string>();
    const caps = { sidebar: 4, topbarLeft: 4, topbarRight: 4, composer: 5, rowActions: 2, settings: 12 };
    for (const [name, menu] of Object.entries(ELO_MENUS)) {
      expect(menu).not.toHaveProperty("ignore");
      const ids = menu.groups.flat();
      if (Object.hasOwn(caps, name)) expect(ids.length).toBeLessThanOrEqual(caps[name as keyof typeof caps]);
      let previousZone = -1;
      for (const group of menu.groups) {
        expect(group.length).toBeGreaterThan(0);
        if (menu.kind === "object") {
          const zones = group.map((id) => ELO_COMMANDS[id].zone);
          expect(new Set(zones).size).toBe(1);
          const currentZone = ["edit", "open", "end"].indexOf(zones[0]!);
          expect(currentZone).toBeGreaterThan(previousZone);
          previousZone = currentZone;
        }
        for (const id of group) {
          const c = ELO_COMMANDS[id];
          if (menu.kind === "object" || menu.kind === "bar") expect(c.icon).toBeTruthy();
          if (menu.kind === "view") expect(c.icon).toBeUndefined();
          if (c.danger) expect(id).toBe(ids.at(-1));
          expect(seen.has(id), id).toBe(false);
          seen.add(id);
          if (!c.items) continue;
          expect(c.items.length).toBeGreaterThanOrEqual(3);
          for (const child of c.items) {
            expect(seen.has(child)).toBe(false);
            seen.add(child);
            expect(ELO_COMMANDS[child].items).toBeUndefined();
            expect(ELO_COMMANDS[child].danger).toBeUndefined();
          }
        }
      }
    }
    expect(ELO_MENUS.conversation.groups).toHaveLength(3);
    expect(ELO_COMMANDS["chat.more"].menuId).toBe("conversation");
    expect(ELO_MENUS.settings.groups.length).toBeLessThanOrEqual(4);
    expect(Object.keys(SETTINGS_COMMANDS).sort()).toEqual(
      settingsGroups.flatMap(({ pages }) => pages.map((id) => `set.${id}`)).sort(),
    );
  });

  it("records the kit bindings separately from ELO's existing keyboard handlers", () => {
    const { commands } = toMenuKitAuditManifest();
    expect(commands["app.palette"].key).toBe("⇧⌘P");
    expect(commands["view:search"].key).toBe("⌘K");
    expect(commands.sidebar.key).toBe("⌘B");
    expect(commandLabels("sidebar", "en").key).toBeUndefined();
    expect(commandLabels("app.palette", "en").key).toBe("⌘K");
    expect(commandLabels("view:search", "en").key).toBe("⇧⌘F");
    expect(commandLabels("settings", "en").key).toBe("⌘,");
  });
});
