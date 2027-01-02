import { type RefObject, useLayoutEffect, useRef } from "react";

export interface ChatScrollPlace {
  following: boolean;
  scrollTop: number;
  /** Distance from the bottom at the last measured layout. */
  anchorOffset: number;
  runway?: boolean;
}

const GLIDE = 400;
const NEAR = 25;
const FAR = 100;
type ElementRef = RefObject<HTMLElement | null>;

/** A11–A13. One controller owns all automatic writes to the scroll position. */
export class ChatScrollController {
  private readonly scroller: HTMLElement;
  private readonly content: HTMLElement;
  private readonly latest?: HTMLElement | null;
  private readonly places: Map<string, ChatScrollPlace>;
  private readonly observer?: ResizeObserver;
  private readonly initialAnchor: string;
  private frame: number | null = null;
  private follow = true;
  private lastTop = 0;
  private lastHeight = 0;
  private lastView = 0;
  private touchY?: number;
  private runway?: { turn: HTMLElement; minHeight: string };
  private sessionId?: string;
  private frozen = false;

  constructor(
    scroller: HTMLElement,
    content: HTMLElement,
    latest?: HTMLElement | null,
    places = new Map<string, ChatScrollPlace>(),
  ) {
    this.scroller = scroller;
    this.content = content;
    this.latest = latest;
    this.places = places;
    this.initialAnchor = scroller.style.overflowAnchor;
    this.setFollowing(true);
    this.note();
    scroller.addEventListener("wheel", this.onWheel, { passive: true });
    scroller.addEventListener("touchstart", this.onTouchStart, { passive: true });
    scroller.addEventListener("touchmove", this.onTouchMove, { passive: true });
    scroller.addEventListener("scroll", this.onScroll, { passive: true });
    scroller.addEventListener("scrollend", this.onScroll, { passive: true });
    document.addEventListener("pointerdown", this.snapshotBeforeSwitch, true);
    document.addEventListener("keydown", this.snapshotBeforeSwitch, true);
    latest?.addEventListener("click", this.jumpToLatest);
    document.addEventListener("selectionchange", this.onSelection);
    document.addEventListener("visibilitychange", this.wake);
    window.addEventListener("focus", this.wake);
    window.addEventListener("resize", this.onContentGrown);
    if (typeof ResizeObserver !== "undefined") {
      this.observer = new ResizeObserver(this.onContentGrown);
      this.observer.observe(content);
      this.observer.observe(scroller);
    }
  }

  get following() {
    return this.follow;
  }
  private get end() {
    return Math.max(0, this.scroller.scrollHeight - this.scroller.clientHeight);
  }
  get gap() {
    return this.end - this.scroller.scrollTop;
  }
  get showLatest() {
    return !this.follow && this.gap > FAR;
  }
  private note() {
    this.lastTop = this.scroller.scrollTop;
    this.lastHeight = this.scroller.scrollHeight;
    this.lastView = this.scroller.clientHeight;
    if (this.latest) {
      const show = this.showLatest;
      this.latest.toggleAttribute("data-show", show);
      this.latest.hidden = !show;
    }
  }
  private put(top: number) {
    this.scroller.scrollTop = top;
    this.note();
  }
  private setFollowing(on: boolean) {
    this.follow = on;
    this.scroller.style.overflowAnchor = on ? "none" : "auto";
  }
  private halt() {
    if (this.frame != null) cancelAnimationFrame(this.frame);
    this.frame = null;
  }
  private detach() {
    this.halt();
    this.setFollowing(false);
    this.note();
  }
  private onWheel = (event: WheelEvent) => {
    if (event.deltaY < 0) this.detach();
  };
  private onTouchStart = (event: TouchEvent) => {
    this.touchY = event.touches[0]?.clientY;
  };
  private onTouchMove = (event: TouchEvent) => {
    const y = event.touches[0]?.clientY;
    if (this.touchY != null && y > this.touchY) this.detach();
    this.touchY = y;
  };
  private snapshotBeforeSwitch = () => {
    // Capture the live scroll position before a click/keypress can synchronously
    // switch sessions and replace DOM children prior to layout cleanup.
    this.note();
  };
  private onScroll = () => {
    const { scrollTop, scrollHeight, clientHeight } = this.scroller;
    // Own writes have already been recorded. Browser clamping on shrink isn't user input.
    if (scrollTop < this.lastTop && scrollHeight >= this.lastHeight && clientHeight === this.lastView) {
      this.detach();
    } else if (
      scrollTop > this.lastTop &&
      this.gap <= NEAR &&
      this.frame == null &&
      clientHeight === this.lastView &&
      scrollHeight === this.lastHeight
    ) {
      this.setFollowing(true);
    }
    this.note();
  };
  private selected() {
    const selection = this.scroller.ownerDocument.getSelection();
    return (
      !!selection &&
      !selection.isCollapsed &&
      (this.scroller.contains(selection.anchorNode) || this.scroller.contains(selection.focusNode))
    );
  }
  private onSelection = () => {
    if (this.selected()) {
      this.frozen = true;
      this.halt();
    } else if (this.frozen) {
      this.frozen = false;
      this.onContentGrown();
    }
  };
  private wake = () => {
    if (document.visibilityState !== "hidden" && this.follow) this.onContentGrown();
  };

  // The last turn itself absorbs the growing reply. No spacer below the reply
  // needs measuring or adjusting on every streamed token.
  private reserve(turn: HTMLElement) {
    this.release();
    this.runway = { turn, minHeight: turn.style.minHeight };
    turn.dataset.latest = "";
    this.sizeRunway();
  }
  private sizeRunway() {
    if (this.runway) this.runway.turn.style.minHeight = `${Math.max(0, 0.75 * this.scroller.clientHeight - 50)}px`;
  }
  private release() {
    if (!this.runway) return;
    const { turn, minHeight } = this.runway;
    turn.style.minHeight = minHeight;
    delete turn.dataset.latest;
    this.runway = undefined;
  }
  private slide() {
    this.halt();
    this.setFollowing(true);
    this.note();
    const from = this.scroller.scrollTop;
    if (this.selected()) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches || this.end - from < 2) {
      this.put(this.end);
      return;
    }
    const start = Math.max(from, this.end - this.scroller.clientHeight * 1.5);
    const startTime = performance.now();
    const tick = (now: number) => {
      this.frame = null;
      if (this.selected()) return;
      const t = Math.max(0, Math.min(1, (now - startTime) / GLIDE));
      this.put(start + (this.end - start) * (1 - (1 - t) ** 4));
      if (t < 1) this.frame = requestAnimationFrame(tick);
    };
    tick(startTime);
  }
  send(turn: HTMLElement) {
    this.reserve(turn);
    this.slide();
  }
  jumpToLatest = () => this.slide();

  onContentGrown = () => {
    if (this.scroller.clientHeight !== this.lastView) this.sizeRunway();
    if (this.follow && this.frame == null && !this.selected() && Math.abs(this.gap) > 0.5) this.put(this.end);
    else this.note();
  };

  leave(id = this.sessionId) {
    this.halt();
    if (id == null) return;
    // Read the live scrollTop if DOM geometry hasn't been swapped yet; otherwise fall back
    // to the last recorded layout before React replaced children and clamped scrollTop.
    const intact =
      this.scroller.scrollHeight === this.lastHeight && this.scroller.clientHeight === this.lastView;
    const scrollTop = intact ? this.scroller.scrollTop : this.lastTop;
    const anchorOffset = this.lastHeight - this.lastView - scrollTop;
    this.places.set(id, {
      following: this.follow,
      scrollTop,
      anchorOffset,
      runway: !!this.runway,
    });
    this.sessionId = undefined;
  }
  restore(id: string) {
    if (this.sessionId != null && this.sessionId !== id) this.leave();
    this.halt();
    this.release();
    this.sessionId = id;
    const place = this.places.get(id);
    if (place?.runway) {
      const last =
        this.content.querySelector<HTMLElement>('[data-chat="turn"]:last-of-type') ?? this.content.lastElementChild;
      if (last instanceof HTMLElement) this.reserve(last);
    }
    this.setFollowing(place?.following ?? true);
    this.put(!place || place.following ? this.end : Math.min(this.end, place.scrollTop));
  }

  /** Preserve the first visible row while older history is inserted synchronously. */
  prepend(load: () => void) {
    const top = this.scroller.getBoundingClientRect().top;
    const mark = Array.from(this.content.children).find((el) => el.getBoundingClientRect().bottom > top);
    const before = mark?.getBoundingClientRect().top;
    load();
    if (mark && before != null) this.put(this.scroller.scrollTop + mark.getBoundingClientRect().top - before);
  }

  destroy() {
    this.halt();
    this.release();
    this.observer?.disconnect();
    this.scroller.style.overflowAnchor = this.initialAnchor;
    this.scroller.removeEventListener("wheel", this.onWheel);
    this.scroller.removeEventListener("touchstart", this.onTouchStart);
    this.scroller.removeEventListener("touchmove", this.onTouchMove);
    this.scroller.removeEventListener("scroll", this.onScroll);
    this.scroller.removeEventListener("scrollend", this.onScroll);
    document.removeEventListener("pointerdown", this.snapshotBeforeSwitch, true);
    document.removeEventListener("keydown", this.snapshotBeforeSwitch, true);
    this.latest?.removeEventListener("click", this.jumpToLatest);
    document.removeEventListener("selectionchange", this.onSelection);
    document.removeEventListener("visibilitychange", this.wake);
    window.removeEventListener("focus", this.wake);
    window.removeEventListener("resize", this.onContentGrown);
  }
}

/** Keep this hook above the keyed turn list so memory survives session switches. */
export function useChatScrollController(
  sessionId: string,
  scroller: ElementRef,
  content: ElementRef,
  latest?: ElementRef,
) {
  const controller = useRef<ChatScrollController | null>(null);
  const places = useRef(new Map<string, ChatScrollPlace>());
  useLayoutEffect(() => {
    if (!scroller.current || !content.current) return;
    const instance = new ChatScrollController(scroller.current, content.current, latest?.current, places.current);
    controller.current = instance;
    instance.restore(sessionId);
    return () => {
      instance.leave();
      instance.destroy();
      controller.current = null;
    };
  }, [sessionId, scroller, content, latest]);
  return controller;
}
