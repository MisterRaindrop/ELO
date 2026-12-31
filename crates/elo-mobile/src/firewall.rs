//! Register only explicit mobile commands. Desktop IPC is never a fallback.
use elo_protocol::error::{CoreError, CoreResult};

use crate::auth::PermissionScope;
use crate::handlers::Domain;

#[derive(Debug, Clone, Copy)]
pub struct Command {
    pub(crate) name: &'static str,
    pub(crate) domain: Domain,
    pub(crate) read_only: bool,
}

impl Command {
    pub fn name(self) -> &'static str {
        self.name
    }
    pub fn domain(self) -> Domain {
        self.domain
    }
    /// Deliberately exhaustive. New hub commands (including Git defaults,
    /// project settings and daily chats) never become node commands implicitly.
    pub fn host_files(self) -> bool {
        matches!(
            self.name,
            "remote-directory:list"
                | "remote-files:search"
                | "remote-file:read"
                | "remote-file:write"
                | "remote-git:inspect"
                | "remote-git-diff:read"
                | "remote-git:branches"
                | "remote-git:stage"
                | "remote-git:discard"
                | "remote-git:commit"
                | "remote-git:checkout"
                | "remote-git-commit:read"
        )
    }

    pub fn host_agent(self) -> bool {
        matches!(
            self.name,
            "mobile:inbox"
                | "mobile:agent-history"
                | "mobile:inbox-action"
                | "mobile:session-title-set"
                | "mobile:session-start"
                | "mobile:session-resume"
                | "mobile:session-chat"
                | "mobile:session-chat-send"
                | "mobile:session-chat-prompt"
                | "mobile:session-chat-answer"
                | "mobile:approvals"
                | "mobile:approval-resolve"
                | "mobile:session-approval"
                | "mobile:session-approval-decide"
                | "remote-chat:list"
                | "remote-chat:models"
                | "remote-chat:snapshot"
                | "remote-chat:create"
                | "remote-chat:send"
                | "remote-chat:answer"
                | "remote-chat:stop"
                | "remote-chat:options"
                | "remote-chat:rename"
                | "remote-chat:archive"
                | "remote-chat:delete"
                | "remote-chat:recover"
                | "remote-chat:runtime-settings"
                | "remote-chat:import"
        )
    }

    pub fn is_read(self) -> bool {
        self.read_only
    }
}

pub const DESKTOP_ONLY_CHANNELS: &[&str] = &[
    "runtime-profile:get",
    "ssh-config:read",
    "clipboard:read-image",
    "session:start",
    "session:stage-image",
    "local-directory:pick",
    "sidebar-projects:get",
    "sidebar-projects:save",
    "session:directories",
    "terminal-chat:read",
    "terminal-chat:send",
    "terminal-chat:prompt",
    "terminal-chat:answer",
    "terminal-chat:interrupt",
    "terminal-chat:image",
    "terminal:open",
    "terminal:subscribe",
    "terminal:unsubscribe",
    "terminal:ready",
    "terminal:history-page",
    "terminal:close",
    "terminal:park",
    "terminal:restore",
    "dialog:show-open-dialog",
    "shell:open-external",
    "credentials:list",
    "settings:update",
];

const DESKTOP_ONLY_PREFIXES: &[&str] = &[
    "app-settings:",
    "settings:",
    "dialog:",
    "shell:",
    "clipboard:",
    "credentials:",
    "terminal:",
    "terminal-chat:",
    "terminal-settings:",
    "structured-chat:",
    "git-action:",
    "session-search:",
    "worktree:",
    "worktree-cleanup:",
    "stats:",
    "rate-limit:",
];

macro_rules! mobile_commands {
    ($($domain:ident { $($name:literal => $read:literal),* $(,)? })*) => {
        const COMMANDS: &[Command] = &[
            $($(Command { name: $name, domain: Domain::$domain, read_only: $read },)*)*
        ];
    };
}

mobile_commands! {
    Approvals {
        "mobile:approval-resolve" => false,
        "mobile:approvals" => true,
        "mobile:session-approval" => true,
        "mobile:session-approval-decide" => false,
        "mobile:session-chat-answer" => false,
        "mobile:session-chat-prompt" => true,
    }
    Artifacts {
        "mobile:artifacts-list" => true,
        "mobile:notes-delete" => false,
        "mobile:notes-list" => true,
        "mobile:notes-save" => false,
    }
    Autopilot {
        "mobile:autopilot-approval" => false,
        "mobile:autopilot-decision" => false,
        "mobile:autopilot-run-action" => false,
        "mobile:autopilot-summary" => true,
    }
    Bots {
        "mobile:bot-access-decide" => false,
        "mobile:bot-access-requests" => true,
        "mobile:bot-activity" => true,
        "mobile:bot-answer-choice" => false,
        "mobile:bot-answer-question" => false,
        "mobile:bot-chat-connectors" => true,
        "mobile:bot-chat-tree" => true,
        "mobile:bot-computer" => true,
        "mobile:bot-computer-set" => false,
        "mobile:bot-control-get" => true,
        "mobile:bot-control-save" => false,
        "mobile:bot-connectors" => true,
        "mobile:bot-conversation-delete" => false,
        "mobile:bot-conversation-rename" => false,
        "mobile:bot-create" => false,
        "mobile:bot-delete" => false,
        "mobile:bot-execution-action" => false,
        "mobile:bot-group-approvals" => true,
        "mobile:bot-group-members" => false,
        "mobile:bot-group-new-thread" => false,
        "mobile:bot-group-stop" => false,
        "mobile:bot-handoff-retry" => false,
        "mobile:bot-image" => true,
        "mobile:bot-image-save" => false,
        "mobile:bot-item" => true,
        "mobile:bot-item-comment" => false,
        "mobile:bot-item-seen" => false,
        "mobile:bot-item-snooze" => false,
        "mobile:bot-item-status" => false,
        "mobile:bot-items" => true,
        "mobile:bot-journal" => true,
        "mobile:bot-link-session" => false,
        "mobile:bot-link-tasks" => false,
        "mobile:bot-memory" => true,
        "mobile:bot-memory-delete" => false,
        "mobile:bot-memory-history" => true,
        "mobile:bot-memory-history-undo" => false,
        "mobile:bot-memory-move" => false,
        "mobile:bot-memory-save" => false,
        "mobile:bot-memory-undo" => false,
        "mobile:bot-messages" => true,
        "mobile:bot-model-options" => true,
        "mobile:bot-needs-you" => true,
        "mobile:bot-options" => false,
        "mobile:bot-pause-all" => false,
        "mobile:bot-repo-rule-run" => false,
        "mobile:bot-repo-rule-toggle" => false,
        "mobile:bot-repo-rules" => true,
        "mobile:bot-schedule-delete" => false,
        "mobile:bot-schedule-list" => true,
        "mobile:bot-schedule-run" => false,
        "mobile:bot-schedule-save" => false,
        "mobile:bot-send" => false,
        "mobile:bot-sharing" => true,
        "mobile:bot-skill" => true,
        "mobile:bot-skill-delete" => false,
        "mobile:bot-skill-save" => false,
        "mobile:bot-skills" => true,
        "mobile:bot-snapshot" => true,
        "mobile:bot-soul" => true,
        "mobile:bot-soul-save" => false,
        "mobile:bot-thread-review" => false,
        "mobile:bot-threads" => true,
        "mobile:bot-unlink-session" => false,
        "mobile:bot-unlink-thread" => false,
        "mobile:bot-up-next" => true,
        "mobile:bot-update" => false,
        "mobile:bot-webhook-calls" => true,
        "mobile:bot-work-offer" => false,
    }
    Checkpoints {
        "mobile:checkpoint-create" => false,
        "mobile:checkpoint-diff" => false,
        "mobile:checkpoint-list" => true,
        "mobile:checkpoint-restore" => false,
    }
    Discussions {
        "mobile:discussion-cancel" => false,
        "mobile:discussion-create" => false,
        "mobile:discussion-create-project" => false,
        "mobile:discussion-options" => true,
        "mobile:discussion-queue" => true,
        "mobile:discussion-queue-add" => false,
        "mobile:discussion-queue-update" => false,
        "mobile:discussion-send" => false,
        "mobile:discussion-status" => true,
        "mobile:discussion-summary" => false,
        "mobile:voice-library" => true,
        "mobile:voice-runtime-status" => true,
        "voice:cancel" => false,
        "voice:codex-models" => true,
        "voice:config" => true,
        "voice:create" => false,
        "voice:delete" => false,
        "voice:list" => true,
        "voice:refresh-context" => false,
        "voice:set-provider" => false,
        "voice:set-voice" => false,
    }
    Environment {
        "mobile:cli-status" => true,
        "mobile:cli-update" => false,
        "mobile:diagnostics" => true,
        "mobile:env-doctor" => true,
    }
    FileSearch {
        "remote-files:search" => true,
    }
    Files {
        "remote-entry:delete" => false,
        "remote-file:read" => true,
        "remote-file:write" => false,
    }
    Git {
        "mobile:git-defaults-get" => true,
        "mobile:git-defaults-save" => false,
        "mobile:pr-mr-list" => true,
        "mobile:pr-watch-list" => true,
        "mobile:pr-watch-remove" => false,
        "mobile:pr-watch-upsert" => false,
        "remote-git-commit:read" => true,
        "remote-git-diff:read" => true,
        "remote-git:branches" => true,
        "remote-git:checkout" => false,
        "remote-git:commit" => false,
        "remote-git:create-pr" => false,
        "remote-git:discard" => false,
        "remote-git:inspect" => true,
        "remote-git:issues" => true,
        "remote-git:pr-comments" => true,
        "remote-git:pr-list" => true,
        "remote-git:pr-merge" => false,
        "remote-git:push" => false,
        "remote-git:stage" => false,
        "remote-git:worktree-create" => false,
        "remote-git:worktree-remove" => false,
        "remote-git:worktrees" => true,
    }
    GlobalSearch {
        "mobile:global-search" => true,
    }
    Handoff {
        "mobile:issue-thread-launch" => false,
        "mobile:session-handoff" => false,
        "mobile:thread-summary" => true,
    }
    Knowledge {
        "mobile:knowledge-entry" => true,
        "mobile:knowledge-generate-report" => false,
        "mobile:knowledge-list" => true,
        "mobile:knowledge-pending" => true,
        "mobile:knowledge-review" => false,
        "mobile:knowledge-search" => true,
        "mobile:knowledge-status" => true,
        "mobile:pr-distill" => false,
    }
    Plugins {
        "mobile:plugin-restart-worker" => false,
        "mobile:plugin-toggle" => false,
        "mobile:plugins-list" => true,
    }
    Preview {
        "remote-preview:ports" => true,
    }
    Projects {
        "mobile:project-directories" => true,
        "mobile:project-scripts" => true,
        "remote-directory:list" => true,
    }
    Sessions {
        "cloud-projects:delete" => false,
        "cloud-projects:list" => true,
        "cloud-projects:save" => false,
        "daily-chat:answer" => false,
        "daily-chat:create-and-send" => false,
        "daily-chat:delete" => false,
        "daily-chat:list" => true,
        "daily-chat:mark-read" => false,
        "daily-chat:models" => true,
        "daily-chat:pin" => false,
        "daily-chat:promote-execute" => false,
        "daily-chat:promote-preview" => true,
        "daily-chat:recover" => false,
        "daily-chat:rename" => false,
        "daily-chat:send" => false,
        "daily-chat:snapshot" => true,
        "daily-chat:stop" => false,
        "mobile:agent-history" => true,
        "mobile:session-chat" => true,
        "mobile:session-chat-send" => false,
        "mobile:session-chat-interrupt" => false,
        "mobile:session-fork" => false,
        "mobile:session-image-thumb" => true,
        "mobile:session-resume" => false,
        "mobile:session-start" => false,
        "mobile:session-title-set" => false,
        "mobile:session-upload-directory" => false,
        "remote-chat:list" => true,
        "remote-chat:models" => true,
        "remote-chat:snapshot" => true,
        "remote-chat:create" => false,
        "remote-chat:send" => false,
        "remote-chat:answer" => false,
        "remote-chat:stop" => false,
        "remote-chat:options" => false,
        "remote-chat:rename" => false,
        "remote-chat:archive" => false,
        "remote-chat:delete" => false,
        "remote-chat:recover" => false,
        "remote-chat:runtime-settings" => false,
        "remote-chat:import" => false,
        "session:create" => false,
        "session:delete" => false,
        "session:move" => false,
        "tmux:capture-history" => true,
        "tmux:create" => false,
        "tmux:list" => true,
    }
    Settings {
        "mobile:agent-defaults-get" => true,
        "mobile:agent-defaults-save" => false,
        "mobile:ai-settings-get" => true,
        "mobile:ai-summary-settings-save" => false,
        "mobile:claude-usage-polling-set" => false,
        "mobile:hibernation-policy-save" => false,
        "mobile:notification-prefs-get" => true,
        "mobile:notification-prefs-save" => false,
        "mobile:plugin-model-catalog" => true,
        "mobile:plugin-model-save" => false,
        "mobile:runtime-controls-get" => true,
    }
    Trackers {
        "mobile:tracker-items" => true,
        "mobile:tracker-sources" => true,
    }
    Usage {
        "mobile:account-failover-set" => false,
        "mobile:account-switch" => false,
        "mobile:usage" => true,
        "mobile:usage-stats" => true,
    }
    Workspace {
        "host:connect" => false,
        "host:disconnect" => false,
        "host:move" => false,
        "host:remove" => false,
        "host:save" => false,
        "host:sync" => false,
        "mobile:activity-preview" => true,
        "mobile:cloud-vm-action" => false,
        "mobile:inbox" => true,
        "mobile:inbox-action" => false,
        "mobile:mcp-list" => true,
        "mobile:secret-cancel" => false,
        "mobile:secret-requests" => true,
        "mobile:secret-submit" => false,
        "mobile:task-create" => false,
        "mobile:task-edit" => false,
        "mobile:task-read" => true,
        "mobile:uplink-space-pair" => false,
        "mobile:uplink-space-poll" => false,
        "mobile:uplink-space-status" => true,
        "mobile:worktree-cleanup-delete" => false,
        "mobile:worktree-cleanup-scan" => true,
        "remote-mcp:list" => true,
        "remote-mcp:toggle" => false,
        "stage:create" => false,
        "stage:delete" => false,
        "stage:move" => false,
        "stage:rename" => false,
        "task:create" => false,
        "task:delete" => false,
        "task:link-session" => false,
        "task:move" => false,
        "task:update" => false,
    }
}

pub fn lookup(name: &str) -> CoreResult<Command> {
    if DESKTOP_ONLY_CHANNELS.contains(&name)
        || DESKTOP_ONLY_PREFIXES
            .iter()
            .any(|prefix| name.starts_with(prefix))
    {
        return Err(CoreError::forbidden("desktop-only channel"));
    }
    COMMANDS
        .iter()
        .find(|command| command.name == name)
        .copied()
        .ok_or_else(|| CoreError::not_found("unsupported mobile command"))
}

pub fn authorize(scope: &PermissionScope, command: Command) -> CoreResult<()> {
    if scope.read_only() && !command.read_only {
        return Err(CoreError::forbidden("device is read-only"));
    }
    if scope.projects().is_some() && !supports_project_scope(command) {
        return Err(CoreError::forbidden(
            "command is outside the device project scope",
        ));
    }
    Ok(())
}

pub fn commands() -> impl Iterator<Item = Command> {
    COMMANDS.iter().copied()
}

pub(crate) fn supports_project_scope(command: Command) -> bool {
    matches!(
        command.name,
        "mobile:session-chat"
            | "mobile:session-chat-prompt"
            | "mobile:session-approval"
            | "tmux:capture-history"
            | "mobile:artifacts-list"
            | "remote-file:read"
            | "remote-directory:list"
            | "mobile:task-read"
            | "mobile:task-edit"
            | "mobile:task-create"
    )
}

pub(crate) fn global_write(scope: &PermissionScope) -> CoreResult<()> {
    if scope.read_only() {
        return Err(CoreError::forbidden("device is read-only"));
    }
    if scope.projects().is_some() {
        return Err(CoreError::forbidden(
            "operation is outside the device project scope",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use elo_protocol::error::ErrorCode;

    use super::{PermissionScope, authorize, lookup};

    #[test]
    fn remote_chat_is_explicit_and_desktop_chat_stays_private() {
        let methods = [
            "list",
            "models",
            "snapshot",
            "create",
            "send",
            "answer",
            "stop",
            "options",
            "rename",
            "archive",
            "delete",
            "recover",
            "runtime-settings",
            "import",
        ];
        assert_eq!(
            super::commands()
                .filter(|cmd| cmd.name().starts_with("remote-chat:"))
                .count(),
            methods.len()
        );
        for method in methods {
            let cmd = lookup(&format!("remote-chat:{method}")).unwrap();
            let read = matches!(method, "list" | "models" | "snapshot");
            assert!(cmd.host_agent());
            assert_eq!(cmd.is_read(), read);
            assert_eq!(authorize(&PermissionScope::ReadOnly, cmd).is_ok(), read);
            authorize(&PermissionScope::FullControl, cmd).unwrap();
            assert_eq!(
                lookup(&format!("structured-chat:{method}"))
                    .unwrap_err()
                    .code,
                ErrorCode::Forbidden
            );
        }
        for name in [
            "remote-chat:host",
            "remote-chat:subscribe",
            "remote-chat:ping",
        ] {
            assert_eq!(lookup(name).unwrap_err().code, ErrorCode::NotFound);
        }
    }

    #[test]
    fn secret_and_parity_reads_allow_read_only_devices() {
        for name in [
            "mobile:secret-requests",
            "mobile:pr-watch-list",
            "mobile:runtime-controls-get",
        ] {
            let command = lookup(name).unwrap_or_else(|error| panic!("{name}: {error}"));
            assert!(command.is_read(), "{name}");
            authorize(&PermissionScope::ReadOnly, command)
                .unwrap_or_else(|error| panic!("{name}: {error}"));
        }
    }

    #[test]
    fn secret_and_parity_writes_require_full_control() {
        for name in [
            "mobile:session-start",
            "mobile:session-title-set",
            "mobile:inbox-action",
            "mobile:secret-submit",
            "mobile:secret-cancel",
            "mobile:account-failover-set",
            "mobile:hibernation-policy-save",
            "mobile:cloud-vm-action",
            "mobile:pr-watch-upsert",
            "mobile:pr-watch-remove",
            "mobile:pr-distill",
        ] {
            let command = lookup(name).unwrap_or_else(|error| panic!("{name}: {error}"));
            assert!(!command.is_read(), "{name}");
            let error = authorize(&PermissionScope::ReadOnly, command).expect_err(name);
            assert_eq!(error.code, ErrorCode::Forbidden, "{name}");
            authorize(&PermissionScope::FullControl, command)
                .unwrap_or_else(|error| panic!("{name}: {error}"));
        }
    }
}
