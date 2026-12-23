import { useEffect, useId, useRef, useState } from "react";
import { DEEPSEEK_DEFAULT_PLUGIN_MODEL } from "../../../shared/plugins/plugin-model-settings";
import type { PluginModelCatalog } from "../../../shared/plugins/plugin-model-catalog";
import type { PluginModelCopy } from "./plugin-model-copy";

export function PluginModelPicker({ model, models, deepseek, onSelect, onCustom, t }: {
  model: string; models: PluginModelCatalog["models"]; deepseek: boolean;
  onSelect(id: string): void; onCustom(): void; t: PluginModelCopy;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const id = useId();
  const choices = [...(deepseek ? [{ id: "", label: `${t.default} — ${DEEPSEEK_DEFAULT_PLUGIN_MODEL}` }] : []), ...models];
  if (model && !models.some((option) => option.id === model)) choices.unshift({ id: model, label: `${model}（${t.unlisted}）` });
  const selected = choices.find((option) => option.id === model)?.label ?? t.select;
  const matching = choices.filter((option) => `${option.id} ${option.label}`.toLowerCase().includes(search.toLowerCase()));
  const close = (): void => { setOpen(false); trigger.current?.focus(); };
  useEffect(() => {
    if (!open) return;
    searchInput.current?.focus();
    const outside = (event: PointerEvent): void => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  return <div className="plugin-model-picker" ref={root} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    onKeyDown={(event) => {
      if (event.key === "Escape" && open) { event.stopPropagation(); close(); }
      if (!open || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
      event.preventDefault();
      const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]')];
      const index = options.indexOf(document.activeElement as HTMLButtonElement);
      const next = index < 0 ? (event.key === "ArrowDown" ? 0 : options.length - 1)
        : (index + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length;
      options[next]?.focus();
    }}>
    <button type="button" ref={trigger} role="combobox" aria-label={t.model} aria-haspopup="listbox" aria-expanded={open} aria-controls={id}
      className="settings-core__button plugin-model-picker__trigger" onClick={() => { setSearch(""); setOpen(!open); }}
      onKeyDown={(event) => { if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) { event.preventDefault(); setSearch(""); setOpen(true); } }}>
      <span>{selected}</span><span aria-hidden="true">▾</span>
    </button>
    {open ? <div className="plugin-model-picker__menu">
      <input ref={searchInput} type="search" aria-label={t.search} placeholder={t.search} value={search} onChange={(event) => setSearch(event.target.value)} />
      <div role="listbox" id={id} aria-label={t.model}>
        {matching.map((option) => <button type="button" role="option" tabIndex={-1} aria-selected={model === option.id} key={option.id}
          onClick={() => { onSelect(option.id); close(); }}>{option.label}{option.label !== option.id && option.id ? <small>{option.id}</small> : null}</button>)}
        {!matching.length ? <p>{t.noMatch}</p> : null}
        <button type="button" role="option" tabIndex={-1} aria-selected={false} onClick={() => { close(); onCustom(); }}>{t.custom}</button>
      </div>
    </div> : null}
  </div>;
}
