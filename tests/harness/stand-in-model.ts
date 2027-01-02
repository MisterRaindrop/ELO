// The real Claude Code CLI, answered by a scripted model on this machine. Tools, permission requests
// and files are the real thing; only what the model says is decided by the test. No account, no cost.
import { execFile } from "node:child_process";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";

/** One answer of the model: words, tool calls, or both. */
export interface Answer {
  text?: string;
  tools?: { name: string; input: Record<string, unknown> }[];
  /** The words are sent, then the answer stays open until this settles. */
  until?: Promise<unknown>;
}

interface Block {
  type: string;
  text?: string;
}
interface Message {
  role: string;
  content: string | Block[];
}
interface Request {
  model: string;
  stream?: boolean;
  messages: Message[];
  tools?: unknown[];
}

const blocks = (message: Message): Block[] =>
  typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
const isToolResult = (message: Message): boolean => blocks(message).some((block) => block.type === "tool_result");

export class StandInModel {
  /** What people asked, in order, once per question. */
  readonly asked: string[] = [];
  /** Everything the CLI sent along with its latest question or tool result. */
  latest = "";
  private readonly scripts: { when: string; answers: Answer[] }[] = [];
  private answered = 0;

  private constructor(private readonly server: Server) {}

  static async open(): Promise<StandInModel> {
    const server = createServer();
    const model = new StandInModel(server);
    server.on("request", (request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        if (!request.url?.startsWith("/v1/messages") || request.url.includes("count_tokens")) {
          response.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":10}');
        } else void model.answer(JSON.parse(body) as Request, response);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return model;
  }

  /** Answers a message containing `when`: the first answer, then one more after each round of tools. */
  script(when: string, ...answers: Answer[]): void {
    this.scripts.unshift({ when, answers });
  }

  /** Puts the CLI in the profile's own home, signed in to this model and past its first-run questions. */
  async install(root: string, projects: string[]): Promise<void> {
    const found =
      process.env.ELO_TEST_CLAUDE ?? (await promisify(execFile)("/usr/bin/which", ["claude"])).stdout.trim();
    const home = join(root, "home");
    await mkdir(join(home, ".local", "bin"), { recursive: true });
    await mkdir(join(home, ".claude"), { recursive: true });
    await symlink(await realpath(found), join(home, ".local", "bin", "claude"));
    await writeFile(
      join(home, ".bash_profile"),
      'export PATH="$HOME/.local/bin:$PATH" BASH_SILENCE_DEPRECATION_WARNING=1 PS1="$ "\n',
    );
    await writeFile(
      join(home, ".claude", "settings.json"),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`,
          ANTHROPIC_AUTH_TOKEN: "stand-in",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1",
        },
      }),
    );
    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify({
        hasCompletedOnboarding: true,
        projects: Object.fromEntries(projects.map((path) => [path, { hasTrustDialogAccepted: true }])),
      }),
    );
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private async answer(request: Request, response: ServerResponse): Promise<void> {
    const question = request.messages
      .map((message) => message.role === "user" && !isToolResult(message))
      .lastIndexOf(true);
    const rounds = request.messages.slice(question + 1).filter(isToolResult).length;
    const words =
      question < 0
        ? ""
        : blocks(request.messages[question]!)
            .map((block) => block.text ?? "")
            .join("\n");
    // Titles and summaries are asked without tools.
    const script = request.tools?.length ? this.scripts.find(({ when }) => words.includes(when)) : undefined;
    if (script && !rounds) this.asked.push(script.when);
    if (script) this.latest = JSON.stringify(request.messages);
    const { text, tools = [], until } = script?.answers[rounds] ?? { text: script ? "Done." : "No script" };
    const content = [
      ...(text === undefined ? [] : [{ type: "text", text }]),
      ...tools.map((tool) => ({ type: "tool_use", id: `toolu_${++this.answered}`, ...tool })),
    ];
    const stop_reason = tools.length ? "tool_use" : "end_turn";
    const message = {
      id: `msg_${++this.answered}`,
      type: "message",
      role: "assistant",
      model: request.model,
      usage: { input_tokens: 10, output_tokens: 10 },
    };
    if (!request.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ...message, content, stop_reason, stop_sequence: null }));
      return;
    }
    const send = (type: string, data: object): void =>
      void response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    response.writeHead(200, { "content-type": "text/event-stream" });
    send("message_start", { message: { ...message, content: [], stop_reason: null, stop_sequence: null } });
    for (const [index, block] of content.entries()) {
      const words = "text" in block;
      send("content_block_start", {
        index,
        content_block: words ? { type: "text", text: "" } : { ...block, input: {} },
      });
      send("content_block_delta", {
        index,
        delta: words
          ? { type: "text_delta", text: block.text }
          : { type: "input_json_delta", partial_json: JSON.stringify((block as { input: unknown }).input) },
      });
      if (words) await until;
      send("content_block_stop", { index });
    }
    send("message_delta", { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 10 } });
    send("message_stop", {});
    response.end();
  }
}
