// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import type { ReactNode } from "react";
import { ChevronDownIcon, ChevronRightIcon } from "./BotConnectorIcons";

export function BotSettingsGroup({
  title,
  note,
  children,
}: {
  title: string;
  note?: string;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <section className="bot-settings__group" aria-label={title}>
      <h3>{title}</h3>
      <div className="bot-settings__rows">{children}</div>
      {note ? <p className="bot-settings__note bot-settings__group-note">{note}</p> : null}
    </section>
  );
}

export function BotSettingsRow({
  icon,
  title,
  value,
  end,
  onOpen,
  page,
  expanded,
  children,
}: {
  icon?: ReactNode;
  title: string;
  value?: string;
  /** Optional inline end control (e.g. switch), matching Orca's SettingsInsetRow. */
  end?: ReactNode;
  onOpen(): void;
  page: string;
  expanded?: boolean;
  children?: ReactNode;
}): React.JSX.Element {
  const isExpandable = expanded !== undefined;
  return (
    <div
      className={`bot-settings__item${expanded ? " bot-settings__item--open" : ""}`}
      data-row-icon={icon ? "" : undefined}
    >
      {end ? (
        <div className="bot-settings__row bot-settings__row--with-end">
          <button
            type="button"
            className="bot-settings__row-main"
            data-settings-page={page}
            aria-expanded={isExpandable ? expanded : undefined}
            onClick={onOpen}
          >
            {icon ? <span className="bot-settings__row-icon" aria-hidden="true">{icon}</span> : null}
            <span className="bot-settings__row-title">{title}</span>
            {value ? <small className="bot-settings__row-value">{value}</small> : null}
          </button>
          <div className="bot-settings__row-end">{end}</div>
        </div>
      ) : (
        <button
          type="button"
          className="bot-settings__row"
          data-settings-page={page}
          aria-expanded={isExpandable ? expanded : undefined}
          onClick={onOpen}
        >
          {icon ? <span className="bot-settings__row-icon" aria-hidden="true">{icon}</span> : null}
          <span className="bot-settings__row-title">{title}</span>
          {value ? <small className="bot-settings__row-value">{value}</small> : null}
          {expanded ? (
            <ChevronDownIcon className="bots-row-chevron" />
          ) : (
            <ChevronRightIcon className="bots-row-chevron" />
          )}
        </button>
      )}
      {expanded && children ? <div className="bot-settings__dropdown">{children}</div> : null}
    </div>
  );
}
