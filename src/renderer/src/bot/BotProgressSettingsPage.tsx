import type { CoreSettingsPageProps } from "./core-settings-page-props";

export function BotProgressSettingsPage({ draft, set, statusLine, language = "zh-CN" }: CoreSettingsPageProps): React.JSX.Element {
  const en = language === "en";
  return (
    <div className="settings-core">
      <section className="display-settings__section">
        <div><strong>{en ? "Task limits" : "任务边界"}</strong><p>{en ? "Limits apply to new tasks. When either is reached, the Bot stops and explains the blocker." : "防止一个任务无限运行；只影响之后开始的任务。达到任一上限时，Bot 会停下并说明卡点。"}</p></div>
        <div className="settings-core__limits">
          <NumberField label={en ? "Maximum duration" : "最长时间"} unit={en ? "hours" : "小时"} min={1 / 60} max={72} step="any" value={draft.maxDurationHours} onChange={(value) => set("maxDurationHours", value)} />
          <NumberField label={en ? "Maximum rounds" : "最多轮数"} unit={en ? "rounds" : "轮"} min={1} max={500} step={1} value={draft.maxRounds} onChange={(value) => set("maxRounds", value)} />
        </div>
      </section>
      <section className="display-settings__section">
        <div><strong>{en ? "Group budget" : "群聊总预算"}</strong><p>{en ? "All tasks share this budget until the group finishes. When used up, work pauses; Continue adds another budget." : "一个群从开始忙到全部任务结束，所有任务共用；用完时暂停，点“继续推进”追加一份。"}</p></div>
        <div className="settings-core__limits">
          <NumberField label={en ? "Concurrent tasks" : "同时推进"} ariaLabel={en ? "Concurrent group tasks" : "群聊同时推进的任务数"} unit={en ? "tasks" : "个"} min={1} max={20} step={1} value={draft.groupMaxConcurrent} onChange={(value) => set("groupMaxConcurrent", value)} />
          <NumberField label={en ? "Total rounds" : "总轮数"} ariaLabel={en ? "Total group rounds" : "群聊总轮数"} unit={en ? "rounds" : "轮"} min={1} max={2000} step={1} value={draft.groupMaxRounds} onChange={(value) => set("groupMaxRounds", value)} />
          <NumberField label={en ? "Total duration" : "总时长"} ariaLabel={en ? "Total group duration" : "群聊总时长"} unit={en ? "hours" : "小时"} min={0.25} max={168} step={0.25} value={draft.groupMaxDurationHours} onChange={(value) => set("groupMaxDurationHours", value)} />
        </div>
      </section>
      {statusLine}
    </div>
  );

}

function NumberField({ label, ariaLabel, unit, min, max, step, value, onChange }: {
  label: string; ariaLabel?: string; unit: string; min: number; max: number; step: number | "any"; value: string; onChange(value: string): void;
}): React.JSX.Element {
  return (
    <label className="settings-core__field">
      <span>{label}</span>
      <span className="settings-core__number"><input type="number" aria-label={ariaLabel ?? label} min={min} max={max} step={step} value={value} onChange={(event) => onChange(event.target.value)} /><span>{unit}</span></span>
    </label>
  );
}

