// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// After src/renderer/src/components/bots/sharing/BotShareFlow.tsx, BotShareReviewDialog.tsx and
// BotShareLists.tsx: export a Bot in three steps. Pick what goes in; review exactly what the file will
// hold, file by file, with what never goes and any line that looks like a key; then save it with the
// system save dialog. Moshi has no cloud, so where Orca publishes a link Moshi writes a file.
import { useEffect, useRef, useState } from "react";
import { botShareChannels, type BotExportOptions, type BotExportReview, type BotExportSaved, type BotExportSelection } from "../../../../shared/bot-package";
import { botTextFlagLabels, type BotTextFlagKind } from "../../../../shared/bot-text-scan";
import type { Language } from "../../../../shared/contracts";
import { activeLanguage } from "../../locale";
import type { BotClient } from "../bot-client";
import { errorMessage } from "../use-bot-core";
import "./bot-sharing.css";

type Step = "pick" | "review" | "saved";

const kb = (bytes: number): string => bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(bytes < 10_240 ? 1 : 0)} KB`;
const topicName = (topic: string, en: boolean): string => topic || (en ? "Notebook" : "记事本");
const roleLabelsZh: Record<string, string> = { manifest: "Bot 的设置", soul: "灵魂", avatar: "形象", skill: "技能", memory: "记忆" };
const roleLabelsEn: Record<string, string> = { manifest: "Bot settings", soul: "Soul", avatar: "Avatar", skill: "Skill", memory: "Memory" };
const flagLabelsEn: Record<BotTextFlagKind, string> = {
  secret: "Looks like a secret key",
  "pipe-to-shell": "Pipes downloaded content directly to a shell",
  sudo: "Runs a command with sudo",
  "sends-file": "Uploads a local file with curl",
  "hidden-unicode": "Contains invisible characters",
};

export function ExportBotDialog({ client, botId, language, onClose }: { client: Pick<BotClient, "invoke">; botId: string; language?: Language; onClose(): void }): React.JSX.Element {
  const en = activeLanguage(language) === "en";
  const roleLabels = en ? roleLabelsEn : roleLabelsZh;
  const flagLabels = en ? flagLabelsEn : botTextFlagLabels;
  const [options, setOptions] = useState<BotExportOptions>();
  const [step, setStep] = useState<Step>("pick");
  const [avatar, setAvatar] = useState(true);
  const [skills, setSkills] = useState<ReadonlySet<string>>();
  const [memory, setMemory] = useState<ReadonlySet<string>>(new Set());
  const [schedules, setSchedules] = useState<ReadonlySet<string>>();
  const [settings, setSettings] = useState(true);
  const [hosts, setHosts] = useState(false);
  const [sharedBy, setSharedBy] = useState("");
  const [setupNote, setSetupNote] = useState("");
  const [review, setReview] = useState<BotExportReview>();
  const [saved, setSaved] = useState<BotExportSaved>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const candidate = useRef<string | undefined>(undefined);

  useEffect(() => {
    let live = true;
    void client.invoke<BotExportOptions>(botShareChannels.exportOptions, { botId }).then(
      (value) => {
        if (!live) return;
        setOptions(value);
        setSkills(new Set(value.skills.map((skill) => skill.name)));
        setSchedules(new Set(value.schedules.map((schedule) => schedule.id)));
      },
      (reason: unknown) => { if (live) setError(errorMessage(reason)); },
    );
    return () => { live = false; };
  }, [client, botId]);

  /** Lets go of the built file in Core: on close, and before building another. */
  const release = (): void => {
    if (candidate.current) void client.invoke(botShareChannels.exportRelease, { candidateId: candidate.current }).catch(() => undefined);
    candidate.current = undefined;
  };
  const close = (): void => {
    if (busy) return;
    if (step !== "saved") release();
    onClose();
  };

  const selection = (): BotExportSelection => ({
    avatar, settings, hosts,
    skills: [...(skills ?? [])],
    memory: [...memory],
    schedules: [...(schedules ?? [])],
    ...(sharedBy.trim() ? { sharedBy: sharedBy.trim() } : {}),
    ...(setupNote.trim() ? { setupNote: setupNote.trim() } : {}),
  });

  const prepare = (): void => {
    setBusy(true);
    setError("");
    release();
    void client.invoke<BotExportReview>(botShareChannels.exportPrepare, { botId, selection: selection() }).then(
      (value) => { candidate.current = value.candidateId; setReview(value); setStep("review"); },
      (reason: unknown) => setError(errorMessage(reason)),
    ).finally(() => setBusy(false));
  };

  const save = (): void => {
    if (!review) return;
    setBusy(true);
    setError("");
    void client.invoke<BotExportSaved | null>(botShareChannels.exportSave, { candidateId: review.candidateId }).then(
      (value) => {
        if (!value) return;
        candidate.current = undefined;
        setSaved(value);
        setStep("saved");
      },
      (reason: unknown) => setError(errorMessage(reason)),
    ).finally(() => setBusy(false));
  };

  const toggle = (set: ReadonlySet<string> | undefined, key: string, apply: (next: ReadonlySet<string>) => void): void => {
    const next = new Set(set ?? []);
    if (next.has(key)) next.delete(key); else next.add(key);
    apply(next);
  };

  const flagsByFile = new Map<string, BotExportReview["flags"]>();
  for (const flag of review?.flags ?? []) flagsByFile.set(flag.where.split("#")[0]!, [...(flagsByFile.get(flag.where.split("#")[0]!) ?? []), flag]);

  return (
    <div className="bot-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <section className="bot-editor bot-share" role="dialog" aria-modal="true" aria-label={en ? "Export Bot" : "导出 Bot"}
        onKeyDown={(event) => { if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.stopPropagation(); close(); } }}>
        <header>
          <div>
            <small>{options?.name ?? "Bot"}</small>
            <h2>{step === "pick" ? (en ? "Export Bot" : "导出 Bot") : step === "review" ? (en ? "Review what will be exported" : "检查要导出的内容") : (en ? "Exported" : "已导出")}</h2>
          </div>
          <button type="button" className="bot-close-button" aria-label={en ? "Close" : "关闭"} disabled={busy} onClick={close}>×</button>
        </header>

        {step === "pick" ? (
          <div className="bot-editor__body bot-share__body">
            <p className="bot-share__lead">{en ? "Export as a .moshibot file to import on another Mac. Pick what to include first; the next step lets you inspect every file." : "导出成一个 .moshibot 文件，可以在另一台 Mac 上导入。先选要带上的内容，下一步会逐个文件给你看。"}</p>
            {!options ? <p className="bot-core__hint">{error ? "" : (en ? "Loading…" : "正在读取…")}</p> : (
              <>
                <fieldset className="bot-share__group">
                  <legend>{en ? "Identity" : "身份"}</legend>
                  <label className="bot-share__check"><input type="checkbox" checked disabled /><span><strong>{en ? "Soul" : "灵魂"}</strong><small>{options.soulLines ? (en ? `${options.soulLines} lines` : `${options.soulLines} 行`) : (en ? "Empty" : "还是空的")}</small></span></label>
                  <label className="bot-share__check"><input type="checkbox" checked={avatar} onChange={() => setAvatar(!avatar)} /><span><strong>{en ? "Avatar" : "形象"}</strong><small>{options.avatar.label}{options.avatar.kind === "image" ? (en ? " (strips image metadata)" : "（去掉图片里的元数据）") : ""}</small></span></label>
                </fieldset>
                {options.skills.length ? (
                  <fieldset className="bot-share__group">
                    <legend>{en ? "Skills" : "技能"}</legend>
                    {options.skills.map((skill) => (
                      <label key={skill.name} className="bot-share__check"><input type="checkbox" checked={skills?.has(skill.name) ?? false} onChange={() => toggle(skills, skill.name, setSkills)} /><span><code>{skill.name}</code><small>{skill.description}</small></span></label>
                    ))}
                  </fieldset>
                ) : null}
                {options.memory.length ? (
                  <fieldset className="bot-share__group">
                    <legend>{en ? "Memory" : "记忆"}</legend>
                    <small className="bot-core__hint">{en ? "Memory is excluded by default; only checked topics are included." : "记忆默认不带；只带你勾选的主题。"}</small>
                    {options.memory.map((topic) => (
                      <label key={topic.topic} className="bot-share__check"><input type="checkbox" aria-label={en ? `Memory ${topicName(topic.topic, en)}` : `记忆 ${topicName(topic.topic, en)}`} checked={memory.has(topic.topic)} onChange={() => toggle(memory, topic.topic, setMemory)} /><span><strong>{topicName(topic.topic, en)}</strong><small>{en ? `${topic.count} ${topic.count === 1 ? "entry" : "entries"}` : `${topic.count} 条`}</small></span></label>
                    ))}
                  </fieldset>
                ) : null}
                {options.schedules.length ? (
                  <fieldset className="bot-share__group">
                    <legend>{en ? "Schedules" : "自动推进计划"}</legend>
                    <small className="bot-core__hint">{en ? "Imported schedules start paused." : "导入的一方拿到的都是暂停的。"}</small>
                    {options.schedules.map((schedule) => (
                      <label key={schedule.id} className="bot-share__check"><input type="checkbox" checked={schedules?.has(schedule.id) ?? false} onChange={() => toggle(schedules, schedule.id, setSchedules)} /><span><strong>{schedule.name}</strong></span></label>
                    ))}
                  </fieldset>
                ) : null}
                <fieldset className="bot-share__group">
                  <legend>{en ? "Settings" : "设置"}</legend>
                  <label className="bot-share__check"><input type="checkbox" checked={settings} onChange={() => setSettings(!settings)} /><span><strong>{en ? "Agent, model, and reasoning effort" : "Agent、模型和思考深度"}</strong><small>{[options.settings.agent, options.settings.model, options.settings.reasoningEffort, options.settings.template ? (en ? `Template: ${options.settings.template}` : `模板：${options.settings.template}`) : undefined].filter(Boolean).join(" · ") || (en ? "Follow chat" : "都跟随对话")}</small></span></label>
                  {options.hosts.length ? (
                    <label className="bot-share__check"><input type="checkbox" checked={hosts} onChange={() => setHosts(!hosts)} /><span><strong>{en ? "Hosts it uses" : "它用的主机"}</strong><small>{en ? `${options.hosts.map((host) => host.name).join(", ")}: names and addresses only, no credentials` : `${options.hosts.map((host) => host.name).join("、")}：只带名字和地址，不带登录方式`}</small></span></label>
                  ) : null}
                </fieldset>
                <label className="bot-share__field"><span>{en ? "Author (optional)" : "署名（可不填）"}</span><input value={sharedBy} maxLength={80} placeholder={en ? 'Recipient sees "By …"' : "导入的人会看到“来自 …”"} onChange={(event) => setSharedBy(event.target.value)} /></label>
                <label className="bot-share__field"><span>{en ? "Setup note for recipient (optional)" : "给导入的人的说明（可不填）"}</span><textarea value={setupNote} maxLength={2000} rows={3} onChange={(event) => setSetupNote(event.target.value)} /></label>
              </>
            )}
          </div>
        ) : step === "review" && review ? (
          <div className="bot-editor__body bot-share__body">
            <p className="bot-share__lead">{en ? `Only the files below will be saved. ${review.files.length} ${review.files.length === 1 ? "file" : "files"}, ${kb(review.totalBytes)} (${kb(review.compressedBytes)} compressed).` : `文件里只有下面这些，保存的就是你现在看到的内容。共 ${review.files.length} 个文件，${kb(review.totalBytes)}（压缩后 ${kb(review.compressedBytes)}）。`}</p>
            {review.blocked ? <p className="bot-share__alert" role="alert">{en ? "Some content looks like a secret key (see flagged lines below). Go back and exclude that part, or remove it from the Bot's soul or purpose in settings first." : "有内容看起来像密钥（见下面标出的行）。回到上一步去掉那一部分，灵魂、职责里的要先在 Bot 设置里改掉，才能保存。"}</p> : null}
            {review.flags.length ? (
              <ul className="bot-share__flags" aria-label={en ? "Needs attention" : "需要留意"}>
                {review.flags.map((flag, index) => <li key={`${flag.where}:${flag.line}:${flag.kind}:${index}`} data-kind={flag.kind}>{flag.where}{flag.line ? (en ? ` line ${flag.line}` : ` 第 ${flag.line} 行`) : ""}{en ? ": " : "："}{flagLabels[flag.kind]}</li>)}
              </ul>
            ) : null}
            <ul className="bot-share__files" aria-label={en ? "Files" : "文件"}>
              {review.files.map((file) => (
                <li key={file.path}>
                  <details>
                    <summary><code>{file.path}</code><small>{roleLabels[file.role]} · {kb(file.size)}{flagsByFile.has(file.path) ? (en ? " · Needs attention" : " · 需要留意") : ""}</small></summary>
                    {file.role === "avatar" && review.avatarDataUrl ? <img className="bot-share__avatar" src={review.avatarDataUrl} alt={en ? "Image to export" : "要导出的图片"} /> : <pre>{file.text}</pre>}
                  </details>
                </li>
              ))}
            </ul>
            <div className="bot-share__left-out">
              <strong>{en ? "Not included" : "不会导出"}</strong>
              <ul>{review.notIncluded.map((line) => <li key={line}>{line}</li>)}</ul>
            </div>
          </div>
        ) : (
          <div className="bot-editor__body bot-share__body">
            <p className="bot-share__lead" role="status">{en ? <>Saved to <code>{saved?.path}</code> ({kb(saved?.bytes ?? 0)}). Share this file and open it via New Bot › Import.</> : <>已保存到 <code>{saved?.path}</code>（{kb(saved?.bytes ?? 0)}）。把这个文件交给对方，在“新建 Bot › 导入”里打开它。</>}</p>
          </div>
        )}

        <footer>
          {step === "review" ? <button type="button" disabled={busy} onClick={() => setStep("pick")}>{en ? "Back" : "返回修改"}</button> : <span />}
          <div>
            {error ? <span className="bot-core__error" role="alert">{error}</span> : null}
            {step === "pick" ? <button type="button" className="primary" disabled={busy || !options} onClick={prepare}>{busy ? (en ? "Preparing…" : "正在准备…") : (en ? "Next" : "下一步")}</button>
              : step === "review" ? <button type="button" className="primary" disabled={busy || !review || review.blocked} onClick={save}>{busy ? (en ? "Saving…" : "正在保存…") : (en ? "Save…" : "保存…")}</button>
                : <button type="button" className="primary" onClick={onClose}>{en ? "Done" : "完成"}</button>}
          </div>
        </footer>
      </section>
    </div>
  );
}
