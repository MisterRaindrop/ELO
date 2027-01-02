// Orca-inspired reusable settings controls shared across Terminal, Appearance, and Chat pages.
// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { SettingsIcon } from "./settings-icons";
import "./orca-settings-controls.css";

export function SettingsGroupCard({
  title,
  description,
  action,
  children,
}: {
  title?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <section className="orca-settings-group">
      {(title || description || action) ? (
        <div className="orca-settings-group__head">
          <div>
            {title ? <h3 className="orca-settings-group__title">{title}</h3> : null}
            {description ? <p className="orca-settings-group__desc">{description}</p> : null}
          </div>
          {action ? <div className="orca-inline-controls">{action}</div> : null}
        </div>
      ) : null}
      <div className="orca-settings-group__body">{children}</div>
    </section>
  );
}

export function SettingsRowControl({
  label,
  description,
  control,
  alignTop = false,
}: {
  label: ReactNode;
  description?: ReactNode;
  control: ReactNode;
  alignTop?: boolean;
}): React.JSX.Element {
  return (
    <div className={`orca-settings-row${alignTop ? " orca-settings-row--top" : ""}`}>
      <div className="orca-settings-row__copy">
        <strong>{label}</strong>
        {description ? <small>{description}</small> : null}
      </div>
      {control !== null && control !== undefined ? (
        <div className="orca-settings-row__control">{control}</div>
      ) : null}
    </div>
  );
}

export function SettingsSwitchRowControl({
  label,
  ariaLabel,
  description,
  checked,
  disabled = false,
  onChange,
}: {
  label: string;
  ariaLabel?: string;
  description?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange(checked: boolean): void;
}): React.JSX.Element {
  const id = useId();
  return (
    <div className="orca-settings-row">
      <label htmlFor={id} className="orca-settings-row__copy">
        <strong>{label}</strong>
        {description ? <small>{description}</small> : null}
      </label>
      <div className="orca-settings-row__control">
        <input
          id={id}
          type="checkbox"
          role="switch"
          aria-label={ariaLabel ?? label}
          checked={checked}
          disabled={disabled}
          onChange={(event) => onChange(event.currentTarget.checked)}
        />
      </div>
    </div>
  );
}

export function SettingsSegmented<T extends string>({
  ariaLabel,
  value,
  options,
  disabled = false,
  onChange,
}: {
  ariaLabel: string;
  /** Undefined until it is known: none is marked. */
  value: T | undefined;
  options: ReadonlyArray<{ value: T; label: string; disabled?: boolean }>;
  disabled?: boolean;
  onChange(value: T): void;
}): React.JSX.Element {
  const groupRef = useRef<HTMLDivElement>(null);
  const activeIndex = options.findIndex((option) => option.value === value);
  const [wrapped, setWrapped] = useState(false);
  const [lastIndex, setLastIndex] = useState(activeIndex);
  const [moved, setMoved] = useState(false);

  if (activeIndex !== lastIndex) {
    setLastIndex(activeIndex);
    if (lastIndex >= 0 && activeIndex >= 0 && !moved) {
      setMoved(true);
    }
  }

  useLayoutEffect(() => {
    const el = groupRef.current;
    if (!el) return;
    const style = window.getComputedStyle(el);
    const isWrapped = Boolean(el.closest(".composer-idle-themes"))
      || (style.display.includes("flex") && style.flexWrap !== "nowrap" && style.flexWrap !== "");
    setWrapped(isWrapped);
  }, [options.length]);

  const sliding = !wrapped && activeIndex >= 0 && options.length > 0;
  const indicatorStyle = sliding
    ? ({ "--seg-count": options.length, "--seg-index": activeIndex } as CSSProperties)
    : undefined;

  return (
    <div
      ref={groupRef}
      className="settings-segmented"
      role="radiogroup"
      aria-label={ariaLabel}
      data-sliding={sliding ? "true" : undefined}
      data-moved={sliding && moved ? "true" : undefined}
      style={indicatorStyle}
    >
      {sliding ? <span className="orca-segments__indicator" aria-hidden="true" /> : null}
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          disabled={disabled || option.disabled}
          className={value === option.value ? "active" : ""}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function SettingsDisclosure({
  label,
  defaultOpen = false,
  children,
}: {
  label: string;
  defaultOpen?: boolean;
  children: ReactNode;
}): React.JSX.Element {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="orca-disclosure">
      <button
        type="button"
        className="orca-disclosure__trigger"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <span>{label}</span>
        <span className={`orca-disclosure__chevron${open ? " orca-disclosure__chevron--open" : ""}`} aria-hidden="true"><SettingsIcon name="chevron" size={12} /></span>
      </button>
      {open ? <div className="orca-disclosure__content">{children}</div> : null}
    </div>
  );
}

function roundToStep(value: number, min: number, max: number, step: number): number {
  const clamped = Math.min(max, Math.max(min, value));
  const snapped = min + Math.round((clamped - min) / step) * step;
  return Math.round(snapped * 1000) / 1000;
}

export function SettingsNumberStepper({
  label,
  description,
  value,
  min,
  max,
  step = 1,
  suffix,
  disabled = false,
  onChange,
}: {
  label: string;
  description?: ReactNode;
  value: number;
  min: number;
  max: number;
  step?: number;
  suffix?: string;
  disabled?: boolean;
  onChange(value: number): void;
}): React.JSX.Element {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = (next: number): void => {
    const valid = roundToStep(next, min, max, step);
    setDraft(String(valid));
    onChange(valid);
  };
  return (
    <SettingsRowControl
      label={label}
      description={description}
      control={
        <div className="orca-stepper">
          <button
            type="button"
            className="orca-stepper__btn"
            aria-label={`${label} -`}
            disabled={disabled || value <= min}
            onClick={() => commit(value - step)}
          >
            −
          </button>
          <input
            type="number"
            aria-label={label}
            min={min}
            max={max}
            step={step}
            disabled={disabled}
            value={draft}
            onChange={(event) => {
              setDraft(event.currentTarget.value);
              const parsed = event.currentTarget.valueAsNumber;
              if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
                onChange(roundToStep(parsed, min, max, step));
              }
            }}
            onBlur={() => {
              const parsed = draft.trim() === "" ? Number.NaN : Number(draft);
              if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
                setDraft(String(value));
              } else {
                commit(parsed);
              }
            }}
          />
          <button
            type="button"
            className="orca-stepper__btn"
            aria-label={`${label} +`}
            disabled={disabled || value >= max}
            onClick={() => commit(value + step)}
          >
            +
          </button>
          {suffix ? <span className="orca-stepper__suffix">{suffix}</span> : null}
        </div>
      }
    />
  );
}

function formatSliderValue(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0+$/u, "").replace(/\.$/u, "");
}

export function SettingsSliderCard({
  label,
  description,
  ariaLabel,
  value,
  min,
  max,
  step,
  suffix = "",
  onChange,
}: {
  label: string;
  description: string;
  ariaLabel?: string;
  value: number;
  min: number;
  max: number;
  step: number;
  suffix?: string;
  onChange(value: number): void;
}): React.JSX.Element {
  return (
    <div className="orca-slider-card">
      <div className="orca-slider-card__top">
        <div>
          <strong>{label}</strong>
          <small>{description}</small>
        </div>
        <span className="orca-slider-card__badge">{formatSliderValue(value)}{suffix}</span>
      </div>
      <input
        type="range"
        aria-label={ariaLabel ?? label}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.currentTarget.value))}
      />
      <div className="orca-slider-card__bounds">
        <span>{formatSliderValue(min)}</span>
        <span>{formatSliderValue(max)}</span>
      </div>
    </div>
  );
}

export function SettingsFontAutocomplete({
  ariaLabel,
  value,
  placeholder,
  suggestions,
  disabled = false,
  onChange,
}: {
  ariaLabel: string;
  value: string;
  placeholder?: string;
  suggestions: readonly string[];
  disabled?: boolean;
  onChange(value: string): void;
}): React.JSX.Element {
  const listId = useId();
  return (
    <div className="orca-font-autocomplete">
      <input
        type="text"
        list={listId}
        aria-label={ariaLabel}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
      {value && !disabled ? (
        <button
          type="button"
          className="orca-font-autocomplete__clear"
          aria-label={`Clear ${ariaLabel}`}
          onClick={() => onChange("")}
        >
          ×
        </button>
      ) : null}
      <datalist id={listId}>
        {suggestions.map((font) => <option key={font} value={font} />)}
      </datalist>
    </div>
  );
}
