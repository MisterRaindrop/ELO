import { lazy, Suspense } from "react";

const GfmMarkdown = lazy(() => import("./GfmMarkdown"));

export function LazyGfmMarkdown({ children }: { children: string }): React.JSX.Element {
  return <Suspense fallback={children}><GfmMarkdown>{children}</GfmMarkdown></Suspense>;
}
