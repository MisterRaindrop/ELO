import {
  Component,
  lazy,
  Suspense,
  useEffect,
  useState,
  type ComponentType,
  type ComponentProps,
  type ReactNode,
} from "react";
import type { Language } from "../../../shared/contracts";
import { useBusyDelay } from "../feel/feel-primitives";
import "./page-boundary.css";

class PageImportError extends Error {
  constructor(
    reason: unknown,
    readonly reset: () => void,
  ) {
    super(reason instanceof Error ? reason.message : String(reason), { cause: reason });
  }
}

/** React.lazy caches rejections too. Replace only the failed loader, leaving sibling tabs mounted. */
export function lazyPage<T extends ComponentType<any>>(load: () => Promise<{ default: T }>) {
  type P = ComponentProps<T>;
  let pending: ReturnType<typeof load> | undefined;
  let ready: ComponentType<P> | undefined;
  const request = () =>
    (pending ??= load().catch((reason: unknown) => {
      pending = undefined;
      throw reason;
    }));
  const create = () =>
    lazy(async () => {
      try {
        return await request();
      } catch (reason) {
        throw new PageImportError(reason, () => {
          View = create();
        });
      }
    });
  let View = create();
  function Page(props: P) {
    // React remounts a lazy child if its type is replaced by the resolved
    // component. Only newly mounted panes may take the synchronous path.
    const [prepared] = useState(() => ready);
    const Current = prepared ?? (View as ComponentType<P>);
    return <Current {...props} />;
  }
  // A handoff can keep the source pane visible until the destination renders synchronously.
  Page.prepare = async () => {
    ready = (await request()).default as ComponentType<P>;
  };
  Page.preload = () => {
    void request().catch(() => undefined);
  };
  return Page;
}

interface PageProps {
  language: Language;
  label: string;
}

function StalledHint({ language, started }: { language: Language; started: number }) {
  const [seconds, setSeconds] = useState(() => Math.floor((performance.now() - started) / 1000));
  useEffect(() => {
    const timer = setInterval(() => setSeconds(Math.floor((performance.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [started]);
  return (
    <small aria-live="off">
      {language === "zh-CN"
        ? `已用 ${seconds} 秒。关闭后重新打开即可重试。`
        : `${seconds}s elapsed. Close and reopen to retry.`}
    </small>
  );
}

export function PageSkeleton({ language, label }: PageProps) {
  const [started] = useState(() => performance.now());
  const { phase, visible } = useBusyDelay(true);
  const loading = language === "zh-CN" ? `正在加载${label}` : `Loading ${label}`;
  return (
    <div
      className="page-load"
      role="status"
      aria-busy="true"
      aria-label={loading}
      style={visible ? undefined : { opacity: 0 }}
    >
      {visible && (
        <div className="page-load__lines" aria-hidden="true" style={{ animationDelay: "0ms" }}>
          <span />
          <span />
          <span />
          <span />
          <span />
        </div>
      )}
      {(phase === "slow" || phase === "stalled") && <p>{loading}</p>}
      {phase === "stalled" && <StalledHint language={language} started={started} />}
    </div>
  );
}

export function PageFailure({ language, label, error, retry }: PageProps & { error: string; retry(): void }) {
  const zh = language === "zh-CN";
  return (
    <div className="page-load page-load--error" role="alert">
      <strong>{zh ? `${label}加载失败` : `Could not load ${label}`}</strong>
      <small>{error}</small>
      <button type="button" className="secondary-btn" onClick={retry}>
        {zh ? "重试" : "Retry"}
      </button>
    </div>
  );
}

interface BoundaryProps extends PageProps {
  children: ReactNode;
  /** Preserve window chrome and dismissal while loading or recovering from a failure. */
  frame?(content: ReactNode): ReactNode;
  visible?: boolean;
  /** A new route or explicit request may retry a failed page without remounting a healthy one. */
  resetKey?: string | number;
  onError?(error: Error): void;
}

export class PageBoundary extends Component<BoundaryProps, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(reason: unknown) {
    return { error: reason instanceof Error ? reason : new Error(String(reason)) };
  }

  componentDidCatch(error: unknown) {
    if (error instanceof PageImportError) error.reset();
    this.props.onError?.(error instanceof Error ? error : new Error(String(error)));
  }

  componentDidUpdate(previous: BoundaryProps, previousState: { error: Error | null }) {
    if (
      previousState.error &&
      this.state.error &&
      this.props.resetKey !== undefined &&
      previous.resetKey !== this.props.resetKey
    ) {
      this.setState({ error: null });
    }
  }

  private feedback(content: ReactNode) {
    if (this.props.visible === false) return null;
    return this.props.frame ? this.props.frame(content) : content;
  }

  render() {
    const { language, label, children } = this.props;
    if (this.state.error) {
      return this.feedback(
        <PageFailure
          language={language}
          label={label}
          error={this.state.error.message}
          retry={() => this.setState({ error: null })}
        />,
      );
    }
    return <Suspense fallback={this.feedback(<PageSkeleton language={language} label={label} />)}>{children}</Suspense>;
  }
}
