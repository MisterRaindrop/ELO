import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { defaultDisplaySettings, fontPresets, loadDisplaySettings } from "./display-settings";

const styles = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
const tokens = readFileSync(new URL("./shell/redesign-tokens.css", import.meta.url), "utf8");
const shell = readFileSync(new URL("./shell/app-shell.css", import.meta.url), "utf8");
const chat = readFileSync(new URL("./chat/chat-view.css", import.meta.url), "utf8");
const turnRail = readFileSync(new URL("./chat/chat-turn-rail.css", import.meta.url), "utf8");
const processRow = readFileSync(new URL("./chat/chat-process-row.css", import.meta.url), "utf8");
const rich = readFileSync(new URL("./markdown/rich-text.css", import.meta.url), "utf8");
const terminal = readFileSync(new URL("./terminal/TerminalView.css", import.meta.url), "utf8");
const rail = readFileSync(new URL("./shell/activity-rail.css", import.meta.url), "utf8");
const panel = readFileSync(new URL("./session/session-hub.css", import.meta.url), "utf8");
const bot = readFileSync(new URL("./bot/bot-workspace.css", import.meta.url), "utf8");
const autopilot = readFileSync(new URL("./autopilot/autopilot.css", import.meta.url), "utf8");
const board = readFileSync(new URL("./workspace-board/WorkspaceBoard.css", import.meta.url), "utf8");
const settingsPage = readFileSync(new URL("./forms/settings-page.css", import.meta.url), "utf8");
const dialogs = readFileSync(new URL("./forms/dialogs.css", import.meta.url), "utf8");

function rule(selector: string, source = styles): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return source.match(new RegExp(`${escaped}\\s*\\{([^}]*)}`, "s"))?.[1] ?? "";
}

/** The declarations a rule should hold but does not. */
function missing(body: string, ...declarations: string[]): string[] {
  return declarations.filter((declaration) => !body.includes(declaration));
}

function fontFaces(family: string): string[] {
  return [...styles.matchAll(/@font-face\s*\{([^}]*)}/g)].map((face) => face[1]!).filter((face) => face.includes(`font-family: "${family}";`));
}

/** Whether a face's unicode-range covers a character. */
function claims(face: string, character: string): boolean {
  const point = character.codePointAt(0)!;
  return [...face.matchAll(/U\+([0-9A-F]+)(?:-([0-9A-F]+))?/g)]
    .some(([, from, to]) => parseInt(from!, 16) <= point && point <= parseInt(to ?? from!, 16));
}

describe("App workspace containment styles", () => {
  it("loads Markdown with RichText before any Bot workspace opens", () => {
    const views = readFileSync(new URL("./bot/ExecutionViews.tsx", import.meta.url), "utf8");
    expect(views).toContain('import "../markdown/rich-text.css";');
    expect(bot).not.toContain(".bot-markdown pre {");
    expect(rich).toMatch(/\.bot-markdown > :first-child,[^{]+\{ margin-top: 0; }/);
    expect(rich).toMatch(/\.bot-markdown > :last-child,[^{]+\{ margin-bottom: 0; }/);
    expect(rule(".bot-markdown :is(p, ul, ol, blockquote, pre)", rich)).toContain("margin: 0 0 0.6em;");
    expect(rule(".bot-markdown pre", rich)).toContain("background: var(--bot-fill");
  });

  it("bundles its type and keeps Chinese Regular or heavier beside light Latin", () => {
    // Inter stays available to people who pick it.
    expect(styles).toContain('@import "@fontsource-variable/inter";');
    const [sans, reading] = fontFaces("ELO Sans");
    const [code] = fontFaces("Google Sans Code");
    expect(missing(sans!, './fonts/GoogleSansFlex-latin.woff2"', "font-weight: 100 1000;")).toEqual([]);
    expect(missing(reading!, "font-weight: 400;", 'font-variation-settings: "wght" 350;')).toEqual([]);
    expect(missing(code!, './fonts/GoogleSansCode-latin.woff2"', "font-weight: 300 800;")).toEqual([]);
    const cjk = fontFaces("ELO CJK");
    expect(cjk.map((face) => [face.match(/local\("([^"]+)"\)/)?.[1], face.match(/font-weight: ([\d ]+);/)?.[1]])).toEqual([
      ["PingFangSC-Regular", "100 449"],
      ["PingFangSC-Medium", "450 549"],
      ["PingFangSC-Semibold", "550 1000"],
    ]);
    for (const face of cjk) {
      expect([..."中，。「！—…→✓Ωж"].filter((character) => claims(sans!, character) || !claims(face, character))).toEqual([]);
      expect([..."Agé09“”·"].filter((character) => !claims(sans!, character) || claims(face, character))).toEqual([]);
    }
    expect(missing(rule(":root"), `--mac-font: ${fontPresets["google-sans"]};`,
      '--mac-mono: "Google Sans Code", "SF Mono", ui-monospace, Menlo, monospace;', "-webkit-font-smoothing: auto;")).toEqual([]);
    // Every bundled file is credited, with the licence itself.
    const notice = readFileSync(new URL("./fonts/OFL-NOTICE.txt", import.meta.url), "utf8");
    const files = [...styles.matchAll(/url\("\.\/fonts\/([^"]+)"\)/g)].map((match) => match[1]!);
    expect(missing(notice, ...files, "Google Sans Flex", "Google Sans Code", "SIL OPEN FONT LICENSE Version 1.1")).toEqual([]);
  });

  it("sets the chat in Google Sans Flex with ui-kit weights and axes for headings, bold, italics and code", () => {
    const axes = 'font-variation-settings: "ROND" var(--gsf-rond), "wdth" var(--gsf-wdth) var(--gsf-wght,);';
    expect(missing(rule(".chat-view", chat), `--chat-font: var(--uk-font, ${fontPresets["google-sans"]});`, "--gsf-rond: 0;", "--gsf-wdth: 94;",
      "--gsf-wght: initial;", "font-weight: var(--uk-w-normal, 400);", axes, "font-variant-ligatures: no-contextual;", "-webkit-font-smoothing: auto;")).toEqual([]);
    expect(missing(rule(":is(h1, h2)"), "--gsf-rond: 20;", "--gsf-wdth: 100;", "letter-spacing: -0.015em;")).toEqual([]);
    expect(missing(rule(":is(h3, h4, h5, h6)"), "--gsf-rond: 20;", "--gsf-wdth: 96;", "letter-spacing: -0.008em;")).toEqual([]);
    // An axis changed through its variable does nothing until the settings are declared again.
    expect(rule(":is(h1, h2, h3, h4, h5, h6)")).toContain(axes);
    expect(rule(".chat-view :is(h1, h2, h3, h4, h5, h6, b, strong)", chat)).toContain(axes);
    expect(missing(rule(":where(.chat-view) :is(b, strong)", chat), "font-weight: 600;", '--gsf-wght: , "wght" 490;')).toEqual([]);
    expect(missing(rule(".chat-view .bot-markdown :is(i, em)", chat), "--gsf-slnt: -10;", '"slnt" var(--gsf-slnt)')).toEqual([]);
    expect(missing(rule(":is(code, pre, kbd, samp, .xterm)"), "font-variation-settings: normal;", "font-weight: 400;", "font-variant-ligatures: none;")).toEqual([]);
    expect(missing(rule(".chat-process__detail", processRow), "font-family: var(--mac-mono", "font-variant-ligatures: none;")).toEqual([]);
    // Inter, the system font and custom families read at 400, on their own axes.
    expect(missing(rule('.chat-view:is([data-chat-font="inter"], [data-chat-font="system"], [style*="--chat-font:"]:not([style*="ELO Sans"]))', chat),
      "font-weight: 400;", "font-variation-settings: normal;")).toEqual([]);
  });

  it("shares compact text metrics across the transcript and composer", () => {
    expect(rule(".chat-view", chat)).toContain("--chat-line-height: var(--uk-lh-body, 1.64);");
    expect(defaultDisplaySettings.messageLineHeight).toBe(1.58);
    const storage = { getItem: () => JSON.stringify(defaultDisplaySettings), setItem: () => {} };
    expect(loadDisplaySettings(storage).messageLineHeight).toBe(1.58);
    expect(missing(rule(".chat-composer > textarea", chat), "font-family: var(--chat-font);", "min-height: 30px;", "line-height: 22px;")).toEqual([]);
  });

  it("recesses the content as a rounded sheet in the shell, with no line under the title bar", () => {
    expect(styles).toContain('@import "./ui-kit/tokens.css";');
    expect(missing(rule(":root", tokens), "--elo-shell: var(--uk-shell);", "--elo-sidebar: var(--uk-shell);", "--elo-bg: var(--uk-bg);", "--elo-card-edge: var(--uk-line);")).toEqual([]);
    expect(missing(rule('[data-theme="light"]', tokens), "color-scheme: light;", "--elo-sidebar: #fafafa;", "--elo-muted: #71717a;")).toEqual([]);
    // The chat's canvas is the same well.
    expect(rule(":root")).toContain("--mac-window: var(--uk-bg);");
    expect(rule(".chat-view", chat)).toContain("--chat-source: var(--uk-fg);");
    const titlebar = rule(".workspace__titlebar", shell);
    expect(titlebar).toContain("background: var(--elo-shell");
    expect(titlebar).not.toContain("border");
    expect(missing(rule(".workspace__content"), "position: relative;", "margin: 0 8px 8px 0;", "border-radius: var(--uk-r-menu);", "overflow: hidden;", "background: var(--elo-bg")).toEqual([]);
    const edge = rule(".workspace__content::after");
    expect(missing(edge, "inset: 0;", "border-radius: inherit;", "box-shadow: inset 0 0 0 1px var(--elo-card-edge", "pointer-events: none;", "z-index: 45;")).toEqual([]);
    expect(rule(".hub-layout--sidebar-hidden .workspace__content")).toContain("margin: 0 8px 8px 8px;");
    // An open title bar menu hangs over the sheet's edge and over a chat pane.
    const level = (body: string) => Number(body.match(/z-index: (\d+);/)?.[1]);
    expect(level(rule(".workspace__titlebar:has(.workspace__titlebar-menu)", shell)))
      .toBeGreaterThan(Math.max(level(edge), level(rule(".structured-chat-pane", chat))));
  });

  it("draws the prompt bubble and the composer with ui-kit neutral rings, without hard borders", () => {
    expect(rule("\n.chat-row--user", chat)).toContain("max-width: 78%;");
    expect(missing(rule('.chat-row__bubble,\n[data-chat="mine"]', chat), "border: 0;", "border-radius: var(--uk-r-bubble, 20px);", "padding: 8px 14px;", "box-shadow: var(--chat-bubble-shadow);")).toEqual([]);
    expect(missing(rule(".chat-composer", chat), "border: 0;", "border-radius: var(--uk-r-bubble, 20px);", "box-shadow: var(--chat-composer-shadow);",
      "transition: box-shadow var(--uk-fast, 150ms) var(--uk-ease, ease);")).toEqual([]);
    expect(rule(".chat-composer:focus-within", chat)).toContain("box-shadow: var(--chat-composer-shadow-focus);");
    expect(missing(rule(".chat-view", chat), "--chat-bubble-fill: var(--uk-fill-1);", "--chat-bubble-shadow: var(--uk-ring), var(--uk-shadow-1);",
      "--chat-composer-fill: var(--uk-raised);", "--chat-composer-shadow: var(--uk-ring), var(--uk-highlight), var(--uk-shadow-1);",
      "--chat-composer-shadow-focus: var(--uk-focus-field), var(--uk-highlight), var(--uk-shadow-1);")).toEqual([]);
    // Light flips color-scheme for light-dark() --uk-* tokens; skins and 匹配终端外观 override surface tokens explicitly.
    const glass = ["--chat-bubble-fill:", "--chat-bubble-shadow:", "--chat-float-fill:", "--chat-composer-fill:", "--chat-composer-shadow:", "--chat-composer-shadow-focus:"];
    expect(rule('[data-theme="light"] .chat-view', chat)).toContain("color-scheme: light;");
    expect(missing(rule("way round. The glass, its shade, the links and the focus ring are mixed from that palette. */\n.hub-layout[data-skin] .chat-view,\n.chat-view[data-matching-terminal]", chat), ...glass)).toEqual([]);
    expect(rule('.chat-view__scroll,\n[data-chat="scroller"]', chat)).toContain("linear-gradient(to bottom, #000 calc(100% - 24px), transparent)");
  });

  it("sets turns apart and keeps a prompt's actions beside its bubble, out of the flow", () => {
    expect(missing(rule(".chat-view", chat), "--chat-row-gap: var(--uk-gap-3, 12px);", "--chat-column-top: var(--uk-gap-5, 24px);", "--chat-column-bottom: var(--uk-gap-6, 32px);", "--chat-dock-top: var(--uk-gap-2, 8px);", "--chat-dock-bottom: var(--uk-gap-4, 16px);")).toEqual([]);
    expect(missing(rule("\n.chat-row--user", chat), "flex-direction: column;", "align-items: flex-end;", "margin: var(--uk-gap-2, 8px) 0 var(--uk-gap-3, 12px);", "scroll-margin-top: var(--uk-gap-5, 24px);")).toEqual([]);
    expect(rule('.chat-row--user:not(:first-child),\n.chat-turn--latest:not(:first-child) > .chat-row--user:first-child,\n[data-chat="turn"] + [data-chat="turn"]', chat)).toContain("margin-top: var(--uk-gap-6, 32px);");
    const latest = rule('.chat-turn--latest,\n[data-chat="turn"][data-latest]', chat);
    expect(missing(latest, "gap: var(--chat-row-gap, var(--uk-gap-3, 12px));", "min-height: max(0px, calc(0.75 * var(--chat-viewport-h, 75cqh) - 50px));")).toEqual([]);
    // ChatView finds rows by offsetTop from the scroller, which a positioned turn would break.
    expect(latest).not.toContain("position");
    expect(missing(rule(".chat-row--user .chat-row-actions-wrap", chat), "position: absolute;", "inset-inline-end: 100%;", "padding-inline-end: 6px;", "top: 50%;", "translate: 0 -50%;", "margin: 0;")).toEqual([]);
    expect(missing(rule(".chat-row--user .chat-row-actions-wrap:has(.chat-rewind-panel, .chat-row-actions__error, .chat-row-actions__feedback)", chat),
      "position: static;", "translate: none;", "padding-inline-end: 0;", "margin-top: 4px;")).toEqual([]);
    // Only a finished turn, the pointer and the keyboard bring actions into view.
    const revealing = [...chat.replace(/\/\*.*?\*\//gs, "").matchAll(/([^{}]*)\{([^}]*)}/g)]
      .filter(([, selector, body]) => selector!.includes(".chat-row-actions") && body!.includes("opacity: 1;"))
      .flatMap(([, selector]) => selector!.split(",").map((part) => part.trim()));
    expect(revealing).toEqual([".chat-row--turn-end .chat-row-actions", ".chat-row:hover .chat-row-actions", ".chat-row:focus-within .chat-row-actions"]);
    expect(rule(".chat-row-actions__btn", chat)).toContain("height: var(--uk-h-sm, 24px);");
  });

  it("rests the turn rail behind the text and marks the current turn by brightness alone", () => {
    expect(missing(rule(".chat-turn-rail__track", turnRail), "opacity: 0.55;", "transition: opacity var(--uk-open, 200ms) var(--uk-ease, ease);")).toEqual([]);
    expect(rule(".chat-turn-rail:is(:hover, :focus-within) .chat-turn-rail__track", turnRail)).toContain("opacity: 1;");
    expect(rule(".chat-turn-rail__track button", turnRail)).toContain("height: 12px;");
    expect(missing(rule(".chat-turn-rail__track button::before", turnRail), "width: 4px;", "height: 4px;", "border-radius: var(--uk-r-full, 999px);", "var(--uk-open, 200ms) var(--uk-ease, cubic-bezier(0.16, 1, 0.3, 1))")).toEqual([]);
    expect(missing(rule(".chat-turn-rail__track button[aria-current]::before", turnRail), "width: 6px;", "height: 6px;", "background: var(--chat-text", "scale: 1;", "box-shadow: none;")).toEqual([]);
    expect(missing(rule(".chat-turn-rail__track button:is(:hover, :focus-visible)::before", turnRail), "width: 6px;", "height: 6px;")).toEqual([]);
    expect(missing(rule(".chat-turn-rail__preview", turnRail), "left: calc(100% + 10px);", "border-radius: var(--uk-r-card, 16px);", "border: 0;")).toEqual([]);
  });

  it("keeps focus rings, links and small chrome calm", () => {
    const light = rule('\n[data-theme="light"]');
    expect(missing(rule(":root"), "color-scheme: dark;", "--mac-focus-color: light-dark(rgb(10 10 12 / .42), rgb(255 255 255 / .45));", "--mac-link: var(--uk-link);")).toEqual([]);
    expect(missing(light, "color-scheme: light;")).toEqual([]);
    for (const sheet of [styles, shell, chat, turnRail, panel, board, settingsPage, dialogs]) {
      const green = [...sheet.matchAll(/([^{}]*:focus[^{}]*)\{([^}]*)}/g)].filter(([, , body]) => body!.includes("--mac-accent"));
      expect(green.map(([, selector]) => selector!.trim())).toEqual([]);
    }
    expect(rule(".bot-markdown a", rich)).toContain("color: var(--mac-link");
    expect(rule(".bot-markdown a:hover", rich)).toContain("text-decoration: underline;");
    expect(missing(rule(".workspace-breadcrumb__host", shell), "border: 0;", "border-radius: 999px;", "background: transparent;", "font-family: inherit;")).toEqual([]);
    expect(missing(rule(".chat-status__action", chat), "border: 0;", "border-radius: var(--uk-r-full, 999px);", "padding: 0 10px;")).toEqual([]);
    const ring = chat.slice(chat.indexOf(".chat-model-ring {"), chat.indexOf(".chat-model-popover {"));
    expect(rule(".chat-model-ring__track", chat)).toContain("stroke-width: 1.9");
    expect(rule(".chat-model-ring__arc", chat)).toContain("stroke-dashoffset var(--uk-open, 200ms) var(--ease)");
    expect(rule(".chat-model-ring[data-empty] .chat-model-ring__arc", chat)).toContain("opacity: 0");
    expect(ring).toContain("chat-context-breathe");
    expect(ring).toContain("chat-context-halo");
    expect(ring).not.toMatch(/spin|rotate/iu);
    expect(chat).not.toMatch(/\.chat-model-(?:badge|ring)\s*\{[^}]*display:\s*none/u);
  });

  it("centers the chat stream and dock with identical reading widths and gutters", () => {
    expect(rule(".chat-view", chat)).toContain("container: chat-view / inline-size;");
    const shared = rule(".chat-view__column,\n.chat-view__dock", chat);
    expect(shared).toContain("max-width: calc(var(--chat-width) + 2 * var(--chat-gutter));");
    expect(shared).toContain("margin-inline: auto;");
    expect(shared).toContain("padding-inline: var(--chat-gutter);");
    expect(rule(".chat-composer", chat)).toContain("container-type: inline-size;");
  });

  it("isolates xterm rows and measurement descendants from CJK contextual spacing", () => {
    // All hosts (including floating terminals and skin previews) use TerminalView.
    // Put these inherited properties on .xterm, above both .xterm-rows and helpers.
    const xterm = rule(".terminal-view .xterm", terminal);
    expect(xterm).toContain("text-spacing-trim: space-all;");
    expect(xterm).toContain("text-autospace: no-autospace;");
    // Retain ligature opt-in via the addon and xterm's per-glyph spacing compensation.
    expect(xterm).not.toContain("!important");
    expect(xterm).not.toMatch(/(?:letter-spacing|font-feature-settings)\s*:/);
    expect(terminal).not.toMatch(/\.xterm[^{}]*\*[^{}]*\{[^}]*letter-spacing\s*:/s);
  });

  it("keeps the workspace inside the window so the board owns vertical overflow", () => {
    expect(rule(".workspace")).toContain("height: 100%");
    expect(rule(".workspace")).toContain("min-height: 0");
    expect(rule(".workspace")).toContain("overflow: hidden");
    // The board is a sheet over the main area that respects the dynamic status bar height and clips its own content.
    expect(rule(".board-sheet", shell)).toContain("overflow: hidden");
    expect(rule(".board-sheet", shell)).toContain("bottom: var(--status-bar-height, 0px)");
  });

  it("hides the classic status bar row by default and restores 26px when opted in", () => {
    expect(rule(".hub-layout")).toContain("grid-template-rows: minmax(0, 1fr)");
    expect(rule(".hub-layout--classic-status-bar")).toContain("grid-template-rows: minmax(0, 1fr) 26px");
    expect(rule(".status-bar", shell)).toContain("grid-column: 1 / -1");
    expect(rule(".status-bar", shell)).toContain("height: 26px");
  });

  it("fits the spacious 284px sidebar next to a one-pixel divider without ActivityRail", () => {
    expect(rule(".hub-layout")).toContain("grid-template-columns: var(--sidebar-width, 284px) 1px minmax(0, 1fr)");
    expect(rule(".hub-sidebar-shell")).toContain("display: flex");
    expect(rule(".hub-sidebar-shell")).toContain("width: var(--sidebar-width, 284px)");
    expect(rule(".hub-sidebar-shell .session-hub")).toContain("flex: 1 1 var(--sidebar-panel-width, 284px)");
    expect(rule(".board-sheet", shell)).toContain("left: calc(var(--sidebar-width, 284px) + 1px)");
    expect(rule(".hub-layout--sidebar-hidden .board-sheet", shell)).toContain("left: 0");
  });

  it("clears the traffic lights in the sidebar titlebar and every main titlebar", () => {
    expect(rule(".hub-layout")).toContain("--traffic-light-inset: 84px");
    expect(rule(".session-hub__titlebar", panel)).toContain("padding-left: calc(var(--traffic-light-inset, 84px) - 12px)");
    expect(rule(".hub-layout--sidebar-hidden .workspace__titlebar", shell)).toContain("padding-left: var(--traffic-light-inset, 84px)");
    expect(rule(".hub-layout--sidebar-hidden .bot-chat__header:has(.bot-workspace__sidebar-toggle),\n.hub-layout--sidebar-hidden .bot-workspace__empty-header", bot)).toContain("padding-left: var(--traffic-light-inset, 84px)");
    expect(rule(".hub-layout--sidebar-hidden .ap-rail__header:has(.ap-rail__sidebar-toggle)", autopilot)).toContain("padding-left: var(--traffic-light-inset, 84px)");
    expect(rule(".hub-layout--sidebar-hidden .wb-header:has(.wb-header__sidebar-toggle)", board)).toContain("padding-left: var(--traffic-light-inset, 84px)");
  });

  it("never animates the column widths: dragging the divider follows the pointer, and the sidebar slides by transform", () => {
    expect(rule(".hub-layout")).not.toContain("transition");
    expect(styles).not.toMatch(/transition[^;]*grid-template-columns/);
    for (const sheet of [shell, bot, autopilot, board]) {
      expect(sheet).not.toMatch(/transition:[^;]*padding-left/);
    }
    expect(rule(".hub-layout--sidebar-hidden .hub-sidebar-shell")).toContain("transform: translateX(calc(-1 * var(--sidebar-width");
  });

  it("keeps non-scrolling sidebar header blocks transparent so native vibrancy shows uniformly", () => {
    const projectList = rule(".session-hub__list--projects", panel);
    expect(projectList).toContain("grid-template-rows: auto auto minmax(0, 1fr);");
    const fixedRows = rule(".session-hub__list--projects > :is(.sidebar-nav-list, .sidebar-workspaces-head)", panel);
    expect(fixedRows).toContain("background: transparent;");
    expect(fixedRows).not.toContain("--elo-sidebar");
    expect(panel).not.toContain(".sidebar-workspace-links");
  });

  it("sets a quiet root scrollbar baseline and macOS-scoped chrome cursor policy", () => {
    const root = rule(":root");
    expect(root).toContain("scrollbar-width: thin;");
    expect(root).toContain("scrollbar-color: color-mix(in srgb, var(--mac-text) 20%, transparent) transparent;");
    expect(styles).toContain(':root[data-platform="mac"] :is(');
    expect(styles).toContain('.session-hub button:not([draggable="true"])');
    expect(rule(':root[data-platform="mac"] a[href]')).toContain("cursor: pointer;");
  });
});
