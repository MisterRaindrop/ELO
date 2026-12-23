import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import { sessionSearchChannels, type SessionSearchContext, type SessionSearchHit } from "../../../shared/session-search";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;

function splitMatches(text: string, terms: string[]): string[] {
  const literals = terms.filter(Boolean).sort((left, right) => right.length - left.length).map((term) =>
    term.split(/\s+/u).map((word) => word.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("\\s+"));
  return literals.length ? text.split(new RegExp("(" + literals.join("|") + ")", "giu")) : [text];
}

export function SearchMatchContext({ hit, query, language, visible, invoke, onSearchAgain }: {
  hit: SessionSearchHit; query: string; language: Language; visible: boolean; invoke: Invoke; onSearchAgain(): void;
}): React.JSX.Element {
  const zh = language === "zh-CN";
  const [target, setTarget] = useState({ anchor: hit.anchor, last: false });
  const [context, setContext] = useState<SessionSearchContext | null>();
  const [error, setError] = useState("");
  const [occurrence, setOccurrence] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let active = true;
    setContext(undefined);
    setError("");
    if (!target.anchor) { setContext(null); return; }
    void invoke<SessionSearchContext | null>(sessionSearchChannels.context, {
      source: hit.source, agent: hit.agent, sessionId: hit.sessionId, path: hit.path, query, anchor: target.anchor,
    }).then((result) => {
      if (!active) return;
      const parts = result && splitMatches(result.messages[result.focus]!.text, result.terms);
      setOccurrence(target.last && parts ? Math.max(0, Math.floor(parts.length / 2) - 1) : 0);
      setContext(result ?? null);
    }, (reason: unknown) => {
      if (active) { setError(reason instanceof Error ? reason.message : String(reason)); setContext(null); }
    });
    return () => { active = false; };
  }, [hit, invoke, query, target]);

  const parts = useMemo(() => context ? splitMatches(context.messages[context.focus]!.text, context.terms) : [], [context]);
  const count = Math.floor(parts.length / 2);
  useLayoutEffect(() => {
    const pane = scroll.current;
    if (!pane || !visible) return;
    const mark = pane.querySelector<HTMLElement>('[aria-current="location"]') ?? pane.querySelector<HTMLElement>('[data-match="true"]');
    if (mark) pane.scrollTop += mark.getBoundingClientRect().top - pane.getBoundingClientRect().top - (pane.clientHeight - mark.offsetHeight) / 2;
  }, [context, occurrence, visible]);

  const move = (direction: -1 | 1): void => {
    const index = occurrence + direction;
    if (index >= 0 && index < count) { setOccurrence(index); return; }
    const anchor = direction < 0 ? context?.previous : context?.next;
    if (anchor) setTarget({ anchor, last: direction < 0 });
  };

  if (context === undefined) return <p className="session-search__empty" role="status">{zh ? "正在定位匹配消息…" : "Finding the matching message…"}</p>;
  if (context === null) return <div className="session-search__empty" role="status">
    <p>{error || (zh ? "记录已变化，请重新搜索以定位原消息。" : "The record changed. Search again to locate the original message.")}</p>
    <p>{hit.snippet?.map((part, index) => part.mark ? <mark key={index}>{part.text}</mark> : <Fragment key={index}>{part.text}</Fragment>)}</p>
    <button type="button" className="page-button" onClick={onSearchAgain}>{zh ? "重新搜索" : "Search again"}</button>
  </div>;

  return <div className="session-search-match">
    <div className="session-search-match__nav" role="group" aria-label={zh ? "匹配位置" : "Match navigation"}>
      <strong>{zh ? "匹配消息" : "Matching message"}</strong>
      {count > 1 ? <span aria-live="polite">{occurrence + 1} / {count}</span> : null}
      <button type="button" className="page-button" disabled={!context.previous && occurrence === 0} onClick={() => move(-1)}>{zh ? "上一个匹配" : "Previous match"}</button>
      <button type="button" className="page-button" disabled={!context.next && occurrence + 1 >= count} onClick={() => move(1)}>{zh ? "下一个匹配" : "Next match"}</button>
    </div>
    <div className="session-search-match__scroll" ref={scroll}>
      {context.messages.map((message, index) => <article key={index} data-match={index === context.focus}>
        <header><strong>{message.role === "user" ? (zh ? "你" : "You") : (hit.agent === "claude" ? "Claude" : "Codex")}</strong>
          {message.at ? <time dateTime={message.at}>{new Date(message.at).toLocaleString(zh ? "zh-CN" : "en")}</time> : null}
        </header>
        <p>{index === context.focus ? parts.map((part, position) => position % 2
          ? <mark key={position} aria-current={Math.floor(position / 2) === occurrence ? "location" : undefined}>{part}</mark>
          : <Fragment key={position}>{part}</Fragment>) : message.text}</p>
      </article>)}
    </div>
  </div>;
}
