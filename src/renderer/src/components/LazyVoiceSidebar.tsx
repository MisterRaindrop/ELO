import { lazy, Suspense, type ComponentProps } from "react";

const Discussion = lazy(() => import("@renderer/voice/VoiceSidebar")
  .then(({ VoiceSidebar }) => ({ default: VoiceSidebar })));

export function VoiceSidebar(props: ComponentProps<typeof Discussion>): React.JSX.Element {
  return (
    <Suspense fallback={<section className="local-voice-sidebar" hidden={!props.visible} aria-busy="true" />}>
      <Discussion {...props} />
    </Suspense>
  );
}
