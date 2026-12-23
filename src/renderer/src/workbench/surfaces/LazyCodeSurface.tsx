import { lazy, Suspense } from "react";
import type { MonacoCodeSurfaceProps } from "./monaco/types";

const Editor = lazy(() => import("./MonacoCodeSurface")
  .then(({ MonacoCodeSurface }) => ({ default: MonacoCodeSurface })));

export function LazyCodeSurface(props: MonacoCodeSurfaceProps): React.JSX.Element {
  return (
    <Suspense fallback={<div className="right-surface-placeholder" aria-busy="true"><div className="right-surface-spinner" /></div>}>
      <Editor {...props} />
    </Suspense>
  );
}
