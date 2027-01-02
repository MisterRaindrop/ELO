// The real Claude Code and Codex CLIs, answered by a scripted model on this machine. Tools, permission
// requests and files are the real thing; only what the model says is decided by the test. No account, no cost.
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

/** What Codex sends, in the format of OpenAI's Responses API. */
interface CodexRequest {
  input: { type: string; role?: string; content?: Block[] }[];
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
        if (request.url === "/v1/responses") void model.answerCodex(JSON.parse(body) as CodexRequest, response);
        else if (!request.url?.startsWith("/v1/messages") || request.url.includes("count_tokens")) {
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
    const home = await this.link(root, "claude", process.env.ELO_TEST_CLAUDE);
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(
      join(home, ".bash_profile"),
      'export PATH="$HOME/.local/bin:$PATH" BASH_SILENCE_DEPRECATION_WARNING=1 PS1="$ "\n',
    );
    await writeFile(
      join(home, ".claude", "settings.json"),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: this.url,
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

  /** The same for Codex, next to Claude Code. */
  async installCodex(root: string, projects: string[]): Promise<void> {
    const home = await this.link(root, "codex", process.env.ELO_TEST_CODEX);
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(
      join(home, ".codex", "config.toml"),
      [
        'model = "stand-in"',
        'model_provider = "stand-in"',
        "check_for_update_on_startup = false",
        "[model_providers.stand-in]",
        'name = "Stand-in"',
        `base_url = "${this.url}/v1"`,
        'wire_api = "responses"',
        ...projects.flatMap((path) => [`[projects.${JSON.stringify(path)}]`, 'trust_level = "trusted"']),
        "",
      ].join("\n"),
    );
  }

  private get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  private async link(root: string, name: string, found?: string): Promise<string> {
    const path = found ?? (await promisify(execFile)("/usr/bin/which", [name])).stdout.trim();
    const home = join(root, "home");
    await mkdir(join(home, ".local", "bin"), { recursive: true });
    await symlink(await realpath(path), join(home, ".local", "bin", name));
    return home;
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
    const { text, tools = [], until } = this.next(request.messages, request.tools, words, () => rounds);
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

  /** The answer that is due, `rounds` rounds of tools after the question. */
  private next(
    messages: unknown,
    tools: unknown[] | undefined,
    question: string,
    rounds: (answers: Answer[]) => number,
  ): Answer {
    // Titles and summaries are asked without tools.
    const script = tools?.length ? this.scripts.find(({ when }) => question.includes(when)) : undefined;
    if (!script) return { text: "No script" };
    const round = rounds(script.answers);
    if (!round) this.asked.push(script.when);
    this.latest = JSON.stringify(messages);
    return script.answers[round] ?? { text: "Done." };
  }

  private async answerCodex({ input, tools: offered }: CodexRequest, response: ServerResponse): Promise<void> {
    const question = input.map(({ role }) => role === "user").lastIndexOf(true);
    const words = (input[question]?.content ?? []).map(({ text = "" }) => text).join("\n");
    let results = input.slice(question + 1).filter(({ type }) => type.endsWith("_output")).length;
    const {
      text,
      tools = [],
      until,
    } = this.next(input, offered, words, (answers) => {
      const round = answers.findIndex(({ tools = [] }) => !tools.length || (results -= tools.length) < 0);
      return round < 0 ? answers.length : round;
    });
    const send = (type: string, data: object): void =>
      void response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    const id = `resp_${++this.answered}`;
    response.writeHead(200, { "content-type": "text/event-stream" });
    send("response.created", { response: { id } });
    if (text !== undefined) {
      const item = { type: "message", role: "assistant", id: `msg_${++this.answered}` };
      send("response.output_item.added", { output_index: 0, item: { ...item, content: [] } });
      send("response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: text });
      await until;
      send("response.output_item.done", {
        output_index: 0,
        item: { ...item, content: [{ type: "output_text", text }] },
      });
    }
    for (const { name, input } of tools) {
      const call = {
        type: "function_call",
        name,
        arguments: JSON.stringify(input),
        call_id: `call_${++this.answered}`,
      };
      send("response.output_item.done", { output_index: 0, item: call });
    }
    const usage = { input_tokens: 10, output_tokens: 10, total_tokens: 20 };
    send("response.completed", { response: { id, usage } });
    response.end();
  }
}
