import { Notification } from "electron";
import type { AppSnapshot, Language, SessionRecord } from "../../shared/contracts";
import { t } from "../../shared/i18n";
import type { SnapshotCoordinator } from "./snapshot-coordinator";

function formatAttentionReason(
  attentionType: SessionRecord["attentionType"],
  language: Language,
): string | undefined {
  switch (attentionType) {
    case "permission":
      return t(language, "notifications.session.permissionReason");
    case "plan":
      return t(language, "notifications.session.planReason");
    case "question":
      return t(language, "notifications.session.questionReason");
  }
}

export interface NotificationSink {
  show(title: string, body: string): void;
}

export class ElectronNotificationSink implements NotificationSink {
  show(title: string, body: string): void {
    if (!Notification.isSupported()) return;
    new Notification({ title, body, silent: false }).show();
  }
}

export class WaitingSessionNotifier {
  private readonly previousStates = new Map<string, SessionRecord["runtimeState"]>();
  private unsubscribe: (() => void) | undefined;

  constructor(
    private readonly coordinator: SnapshotCoordinator,
    private readonly sink: NotificationSink = new ElectronNotificationSink(),
  ) {}

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.coordinator.subscribe((snapshot) => this.handleSnapshot(snapshot));
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.previousStates.clear();
  }

  private handleSnapshot(snapshot: AppSnapshot): void {
    const activeIds = new Set<string>();
    for (const host of snapshot.hosts) {
      for (const session of host.sessions) {
        activeIds.add(session.id);
        const previous = this.previousStates.get(session.id);
        if (session.runtimeState === "waiting" && previous !== "waiting") {
          const name = session.cwd?.split("/").filter(Boolean).at(-1) ?? session.remoteSessionId;
          const reason = session.pendingTool ?? formatAttentionReason(session.attentionType, snapshot.language);
          this.sink.show(
            t(snapshot.language, "notifications.session.waitingTitle"),
            reason ? `${name} · ${reason}` : name,
          );
        }
        this.previousStates.set(session.id, session.runtimeState);
      }
    }

    for (const sessionId of this.previousStates.keys()) {
      if (!activeIds.has(sessionId)) this.previousStates.delete(sessionId);
    }
  }
}
