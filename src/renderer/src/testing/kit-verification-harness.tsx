// Local-only fixture. Start with npx vite src/renderer --host 127.0.0.1 --port 5187 --strictPort
// Run the checks in another shell with the four kits installed together.
// kits="$HOME/.gemini/config/skills"
// url=http://127.0.0.1:5187/kit-preview.html
// node "$kits/chat-kit/scripts/probe.mjs" "$url"
// node "$kits/menu-kit/scripts/probe.mjs" "$url" --open "click:[data-probe='more-trigger']"
// node "$kits/menu-kit/scripts/probe.mjs" "$url" --open "right:[data-chat='session']"
// node "$kits/ui-kit/scripts/shot.mjs" --out "${TMPDIR:-/tmp}/elo-3b-shots" --theme light,dark "$url"
// for cpu in 1 4; do
//   node "$kits/feel-kit/scripts/measure.mjs" "$url" --cpu "$cpu" \
//     --do "click:[data-probe='more-trigger']" --budget menu --do key:Escape --budget close \
//     --do "click:[data-chat='session']:not([aria-current])" --budget switch \
//     --do "click:[data-probe='dialog-trigger']" --budget dialog --do key:Escape --budget close
// done
import * as React from "react";
import { createRoot } from "react-dom/client";
import Markdown from "react-markdown";
import "../ui-kit/tokens.css";
import "../styles.css";
import "../chat/chat-view.css";
import "../forms/dialogs.css";
import { useChatScrollController } from "../chat/chat-scroll-controller";
import { type ChatStep, type ChatViewInput, groups, lines, turnLabel, view } from "../chat/chat-state-view";
import { createEnterSubmitHandler, isImeComposing, usePointerPauseSort } from "../feel/feel-primitives";
import { useFocusScope } from "../focus-scope";
import {
  type CommandId,
  type MenuPoint,
  resolveMenu,
  sectionsFromResolved,
  UkMenu,
  type UkMenuOpenMethod,
  useUkMenuTrigger,
} from "../menu";

const titles = ["梳理终端恢复流程", "工作区快捷键", "整理项目笔记"];
const paragraphs = [
  "先保存会话的阅读位置。切换到其他任务时，当前窗口可以继续接收输出，返回时仍能从原来的那一行开始阅读。",
  "恢复历史时，先按原有的列数排版，再切换到当前窗口的宽度。这样中文和英文混排时也能保持正确的换行位置。",
  "只有窗口尺寸稳定后，才需要通知终端更新行列数。拖动分隔线经过的中间尺寸不会触发多次重绘。",
  "新消息到来时，已经向上滚动的读者可以继续查看上下文。需要回到最新输出时，点击输入框上方的箭头即可。",
  "如果任务需要确认，请核对发出请求的会话和本次运行。切换会话后，原来的请求会失效。",
];
const answer = Array.from({ length: 50 }, (_, i) => `**${i + 1}.** ${paragraphs[i % paragraphs.length]}`);
const TICK_MS = 40;
const END = 63;
const storageKey = "elo.kit-preview.v1";

interface Turn {
  mine: string;
  reply: string;
  stopped?: boolean;
  steps?: ChatStep[];
}
interface Session {
  id: string;
  title: string;
  turns: Turn[];
  draft: string;
  queue: string[];
  tick?: number;
  pinned?: boolean;
  ended?: ChatViewInput["ended"];
}
function initial(): Session[] {
  let saved: Record<string, Pick<Session, "draft" | "queue">> = {};
  try {
    saved = JSON.parse(localStorage.getItem(storageKey) ?? "{}") ?? {};
  } catch {
    /* Private browsing can disable storage. */
  }
  return titles.map((title, i) => {
    const id = String(i);
    return {
      id,
      title,
      draft: saved[id]?.draft ?? "",
      queue: saved[id]?.queue ?? [],
      turns: Array.from({ length: 6 - i }, (_, j) => ({
        mine: j === 0 ? title : `帮我再解释一下第 ${j + 1} 点`,
        reply: paragraphs[(i + j) % paragraphs.length] + "\n\n" + paragraphs[(i + j + 1) % paragraphs.length],
      })),
    };
  });
}

function project(s: Session): ChatViewInput {
  const running = s.tick != null;
  return {
    running,
    justSent: running && s.tick! < 4,
    step: running && s.tick! >= 4 && s.tick! < 12,
    streaming: running && s.tick! >= 12,
    draft: !!s.draft.trim(),
    queue: s.queue.length,
    ended: s.ended,
    can: { voice: false, mention: false },
  };
}
function start(s: Session, text: string): Session {
  return { ...s, tick: 0, ended: undefined, turns: [...s.turns, { mine: text, reply: "" }] };
}
function finish(s: Session, stopped: boolean): Session {
  const last = s.turns.at(-1)!;
  const steps = last.steps?.map((step) => (step.state === "running" ? { ...step, state: "stopped" as const } : step));
  const settled: Session = {
    ...s,
    tick: undefined,
    ended: stopped ? "stopped" : "done",
    turns: [...s.turns.slice(0, -1), { ...last, steps, stopped }],
  };
  return view(project(settled)).flush ? start({ ...settled, queue: s.queue.slice(1) }, s.queue[0]) : settled;
}
function advance(s: Session): Session {
  if (s.tick == null) return s;
  const tick = s.tick + 1;
  if (tick === END) return finish(s, false);
  const turn = { ...s.turns.at(-1)! };
  if (tick >= 4) turn.steps = [{ kind: "read", target: "TerminalView.tsx", state: tick < 8 ? "running" : "done" }];
  if (tick >= 8) turn.steps?.push({ kind: "run", target: "npm test", state: tick < 12 ? "running" : "done" });
  if (tick >= 12) turn.reply = answer.slice(0, tick - 11).join("\n\n");
  return { ...s, tick, turns: [...s.turns.slice(0, -1), turn] };
}

// Each simulated chunk is a complete paragraph. Keep prior Markdown nodes intact
// as output arrives, including while a menu is open or the composer is edited.
const MarkdownParagraph = React.memo(function MarkdownParagraph({ text }: { text: string }) {
  return text.startsWith("**") ? <Markdown>{text}</Markdown> : <p>{text}</p>;
});

const TranscriptTurn = React.memo(function TranscriptTurn({ turn, input }: { turn: Turn; input?: ChatViewInput }) {
  const state = view(input);
  const steps = turn.steps ?? [];
  return (
    <article data-chat="turn">
      <div className="chat-row chat-row--user">
        <div data-chat="mine">{turn.mine}</div>
      </div>
      {state.steps === "live"
        ? lines(steps).map((line) => (
            <div key={String(line.live)} data-chat="step" data-live={line.live}>
              {line.text}
            </div>
          ))
        : steps.length > 0 && (
            <div className="fold">{turnLabel({ ms: END * TICK_MS, steps, stopped: turn.stopped })}</div>
          )}
      {turn.reply && (
        <div className="chat-row chat-row--assistant bot-markdown">
          {turn.reply.split("\n\n").map((text, index) => (
            <MarkdownParagraph key={index} text={text} />
          ))}
        </div>
      )}
      {state.tail && (
        <div data-chat="tail" data-live={state.tail.live}>
          {state.tail.text}
        </div>
      )}
      {state.actions && turn.reply && (
        <div data-chat="actions">
          <button type="button" onClick={() => void navigator.clipboard?.writeText(turn.reply)}>
            复制
          </button>
        </div>
      )}
    </article>
  );
});

interface Popup {
  id: string;
  opener: React.RefObject<HTMLElement | null>;
  point?: MenuPoint;
  method: UkMenuOpenMethod;
}

function SessionRow({
  session,
  selected,
  open,
  editing,
  select,
  showMenu,
  cancelEdit,
  rename,
}: {
  session: Session;
  selected: boolean;
  open: boolean;
  editing: boolean;
  select(): void;
  showMenu(popup?: Popup): void;
  cancelEdit(): void;
  rename(title: string): void;
}) {
  const row = React.useRef<HTMLDivElement>(null);
  const more = React.useRef<HTMLButtonElement>(null);
  const id = session.id;
  const trigger = useUkMenuTrigger({
    open,
    onOpen: (method) => showMenu({ id, method, opener: more }),
    onClose: () => showMenu(),
  });
  return (
    <div
      ref={row}
      role="button"
      tabIndex={0}
      data-chat="session"
      data-probe={id === "1" ? "switch-target" : undefined}
      aria-current={selected ? "page" : undefined}
      onClick={select}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || isImeComposing(event)) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          select();
        }
        if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
          event.preventDefault();
          showMenu({ id, method: "keyboard", opener: row });
        }
      }}
      onContextMenu={(event) => {
        if (editing) return;
        event.preventDefault();
        showMenu({ id, method: "pointer", point: { x: event.clientX, y: event.clientY }, opener: row });
      }}
    >
      {editing ? (
        <input
          aria-label="对话名称"
          autoFocus
          defaultValue={session.title}
          onFocus={(event) => event.currentTarget.select()}
          onClick={(event) => event.stopPropagation()}
          onBlur={(event) => rename(event.currentTarget.value.trim())}
          onKeyDown={createEnterSubmitHandler({
            onSubmit: () => row.current?.focus(),
            onCancel: cancelEdit,
          })}
        />
      ) : (
        <span>{session.title}</span>
      )}
      <button
        type="button"
        ref={more}
        aria-label="更多"
        data-probe={id === "0" ? "more-trigger" : undefined}
        aria-controls={open ? "preview-menu" : undefined}
        {...trigger}
      >
        ⋯
      </button>
    </div>
  );
}

function ForkDialog({
  open,
  opener,
  title,
  cancel,
  confirm,
}: {
  open: boolean;
  opener: React.RefObject<HTMLButtonElement | null>;
  title: string;
  cancel(): void;
  confirm(): void;
}) {
  const dialog = React.useRef<HTMLDivElement>(null);
  useFocusScope(dialog, { enabled: open, kind: "modal", initialFocus: "first", returnFocus: opener, onEscape: cancel });
  if (!open) return null;
  return (
    <div
      className="dialog-uk-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) cancel();
      }}
    >
      <div
        ref={dialog}
        className="uk-dialog uk-dialog--confirm dialog-card dialog-card--confirm"
        role="dialog"
        aria-modal="true"
        aria-labelledby="fork-title"
        aria-describedby="fork-body"
        tabIndex={-1}
      >
        <header className="uk-dialog__head">
          <h2 id="fork-title">分叉对话</h2>
        </header>
        <p className="uk-dialog__body" id="fork-body">
          在新对话中继续「{title}」，保留原对话和草稿。
        </p>
        <footer className="uk-dialog__foot">
          <button type="button" className="button-secondary" onClick={cancel}>
            取消
          </button>
          <button type="button" className="button-primary" onClick={confirm}>
            确认
          </button>
        </footer>
      </div>
    </div>
  );
}

function groupSessions(sessions: Session[]) {
  return groups(sessions.map((s) => ({ id: s.id, pinned: s.pinned, ...project(s) })));
}

function Harness() {
  const [sessions, setSessions] = React.useState(initial);
  const [selected, select] = React.useState("0");
  const [sidebar, setSidebar] = React.useState(true);
  const [popup, setPopup] = React.useState<Popup>();
  const [editing, setEditing] = React.useState<string>();
  const [dialog, setDialog] = React.useState(false);
  const dialogButton = React.useRef<HTMLButtonElement>(null);
  const sort = usePointerPauseSort(!!popup || !!editing);
  const [rows, setRows] = React.useState(() => groupSessions(sessions));
  // Freeze only automatic ordering. Content, badges and the active row stay live.
  const order = sessions.map((s) => [s.id, s.pinned, view(project(s)).status].join("/")).join(",");
  React.useLayoutEffect(() => {
    sort.requestSort(() => setRows(groupSessions(sessions)));
  }, [order, sort]);
  const composer = React.useRef<HTMLTextAreaElement>(null);
  const scroller = React.useRef<HTMLDivElement>(null);
  const content = React.useRef<HTMLDivElement>(null);
  const latest = React.useRef<HTMLButtonElement>(null);
  const controller = useChatScrollController(selected, scroller, content, latest);
  const session = sessions.find((s) => s.id === selected)!;
  const input = React.useMemo(() => project(session), [session]);
  const state = view(input);
  const previous = React.useRef({ selected, count: session.turns.length });

  React.useLayoutEffect(() => {
    if (previous.current.selected === selected && session.turns.length > previous.current.count) {
      controller.current?.send(content.current!.lastElementChild as HTMLElement);
    }
    previous.current = { selected, count: session.turns.length };
  }, [selected, session.turns.length, controller]);

  const saved = JSON.stringify(Object.fromEntries(sessions.map(({ id, draft, queue }) => [id, { draft, queue }])));
  React.useLayoutEffect(() => {
    try {
      localStorage.setItem(storageKey, saved);
    } catch {
      /* Storage is optional in the standalone preview. */
    }
  }, [saved]);
  const running = sessions.some((s) => s.tick != null);
  React.useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setSessions((current) => current.map(advance)), TICK_MS);
    return () => window.clearInterval(timer);
  }, [running]);

  function update(change: (s: Session) => Session, id = selected) {
    setSessions((current) => current.map((s) => (s.id === id ? change(s) : s)));
  }
  function submit() {
    update((s) => {
      const draft = s.draft.trim(),
        action = view(project(s)).enter;
      if (action === "queue") return { ...s, draft: "", queue: [...s.queue, draft] };
      if (action === "send") return start({ ...s, draft: "" }, draft);
      return s;
    });
    composer.current?.focus();
  }
  function stop() {
    update((s) => (s.tick != null ? finish(s, true) : s));
  }
  React.useEffect(() => {
    if (dialog || popup || editing || !input.running) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isImeComposing(event) && !event.defaultPrevented) stop();
    };
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [dialog, popup, editing, input.running, selected]);

  function fork(source: Session) {
    setDialog(false);
    const id = String(sessions.length);
    const copy = source.tick == null ? source : finish(source, true);
    setSessions([...sessions, { ...copy, id, title: source.title + " · 分叉", pinned: false, queue: [], draft: "" }]);
    select(id);
  }

  const target = popup && sessions.find((s) => s.id === popup.id);
  function run(id: CommandId) {
    if (!target) return;
    if (id === "chat.pin") update((s) => ({ ...s, pinned: !s.pinned }), target.id);
    if (id === "chat.rename") setEditing(target.id);
    if (id === "chat.stop") update((s) => finish(s, true), target.id);
    if (id === "chat.fork") fork(target);
  }
  const sections = target
    ? sectionsFromResolved(
        resolveMenu("conversation", {
          flags: { pinned: !!target.pinned, canFork: true, running: target.tick != null },
          disabled: ["chat.delete"],
        }),
        { onSelect: (command) => run(command.id) },
      )
    : [];

  return (
    <>
      <div className="preview" inert={dialog}>
        <aside
          aria-label="对话列表"
          hidden={!sidebar}
          onPointerEnter={sort.onPointerEnter}
          onPointerLeave={sort.onPointerLeave}
        >
          <header>ELO</header>
          {rows.map((group) => (
            <React.Fragment key={group.id}>
              <small>{group.label}</small>
              {group.items.map(({ id }) => (
                <SessionRow
                  key={id}
                  session={sessions.find((s) => s.id === id)!}
                  selected={id === selected}
                  open={id === popup?.id}
                  editing={id === editing}
                  select={() => select(id)}
                  showMenu={setPopup}
                  cancelEdit={() => setEditing(undefined)}
                  rename={(title) => {
                    if (title) update((s) => ({ ...s, title }), id);
                    setEditing(undefined);
                  }}
                />
              ))}
            </React.Fragment>
          ))}
        </aside>
        <main>
          <header>
            <button
              type="button"
              aria-label={sidebar ? "收起侧边栏" : "展开侧边栏"}
              onClick={() => setSidebar(!sidebar)}
            >
              ☰
            </button>
            <strong>{session.title}</strong>
            <small>本地预览</small>
            <button
              ref={dialogButton}
              type="button"
              data-probe="dialog-trigger"
              aria-haspopup="dialog"
              onClick={() => setDialog(true)}
            >
              分叉对话
            </button>
          </header>
          <div className="chat-view">
            <div ref={scroller} className="chat-view__scroll" data-chat="scroller">
              <div ref={content} className="chat-view__column">
                {session.turns.map((turn, i) => (
                  <TranscriptTurn
                    key={`${selected}-${i}`}
                    turn={turn}
                    input={i === session.turns.length - 1 ? input : undefined}
                  />
                ))}
              </div>
            </div>
            <div className="chat-view__dock">
              <button ref={latest} type="button" className="chat-view__latest" data-chat="latest" aria-label="回到底部">
                ↓
              </button>
              {state.queue && (
                <div className="chat-view__status">
                  排队 {session.queue.length} · {state.queue}
                </div>
              )}
              {session.queue.map((message, i) => (
                <div
                  data-chat="queue"
                  key={i}
                  draggable={session.queue.length > 1}
                  onDragStart={(event) => event.dataTransfer.setData("application/x-elo-queue", String(i))}
                  onDragOver={(event) => event.preventDefault()}
                  onDrop={(event) => {
                    event.preventDefault();
                    const from = Number.parseInt(event.dataTransfer.getData("application/x-elo-queue"), 10);
                    if (!Number.isInteger(from) || from < 0 || from >= session.queue.length || from === i) return;
                    update((s) => {
                      const queue = [...s.queue];
                      queue.splice(i, 0, ...queue.splice(from, 1));
                      return { ...s, queue };
                    });
                  }}
                >
                  <span>{message}</span>
                  <button
                    type="button"
                    onClick={() =>
                      update((s) => {
                        const idle = s.tick == null ? s : finish(s, true);
                        return start({ ...idle, queue: idle.queue.filter((_, n) => n !== i) }, message);
                      })
                    }
                  >
                    立即发送
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      update((s) => {
                        const queue = [...s.queue];
                        queue.splice(i, 1, ...(s.draft.trim() ? [s.draft] : []));
                        return { ...s, queue, draft: message };
                      });
                      composer.current?.focus();
                    }}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    onClick={() => update((s) => ({ ...s, queue: s.queue.filter((_, n) => n !== i) }))}
                  >
                    删除
                  </button>
                </div>
              ))}
              <div className="input-box">
                <textarea
                  ref={composer}
                  rows={2}
                  aria-label="消息"
                  data-chat="composer"
                  placeholder={state.placeholder}
                  value={session.draft}
                  onChange={(event) => {
                    const draft = event.currentTarget.value;
                    update((s) => ({ ...s, draft }));
                  }}
                  onKeyDown={createEnterSubmitHandler({ multiline: true, onSubmit: submit, onCancel: stop })}
                />
                <div className="controls">
                  {state.slots.map((slot) =>
                    slot === "stop" ? (
                      <button type="button" key={slot} data-chat="stop" aria-label="停止" onClick={stop}>
                        ■
                      </button>
                    ) : (
                      <button
                        type="button"
                        key={slot}
                        data-chat="send"
                        aria-label="发送"
                        disabled={slot === "send-off"}
                        onClick={submit}
                      >
                        ↑
                      </button>
                    ),
                  )}
                </div>
              </div>
            </div>
          </div>
        </main>
      </div>
      <UkMenu
        open={!!popup}
        id="preview-menu"
        label="对话"
        anchor={popup?.point ? undefined : popup?.opener}
        point={popup?.point}
        openedBy={popup?.method}
        returnFocus={popup?.opener}
        sections={sections}
        onClose={() => setPopup(undefined)}
      />
      <ForkDialog
        open={dialog}
        opener={dialogButton}
        title={session.title}
        cancel={() => setDialog(false)}
        confirm={() => fork(session)}
      />
    </>
  );
}

const requestedTheme = new URLSearchParams(location.search).get("theme");
const scheme = window.matchMedia("(prefers-color-scheme: dark)");
function setTheme() {
  const theme =
    requestedTheme === "light" || requestedTheme === "dark" ? requestedTheme : scheme.matches ? "dark" : "light";
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}
setTheme();
scheme.addEventListener("change", setTheme);
createRoot(document.getElementById("root")!).render(<Harness />);
