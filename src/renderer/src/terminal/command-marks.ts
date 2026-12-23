import type { IDisposable, IMarker, Terminal } from "@xterm/xterm";

interface MarkedCommand {
  prompt: IMarker;
  output?: IMarker;
  end?: IMarker;
}

/** Commands kept per terminal; older ones fall off with the scrollback anyway. */
const maxCommands = 2_000;

/**
 * Where each prompt, command output and command end sits in the terminal, from the OSC 133 marks
 * a shell started by Moshi prints. Lets ⌘↑/⌘↓ step between prompts and ⌘⇧C copy one command's
 * output. Markers move with the scrollback and go when their line falls off it.
 */
export class CommandMarks implements IDisposable {
  private commands: MarkedCommand[] = [];
  private readonly handler: IDisposable;
  /** The prompt the last step landed on, until the view goes back to the newest output. */
  private stepped?: MarkedCommand;

  constructor(private readonly terminal: Terminal) {
    this.handler = terminal.parser.registerOscHandler(133, (data) => {
      const mark = data.split(";")[0];
      if (mark === "A") this.add({ prompt: terminal.registerMarker(0) });
      else if (mark === "C") {
        const last = this.commands.at(-1);
        if (last && !last.output) last.output = terminal.registerMarker(0);
      } else if (mark === "D") {
        const last = this.commands.at(-1);
        if (last?.output && !last.end) last.end = terminal.registerMarker(0);
      }
      return false;
    });
  }

  private add(command: MarkedCommand): void {
    this.commands = this.commands.filter((candidate) => !candidate.prompt.isDisposed);
    this.commands.push(command);
    if (this.commands.length > maxCommands) {
      for (const old of this.commands.splice(0, this.commands.length - maxCommands)) {
        old.prompt.dispose(); old.output?.dispose(); old.end?.dispose();
      }
    }
  }

  private live(): MarkedCommand[] {
    return this.commands.filter((command) => !command.prompt.isDisposed && command.prompt.line >= 0);
  }

  get count(): number {
    return this.live().length;
  }

  /** Scrolls the prompt before (or after) the top of the view to the top. False when there is none. */
  step(direction: "previous" | "next"): boolean {
    const buffer = this.terminal.buffer.active;
    if (buffer.type === "alternate") return false;
    const top = buffer.viewportY;
    const commands = this.live();
    const target = direction === "previous"
      ? commands.filter((command) => command.prompt.line < top).at(-1)
      : commands.find((command) => command.prompt.line > top);
    if (!target) {
      if (direction === "next") {
        this.terminal.scrollToBottom();
        this.stepped = undefined;
      }
      return false;
    }
    this.terminal.scrollToLine(target.prompt.line);
    this.stepped = target;
    return true;
  }

  /**
   * The output of the command the last step landed on, or else of the newest finished command;
   * undefined when there is none.
   */
  outputText(): string | undefined {
    const commands = this.live().filter((command) => command.output && !command.output.isDisposed);
    const atBottom = this.terminal.buffer.active.viewportY >= this.terminal.buffer.active.baseY;
    const chosen = (!atBottom && this.stepped && commands.includes(this.stepped))
      ? this.stepped
      : commands.filter((command) => command.end && !command.end.isDisposed).at(-1);
    if (!chosen?.output) return undefined;
    const buffer = this.terminal.buffer.active;
    const index = this.commands.indexOf(chosen);
    const next = this.commands.slice(index + 1).find((command) => !command.prompt.isDisposed);
    // The start mark comes after Enter, so it sits on the first row of output.
    const first = chosen.output.line;
    const last = (chosen.end && !chosen.end.isDisposed ? chosen.end.line : next ? next.prompt.line : buffer.baseY + buffer.cursorY) - 1;
    const lines: string[] = [];
    for (let row = first; row <= last; row += 1) {
      const line = buffer.getLine(row);
      if (!line) continue;
      const text = line.translateToString(true);
      if (line.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
      else lines.push(text);
    }
    while (lines.length > 0 && lines.at(-1) === "") lines.pop();
    return lines.join("\n");
  }

  dispose(): void {
    this.handler.dispose();
    for (const command of this.commands) {
      command.prompt.dispose(); command.output?.dispose(); command.end?.dispose();
    }
    this.commands = [];
  }
}
