import { lazyPage, PageBoundary } from "../../app/PageBoundary";
import type { MonacoCodeSurfaceProps } from "./monaco/types";

const Editor = lazyPage(() => import("./MonacoCodeSurface")
  .then(({ MonacoCodeSurface }) => ({ default: MonacoCodeSurface })));

export function LazyCodeSurface(props: MonacoCodeSurfaceProps): React.JSX.Element {
  return (
    <PageBoundary language={props.language} label={props.openTarget?.mode === "diff" ? "Diff" : props.language === "en" ? "Editor" : "编辑器"}>
      <Editor {...props} />
    </PageBoundary>
  );
}
