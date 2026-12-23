// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// After src/renderer/src/components/bots/ImportBotDialog.tsx, ImportBotSourceList.tsx,
// ImportBotExportFields.tsx and sharing/BotShareReceiveFlow.tsx: bring a Bot in from a package file,
// from a Bot OpenClaw or Hermes keeps on this Mac, or from a folder an old Bot exported to. Nothing is
// saved until the preview, every word of which came from elsewhere, has been looked at: its name (a free
// one when it is taken), its picture (a free animal when its own is worn), soul, skills, memory,
// schedules (paused), settings and hosts, each kept or left out.
import { useEffect, useRef, useState } from "react";
import { botAnimals } from "../../../../shared/bot-animals";
import type { BotRecord } from "../../../../shared/bot-contracts";
import type { NewBotResult } from "../../../../shared/bot-core-contracts";
import { BOT_IMPORT_APP_LABELS, botShareChannels, type BotImportPreview, type BotImportSource } from "../../../../shared/bot-package";
import { botTextFlagLabels, type BotTextFlagKind } from "../../../../shared/bot-text-scan";
import type { Language } from "../../../../shared/contracts";
import { activeLanguage, localeTag } from "../../locale";
import { animalLabel, animalPicture } from "../animal-avatars";
import type { BotClient } from "../bot-client";
import { errorMessage } from "../use-bot-core";
import "./bot-sharing.css";

const topicName = (topic: string, en: boolean): string => topic || (en ? "Notebook" : "记事本");
const flagLabelsEn: Record<BotTextFlagKind, string> = {
  secret: "Looks like a secret key",
  "pipe-to-shell": "Pipes downloaded content directly to a shell",
  sudo: "Runs a command with sudo",
  "sends-file": "Uploads a local file with curl",
  "hidden-unicode": "Contains invisible characters",
};

function originLine(preview: BotImportPreview, language?: Language): string {
  const lang = activeLanguage(language);
  const en = lang === "en";
  const origin = preview.origin;
  if (origin.kind === "package") {
    const date = origin.exportedAt && !Number.isNaN(Date.parse(origin.exportedAt)) ? new Date(origin.exportedAt).toLocaleDateString(localeTag(lang), { month: "long", day: "numeric" }) : undefined;
    return en
      ? [`From file ${origin.fileName}`, origin.sharedBy ? `By ${origin.sharedBy}` : undefined, date ? `Exported ${date}` : undefined].filter(Boolean).join(" · ")
      : [`来自文件 ${origin.fileName}`, origin.sharedBy ? `署名：${origin.sharedBy}` : undefined, date ? `${date}导出` : undefined].filter(Boolean).join(" · ");
  }
  return en
    ? `From ${BOT_IMPORT_APP_LABELS[origin.kind]} (${origin.path})`
    : `来自 ${BOT_IMPORT_APP_LABELS[origin.kind]}（${origin.path}）`;
}

export function ImportBotDialog({ client, bots, language, onBack, onClose, onCreated }: {
  client: Pick<BotClient, "invoke">;
  /** The Bots there are now: the animals they wear can't be picked. */
  bots: readonly Pick<BotRecord, "avatar" | "avatarKind">[];
  language?: Language;
  /** Back to the new-Bot dialog; absent when opened on its own. */
  onBack?(): void;
  onClose(): void;
  onCreated(result: NewBotResult): void;
}): React.JSX.Element {
  const lang = activeLanguage(language);
  const en = lang === "en";
  const flagLabels = en ? flagLabelsEn : botTextFlagLabels;
  const [sources, setSources] = useState<BotImportSource[]>();
  const [preview, setPreview] = useState<BotImportPreview>();
  const [name, setName] = useState("");
  const [animal, setAnimal] = useState("");
  const [ownLook, setOwnLook] = useState(true);
  const [soul, setSoul] = useState(true);
  const [skills, setSkills] = useState<ReadonlySet<string>>(new Set());
  const [memory, setMemory] = useState<ReadonlySet<string>>(new Set());
  const [schedules, setSchedules] = useState<ReadonlySet<string>>(new Set());
  const [settings, setSettings] = useState(true);
  const [hosts, setHosts] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const previewId = useRef<string | undefined>(undefined);

  useEffect(() => {
    let live = true;
    void client.invoke<BotImportSource[]>(botShareChannels.importSources).then(
      (value) => { if (live) setSources(Array.isArray(value) ? value : []); },
      () => { if (live) setSources([]); },
    );
    return () => { live = false; };
  }, [client]);

  const release = (): void => {
    if (previewId.current) void client.invoke(botShareChannels.importRelease, { previewId: previewId.current }).catch(() => undefined);
    previewId.current = undefined;
  };

  const show = (value: BotImportPreview | null): void => {
    if (!value) return;
    release();
    previewId.current = value.previewId;
    setPreview(value);
    setName(value.suggestedName);
    const own = value.avatar?.kind === "animal" && !value.avatar.taken ? value.avatar.animal : value.freeAnimal;
    setAnimal(own);
    setOwnLook(value.avatar !== undefined && value.avatar.kind !== "animal");
    setSoul(value.soul !== null);
    setSkills(new Set(value.skills.filter((skill) => !skill.refused).map((skill) => skill.name)));
    setMemory(new Set(value.memory.map((note) => note.topic)));
    setSchedules(new Set(value.schedules.map((schedule) => schedule.id)));
    setSettings(true);
    setHosts(value.hosts.some((host) => host.matchedHostId));
  };

  const open = (channel: string, payload?: unknown): void => {
    setBusy(true);
    setError("");
    void client.invoke<BotImportPreview | null>(channel, payload).then(show, (reason: unknown) => setError(errorMessage(reason))).finally(() => setBusy(false));
  };

  const back = (): void => {
    if (busy) return;
    if (preview) {
      release();
      setPreview(undefined);
      setError("");
      return;
    }
    onBack?.();
  };
  const close = (): void => {
    if (busy) return;
    release();
    onClose();
  };

  const create = (): void => {
    if (!preview || !name.trim()) return;
    setBusy(true);
    setError("");
    const keepLook = ownLook && preview.avatar !== undefined && preview.avatar.kind !== "animal";
    void client.invoke<NewBotResult>(botShareChannels.importApply, {
      previewId: preview.previewId, name: name.trim(),
      ...(keepLook ? {} : { animal }),
      soul, avatar: keepLook || preview.avatar?.kind === "animal", settings, hosts,
      skills: [...skills], memory: [...memory], schedules: [...schedules],
    }).then((result) => { previewId.current = undefined; onCreated(result); }, (reason: unknown) => setError(errorMessage(reason))).finally(() => setBusy(false));
  };

  const toggle = (set: ReadonlySet<string>, key: string, apply: (next: ReadonlySet<string>) => void): void => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key); else next.add(key);
    apply(next);
  };
  const worn = new Set(bots.filter((bot) => bot.avatarKind === "animal").map((bot) => bot.avatar));
  const found = sources?.flatMap((source) => source.bots.map((bot) => ({ source, bot }))) ?? [];
  const takenAnimalEntry = preview?.avatar?.kind === "animal" && preview.avatar.taken ? botAnimals.find((entry) => entry.id === (preview.avatar as { animal: string }).animal) : undefined;
  const takenAnimal = takenAnimalEntry ? animalLabel(takenAnimalEntry, lang) : undefined;

  return (
    <div className="bot-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <section className="bot-editor bot-share bot-import" role="dialog" aria-modal="true" aria-label={en ? "Import Bot" : "导入 Bot"}
        onKeyDown={(event) => { if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.stopPropagation(); close(); } }}>
        <header>
          <div>
            <small>{en ? "New Bot" : "新建 Bot"}</small>
            <h2>{preview ? (en ? "Review before importing" : "看一遍要导入的内容") : (en ? "Import Bot" : "导入 Bot")}</h2>
          </div>
          <button type="button" className="bot-close-button" aria-label={en ? "Close" : "关闭"} disabled={busy} onClick={close}>×</button>
        </header>

        {!preview ? (
          <div className="bot-editor__body bot-share__body">
            <p className="bot-share__lead">{en ? "Open an exported ELO Bot file, or bring over a Bot from OpenClaw or Hermes. You can review every part before saving." : "打开别人导出的 ELO Bot 文件，或者把 OpenClaw、Hermes 里的 Bot 带过来。保存前会把要导入的每一部分给你看。"}</p>
            <div className="bot-import__actions">
              <button type="button" className="bot-import__source" disabled={busy} onClick={() => open(botShareChannels.importPick)}>
                <strong>{en ? "Open ELO Bot file…" : "打开 ELO Bot 文件…"}</strong><small>.moshibot</small>
              </button>
              <button type="button" className="bot-import__source" disabled={busy} onClick={() => open(botShareChannels.importFolderPick)}>
                <strong>{en ? "Open exported Bot folder…" : "打开旧 Bot 导出的文件夹…"}</strong><small>{en ? "SOUL.md, MEMORY.md, and skills/ inside" : "里面的 SOUL.md、MEMORY.md 和 skills/"}</small>
              </button>
            </div>
            <div className="bot-import__found" aria-busy={sources === undefined}>
              <strong>{en ? "Bots from other apps on this Mac" : "这台 Mac 上其他应用的 Bot"}</strong>
              {sources === undefined ? <small className="bot-core__hint">{en ? "Searching…" : "正在查找…"}</small>
                : found.length === 0 ? <small className="bot-core__hint">{en ? "No Bots found in OpenClaw (~/.openclaw) or Hermes (~/.hermes)." : "在 OpenClaw（~/.openclaw）和 Hermes（~/.hermes）里没有找到 Bot。"}</small>
                  : (
                    <ul aria-label={en ? "Found Bots" : "找到的 Bot"}>
                      {found.map(({ source, bot }) => (
                        <li key={`${source.app}:${bot.absolutePath}`}>
                          <button type="button" className="bot-import__source" disabled={busy} onClick={() => open(botShareChannels.importSourcePreview, { app: source.app, path: bot.absolutePath })}>
                            <strong>{bot.name}</strong>
                            <small>{BOT_IMPORT_APP_LABELS[source.app]} · {bot.path}{bot.importedAs ? (en ? ` · Previously imported as ${bot.importedAs.name}` : ` · 之前导入成了 ${bot.importedAs.name}`) : ""}</small>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
            </div>
            <small className="bot-core__hint">{en ? "Reads only soul, memory, and skill documents; keys, tokens, credentials, configs, and databases are never opened or copied." : "只读灵魂、记忆和技能这几种文档；密钥、令牌、登录信息、配置和数据库从不打开，也不会复制。"}</small>
          </div>
        ) : (
          <div className="bot-editor__body bot-share__body">
            <p className="bot-share__lead">{originLine(preview, lang)}</p>
            <p className="bot-share__untrusted">{en ? "The text below comes from outside and will become this Bot's soul, skills, and memory. Review it before importing." : "下面的文字都来自别处，导入后它们会成为这个 Bot 的灵魂、技能和记忆。请看一遍再导入。"}</p>
            <label className="bot-share__field">
              <span>{en ? "Name" : "名字"}</span>
              <input aria-label={en ? "Imported name" : "导入后的名字"} value={name} maxLength={80} onChange={(event) => setName(event.target.value)} />
              {preview.nameTaken ? <small className="bot-core__hint">{en ? `A Bot named “${preview.name}” already exists. Suggested name: “${preview.suggestedName}”.` : `已经有叫“${preview.name}”的 Bot 了，建议叫“${preview.suggestedName}”。`}</small> : null}
            </label>
            {preview.avatar && preview.avatar.kind !== "animal" ? (
              <label className="bot-share__check">
                <input type="checkbox" checked={ownLook} onChange={() => setOwnLook(!ownLook)} />
                <span><strong>{en ? "Keep its original avatar" : "用它原来的形象"}</strong>{preview.avatar.kind === "image" ? <img className="bot-share__avatar bot-share__avatar--small" src={preview.avatar.dataUrl} alt={en ? "Original image" : "它原来的图片"} /> : <small>{preview.avatar.value || (en ? "Initials" : "名字首字")}</small>}</span>
              </label>
            ) : null}
            {!ownLook || !preview.avatar || preview.avatar.kind === "animal" ? (
              <fieldset className="bot-share__group">
                <legend>{en ? "Animal" : "动物"}</legend>
                {takenAnimal ? <small className="bot-core__hint">{en ? `Another Bot is already using ${takenAnimal}. Pick an unused one.` : `它原来的${takenAnimal}已经有别的 Bot 戴着了，换一个没人戴的。`}</small> : null}
                <div className="bot-new-bot__animals" role="group" aria-label={en ? "Animal" : "动物"}>
                  {botAnimals.map((entry) => {
                    const picture = animalPicture(entry.id);
                    const label = animalLabel(entry, lang);
                    return (
                      <button key={entry.id} type="button" aria-label={en ? `Choose animal ${label}` : `选择动物 ${label}`} aria-pressed={animal === entry.id} disabled={worn.has(entry.id)}
                        title={worn.has(entry.id) ? (en ? `${label} (already in use)` : `${label}（已有 Bot 戴着）`) : label} onClick={() => setAnimal(entry.id)}>
                        {picture ? <img src={picture} alt="" draggable={false} /> : entry.emoji}
                      </button>
                    );
                  })}
                </div>
              </fieldset>
            ) : null}
            {preview.purpose ? <p className="bot-core__hint">{en ? `Purpose: ${preview.purpose}` : `职责：${preview.purpose}`}</p> : null}
            {preview.soul ? (
              <fieldset className="bot-share__group">
                <legend>{en ? "Soul" : "灵魂"}</legend>
                <label className="bot-share__check"><input type="checkbox" checked={soul} onChange={() => setSoul(!soul)} /><span><strong>{en ? "Use its soul" : "用它的灵魂"}</strong>{preview.soul.leftOut ? <small>{en ? `${preview.soul.leftOut} lines looked like secrets and were omitted` : `${preview.soul.leftOut} 行看起来含有密钥，没有带过来`}</small> : null}</span></label>
                <pre className="bot-share__text" aria-label={en ? "Soul content" : "灵魂内容"}>{preview.soul.text}</pre>
              </fieldset>
            ) : null}
            {preview.skills.length ? (
              <fieldset className="bot-share__group">
                <legend>{en ? "Skills" : "技能"}</legend>
                <small className="bot-core__hint">{en ? "Saved only to this Bot's own skills folder; frontmatter keeps only name and description." : "只写进这个 Bot 自己的技能文件夹；开头只保留名字和说明。"}</small>
                {preview.skills.map((skill) => (
                  <div key={skill.name} className="bot-share__skill">
                    <label className="bot-share__check">
                      <input type="checkbox" aria-label={en ? `Skill ${skill.name}` : `技能 ${skill.name}`} checked={!skill.refused && skills.has(skill.name)} disabled={Boolean(skill.refused)} onChange={() => toggle(skills, skill.name, setSkills)} />
                      <span><code>{skill.name}</code><small>{skill.refused ? (en ? `Cannot import: ${skill.refused}` : `不能导入：${skill.refused}`) : skill.description}</small></span>
                    </label>
                    {skill.text ? <details><summary>{en ? "View full text" : "看全文"}</summary><pre className="bot-share__text">{skill.text}</pre></details> : null}
                  </div>
                ))}
              </fieldset>
            ) : null}
            {preview.memory.length ? (
              <fieldset className="bot-share__group">
                <legend>{en ? "Memory" : "记忆"}</legend>
                {preview.memory.map((note) => (
                  <div key={note.topic} className="bot-share__skill">
                    <label className="bot-share__check"><input type="checkbox" aria-label={en ? `Memory ${topicName(note.topic, en)}` : `记忆 ${topicName(note.topic, en)}`} checked={memory.has(note.topic)} onChange={() => toggle(memory, note.topic, setMemory)} /><span><strong>{topicName(note.topic, en)}</strong><small>{en ? `${note.lines.length} ${note.lines.length === 1 ? "entry" : "entries"}` : `${note.lines.length} 条`}</small></span></label>
                    <ul className="bot-share__lines">{note.lines.map((line, index) => <li key={`${index}:${line}`}>{line}</li>)}</ul>
                  </div>
                ))}
              </fieldset>
            ) : null}
            {preview.schedules.length ? (
              <fieldset className="bot-share__group">
                <legend>{en ? "Schedules" : "自动推进计划"}</legend>
                <small className="bot-core__hint">{en ? "Imported paused: enable only after confirming the original is no longer running." : "导入后都是暂停的：确认原来的不再运行后再打开。"}</small>
                {preview.schedules.map((schedule) => (
                  <label key={schedule.id} className="bot-share__check"><input type="checkbox" checked={schedules.has(schedule.id)} onChange={() => toggle(schedules, schedule.id, setSchedules)} /><span><strong>{schedule.name}</strong><small>{schedule.kind === "daily" ? (en ? `Daily ${schedule.localTime ?? ""}` : `每天 ${schedule.localTime ?? ""}`) : (en ? `Every ${schedule.intervalMinutes ?? "?"} min` : `每 ${schedule.intervalMinutes ?? "?"} 分钟`)} · {schedule.prompt.slice(0, 120)}</small></span></label>
                ))}
              </fieldset>
            ) : null}
            {preview.settings.agentLabel || preview.settings.model || preview.settings.reasoningEffort || preview.settings.templateName ? (
              <label className="bot-share__check"><input type="checkbox" checked={settings} onChange={() => setSettings(!settings)} /><span><strong>{en ? "Use its settings" : "用它的设置"}</strong><small>{[preview.settings.agentLabel, preview.settings.model, preview.settings.reasoningEffort, preview.settings.templateName ? (en ? `Template: ${preview.settings.templateName}` : `模板：${preview.settings.templateName}`) : undefined].filter(Boolean).join(" · ")}</small></span></label>
            ) : null}
            {preview.hosts.length ? (
              <label className="bot-share__check">
                <input type="checkbox" checked={hosts} disabled={!preview.hosts.some((host) => host.matchedHostId)} onChange={() => setHosts(!hosts)} />
                <span><strong>{en ? "Use these hosts" : "用这些主机"}</strong><small>{preview.hosts.map((host) => host.matchedName ? (en ? `${host.name} → ${host.matchedName} here` : `${host.name} → 这里的 ${host.matchedName}`) : (en ? `${host.name} (${host.username}@${host.address}, not on this Mac)` : `${host.name}（${host.username}@${host.address}，这台 Mac 上没有）`)).join(en ? "; " : "；")}</small></span>
              </label>
            ) : null}
            {preview.setupNote ? (
              <div className="bot-share__note"><strong>{en ? "Note from exporter (external text)" : "导出的人留的话（来自别处的文字）"}</strong><pre className="bot-share__text">{preview.setupNote}</pre></div>
            ) : null}
            {preview.flags.length ? (
              <ul className="bot-share__flags" aria-label={en ? "Needs attention" : "需要留意"}>
                {preview.flags.map((flag, index) => <li key={`${flag.where}:${flag.line}:${flag.kind}:${index}`} data-kind={flag.kind}>{flag.where}{flag.line ? (en ? ` line ${flag.line}` : ` 第 ${flag.line} 行`) : ""}{en ? ": " : "："}{flagLabels[flag.kind]}</li>)}
              </ul>
            ) : null}
            {preview.notIncluded.length ? (
              <div className="bot-share__left-out"><strong>{en ? "Not imported" : "不会导入"}</strong><ul>{preview.notIncluded.map((line) => <li key={line}>{line}</li>)}</ul></div>
            ) : null}
          </div>
        )}

        <footer>
          {preview || onBack ? <button type="button" disabled={busy} onClick={back}>{en ? "Back" : "返回"}</button> : <span />}
          <div>
            {error ? <span className="bot-core__error" role="alert">{error}</span> : null}
            {preview ? <button type="button" className="primary" disabled={busy || !name.trim()} onClick={create}>{busy ? (en ? "Importing…" : "正在导入…") : (en ? `Import as “${name.trim() || "…"}”` : `导入为“${name.trim() || "…"}”`)}</button> : null}
          </div>
        </footer>
      </section>
    </div>
  );
}
