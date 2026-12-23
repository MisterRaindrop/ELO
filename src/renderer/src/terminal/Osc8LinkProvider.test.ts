import { describe, expect, it, vi } from "vitest";
import headless from "@xterm/headless";
import type { ILink, ILinkProvider, Terminal } from "@xterm/xterm";
import { Osc8LinkProvider, registerOsc8LinkProvider } from "./Osc8LinkProvider";

function write(terminal: InstanceType<typeof headless.Terminal>, data: string): Promise<void> {
  return new Promise((resolve) => terminal.write(data, () => resolve()));
}

function provide(provider: Osc8LinkProvider, lineNumber: number): Promise<ILink[] | undefined> {
  return new Promise((resolve) => provider.provideLinks(lineNumber, resolve));
}

describe("Osc8LinkProvider", () => {
  it("detects a 1-cell trailing wrapped OSC 8 line and merges both rows into one range", async () => {
    const terminal = new headless.Terminal({ cols: 6, rows: 4, allowProposedApi: true });
    await write(terminal, "xx\x1b]8;;https://example.test/wrap\x1b\\12345\x1b]8;;\x1b\\");

    const activate = vi.fn();
    const provider = new Osc8LinkProvider(terminal as unknown as Terminal, { activate });

    const row1Links = await provide(provider, 1);
    const row2Links = await provide(provider, 2);

    const expectedRange = { start: { x: 3, y: 1 }, end: { x: 1, y: 2 } };
    expect(row1Links).toHaveLength(1);
    expect(row1Links![0].text).toBe("https://example.test/wrap");
    expect(row1Links![0].range).toEqual(expectedRange);

    expect(row2Links).toHaveLength(1);
    expect(row2Links![0].text).toBe("https://example.test/wrap");
    expect(row2Links![0].range).toEqual(expectedRange);

    const event = { button: 0, preventDefault: vi.fn() } as unknown as MouseEvent;
    row2Links![0].activate(event, row2Links![0].text);
    expect(activate).toHaveBeenCalledWith(event, "https://example.test/wrap", expectedRange);
    terminal.dispose();
  });

  it("detects a 1-cell OSC 8 link at the end of a line and adjacent distinct link IDs", async () => {
    const terminal = new headless.Terminal({ cols: 10, rows: 4, allowProposedApi: true });
    await write(
      terminal,
      "\x1b]8;;https://a.test\x1b\\a\x1b]8;;https://b.test\x1b\\b\x1b]8;;\x1b\\\r\n" +
      "abc\x1b]8;;https://end.test\x1b\\x\x1b]8;;\x1b\\",
    );

    const provider = new Osc8LinkProvider(terminal as unknown as Terminal, { activate: vi.fn() });

    const row1 = await provide(provider, 1);
    expect(row1?.map((link) => ({ text: link.text, range: link.range }))).toEqual([
      { text: "https://a.test", range: { start: { x: 1, y: 1 }, end: { x: 1, y: 1 } } },
      { text: "https://b.test", range: { start: { x: 2, y: 1 }, end: { x: 2, y: 1 } } },
    ]);

    const row2 = await provide(provider, 2);
    expect(row2?.map((link) => ({ text: link.text, range: link.range }))).toEqual([
      { text: "https://end.test", range: { start: { x: 4, y: 2 }, end: { x: 4, y: 2 } } },
    ]);
    terminal.dispose();
  });

  it("handles CJK double-width characters and soft-wrapped CJK OSC 8 links", async () => {
    const terminal = new headless.Terminal({ cols: 5, rows: 4, allowProposedApi: true });
    await write(terminal, "xxx\x1b]8;;https://example.test/cjk\x1b\\a中\x1b]8;;\x1b\\");

    const provider = new Osc8LinkProvider(terminal as unknown as Terminal, { activate: vi.fn() });

    const row1 = await provide(provider, 1);
    const row2 = await provide(provider, 2);
    expect(row1?.[0].range).toEqual({ start: { x: 4, y: 1 }, end: { x: 2, y: 2 } });
    expect(row2?.[0].range).toEqual({ start: { x: 4, y: 1 }, end: { x: 2, y: 2 } });
    terminal.dispose();
  });

  it("keeps indented hard-wrapped OSC 8 segments separate so indentation stays non-clickable", async () => {
    const terminal = new headless.Terminal({ cols: 6, rows: 4, allowProposedApi: true });
    await write(
      terminal,
      "xx\x1b]8;id=hard;file:///repo/a.ts\x1b\\1234\x1b]8;;\x1b\\\r\n" +
      "  \x1b]8;id=hard;file:///repo/a.ts\x1b\\56\x1b]8;;\x1b\\",
    );

    const provider = new Osc8LinkProvider(terminal as unknown as Terminal, { activate: vi.fn() });

    const row1 = await provide(provider, 1);
    const row2 = await provide(provider, 2);
    expect(row1?.[0].range).toEqual({ start: { x: 3, y: 1 }, end: { x: 6, y: 1 } });
    expect(row2?.[0].range).toEqual({ start: { x: 3, y: 2 }, end: { x: 4, y: 2 } });
    terminal.dispose();
  });

  it("filters out rejected/unsafe OSC 8 URIs via acceptUri and handles mocked Terminals safely", async () => {
    const terminal = new headless.Terminal({ cols: 40, rows: 2, allowProposedApi: true });
    await write(
      terminal,
      "\x1b]8;;javascript:alert(1)\x1b\\bad\x1b]8;;\x1b\\ \x1b]8;;file:///tmp/ok.ts:12:4\x1b\\good\x1b]8;;\x1b\\",
    );

    const provider = new Osc8LinkProvider(terminal as unknown as Terminal, {
      activate: vi.fn(),
      acceptUri: (uri) => uri.startsWith("file://") || uri.startsWith("https://"),
    });

    const links = await provide(provider, 1);
    expect(links?.map((link) => link.text)).toEqual(["file:///tmp/ok.ts:12:4"]);
    terminal.dispose();

    const mockedTerminal = {
      cols: 80,
      buffer: { active: { length: 0, getLine: () => undefined } },
      registerLinkProvider: vi.fn(() => ({ dispose: vi.fn() })),
    } as unknown as Terminal;
    const mockedProvider = new Osc8LinkProvider(mockedTerminal, { activate: vi.fn() });
    expect(await provide(mockedProvider, 1)).toBeUndefined();
    const disposable = registerOsc8LinkProvider(mockedTerminal, mockedProvider);
    expect(mockedTerminal.registerLinkProvider).toHaveBeenCalledWith(mockedProvider);
    disposable.dispose();
  });

  it("supersedes xterm's built-in OscLinkProvider at index 0 and restores it on dispose", () => {
    const builtin: ILinkProvider = { provideLinks: vi.fn() };
    const web: ILinkProvider = { provideLinks: vi.fn() };
    const linkProviders: ILinkProvider[] = [builtin, web];
    const fakeTerminal = {
      cols: 80,
      buffer: { active: { length: 0, getLine: () => undefined } },
      registerLinkProvider: (provider: ILinkProvider) => {
        linkProviders.push(provider);
        return {
          dispose: () => {
            const idx = linkProviders.indexOf(provider);
            if (idx !== -1) linkProviders.splice(idx, 1);
          },
        };
      },
      _core: {
        _oscLinkService: { getLinkData: () => undefined },
        _linkProviderService: { linkProviders },
      },
    } as unknown as Terminal;

    const provider = new Osc8LinkProvider(fakeTerminal, { activate: vi.fn() });
    const disposable = registerOsc8LinkProvider(fakeTerminal, provider, builtin);
    expect(linkProviders).toEqual([provider, web]);
    disposable.dispose();
    expect(linkProviders).toEqual([builtin, web]);
  });
});
