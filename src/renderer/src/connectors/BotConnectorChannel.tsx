import type { ReactNode } from "react";

export function BotConnectorChannel({ icon, title, hint, children }: {
  icon: ReactNode;
  title: string;
  hint?: string;
  children?: ReactNode;
}): React.JSX.Element {
  return (
    <section className="bot-connector-channel" aria-label={title}>
      <h3>{icon}{title}</h3>
      {hint && <p className="bot-connector-channel__hint">{hint}</p>}
      {children}
    </section>
  );
}
