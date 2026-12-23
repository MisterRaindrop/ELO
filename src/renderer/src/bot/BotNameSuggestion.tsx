// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// The line under a name field offering a name, taken by click or Tab.

/** Tab takes the suggestion; call from the name field's onKeyDown. True when it did. */
export function takeSuggestionOnTab(event: React.KeyboardEvent, suggestion: string | undefined, take: (name: string) => void): boolean {
  if (event.key !== "Tab" || event.shiftKey || !suggestion) return false;
  event.preventDefault();
  take(suggestion);
  return true;
}

/** Always one line tall, so the dialog does not jump when a suggestion comes and goes. */
export function BotNameSuggestion({ suggestion, onTake, label, tab }: {
  suggestion: string | undefined;
  onTake(name: string): void;
  /** "用“名字”". */
  label(name: string): string;
  tab: string;
}): React.JSX.Element {
  return (
    <div className="bot-name-suggestion">
      {suggestion ? (
        <button type="button" onClick={() => onTake(suggestion)}>
          {label(suggestion)}<kbd>{tab}</kbd>
        </button>
      ) : null}
    </div>
  );
}
