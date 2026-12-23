// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// An item's status glyph: Planned a dashed ring, In progress a ring (spinning while a linked execution
// runs), Waiting a ring with its lower half filled, Needs you an orange dot (grey once stale or
// snoozed), Done a check, Canceled a slashed circle.
import type { BotItemStatus } from "../../../../shared/bot-items";

export function BotItemStatusIcon({ status, live = false, quiet = false }: { status: BotItemStatus; live?: boolean; quiet?: boolean }): React.JSX.Element {
  const className = `bot-item-status bot-item-status--${status}${live ? " bot-item-status--live" : ""}${quiet ? " bot-item-status--quiet" : ""}`;
  switch (status) {
    case "needs_you":
      return <span aria-hidden="true" className={className}><svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" /></svg></span>;
    case "working":
      return <span aria-hidden="true" className={className}><svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="none" strokeWidth="2" strokeDasharray={live ? "16 9" : undefined} /></svg></span>;
    case "waiting":
      return <span aria-hidden="true" className={className}><svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="none" strokeWidth="2" /><path d="M1.8 5a3.2 3.2 0 0 0 6.4 0z" stroke="none" /></svg></span>;
    case "planned":
      return <span aria-hidden="true" className={className}><svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="none" strokeWidth="1.6" strokeDasharray="2 1.6" /></svg></span>;
    case "done":
      return <span aria-hidden="true" className={className}><svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4.2" fill="none" strokeWidth="1.4" /><path d="M3.2 5.1 4.5 6.4 6.9 3.8" fill="none" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" /></svg></span>;
    case "canceled":
      return <span aria-hidden="true" className={className}><svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4.2" fill="none" strokeWidth="1.4" /><path d="M2.2 7.8 7.8 2.2" fill="none" strokeWidth="1.4" /></svg></span>;
  }
}
