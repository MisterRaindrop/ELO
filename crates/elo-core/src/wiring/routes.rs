//! Route allowlists for domain modules that do not export them.

use elo_core_runtime::router::MethodRoute;
use elo_protocol::rpc::WindowCapability::{MainWindow, Mobile};

pub(super) fn knowledge() -> impl Iterator<Item = MethodRoute> {
    // Knowledge's panel shortcut accepts both namespace delimiters as well
    // as the three explicit panel, command, and trusted MCP entry points.
    const METHODS: &[&str] = &[
        "panel.request",
        "panelRequest",
        "command.invoke",
        "invokeCommand",
        "mcp.invoke",
        "callMcpTool",
        "dashboard",
        "overview",
        "feed",
        "sessions.list",
        "session.get",
        "knowledge.list",
        "knowledge.get",
        "pending.list",
        "pending.get",
        "documents.list",
        "document.get",
        "search",
        "draftRules.get",
        "raw.status",
        "repo.recentCommits",
        "collect.now",
        "summaries.backfill",
        "skills.discover",
        "pending.approveBatch",
        "pending.rejectBatch",
        "report.generate",
        "repo.retryPush",
        "jobs.list",
        "pending.approve",
        "pending.reject",
        "pending.update",
        "document.delete",
        "draftRules.set",
        "skill.fromSession",
        "experience.fromSession",
    ];
    METHODS
        .iter()
        .flat_map(|method| {
            [
                MethodRoute::main_window(format!("knowledge.{method}")),
                MethodRoute::main_window(format!("knowledge/{method}")),
            ]
        })
        .chain(KNOWLEDGE_FLYWHEEL.iter().copied().map(|method| {
            let route = MethodRoute::main_window(method);
            // Recall reads approved lessons. Distilling adds to a queue that the plugin may own.
            if method == "knowledge.recall" {
                route.native_only()
            } else {
                route
            }
        }))
        .chain(KNOWLEDGE_APP.into_iter().map(|(method, native_only)| {
            let route = MethodRoute::main_window(method);
            if native_only {
                route.native_only()
            } else {
                route
            }
        }))
}

/// How the app hands its settings over, and how it takes the data back for the Node engine. The
/// second has to work after the domain went back to Node.
const KNOWLEDGE_APP: [(&str, bool); 2] = [
    ("knowledge.app.attach", false),
    ("knowledge.app.release", true),
];

const KNOWLEDGE_FLYWHEEL: &[&str] = &["knowledge.pr-distill", "knowledge.recall"];

pub(super) fn autopilot() -> impl Iterator<Item = MethodRoute> {
    // Mount exported desktop channels, including verification queries, for MainWindow.
    elo_autopilot::module::RPC_METHODS
        .iter()
        .copied()
        .chain([
            "autopilot:run-status",
            "autopilot:run-get",
            "autopilot:browser",
            "autopilot:browser-action",
            "autopilot:browser-screenshot",
        ])
        .flat_map(|method| {
            let suffix = method
                .strip_prefix("autopilot:")
                .expect("Autopilot namespace");
            let mut aliases = vec![
                MethodRoute::main_window(method),
                MethodRoute::main_window(format!("autopilot.{suffix}")),
            ];
            if suffix.contains('-') {
                aliases.push(MethodRoute::main_window(format!(
                    "autopilot.{}",
                    suffix.replace('-', ".")
                )));
            }
            aliases
        })
}

pub(super) fn mobile() -> impl Iterator<Item = MethodRoute> {
    ["mobile.health", "mobile.snapshot", "mobile.command"]
        .into_iter()
        .map(|method| MethodRoute::new(method, [MainWindow, Mobile]))
        .chain(
            elo_mobile::firewall::commands()
                .map(|command| command.name())
                .filter(|name| elo_mobile::firewall::lookup(name).is_ok())
                .flat_map(|name| {
                    [
                        MethodRoute::new(name, [MainWindow, Mobile]),
                        MethodRoute::new(format!("mobile.{name}"), [MainWindow, Mobile]),
                    ]
                }),
        )
}

pub(super) const WORKTREES: &[&str] = &[
    "worktrees.overview",
    "worktrees:overview",
    "worktrees.list",
    "worktrees.reuse",
    "worktrees.plan-cleanup",
    "worktrees.remove",
    "checkpoints.create",
    "checkpoints.list",
    "checkpoints.diff",
    "checkpoints.restore",
    "pr-review.attribution-repo",
    "pr-review.attribution-file",
    "pr-review.attribution-record-human",
    "pr-review.attribution-clear",
    "pr-review.guide-get",
    "pr-review.watch-list",
    "pr-review.watch-upsert",
    "pr-review.watch-remove",
];

// Internal Electron writers use these methods outside renderer IPC.
pub(super) const WORKSPACE_STATE_WRITES: &[&str] = &[
    "pr-review.attribution-record-ai",
    "pr-review.guide-save",
    "pr-review.watch-commit-poll",
];

pub(super) const CLI_UPDATE: &[&str] = &["cli-update.check", "cli-update.run"];

pub(super) const SEARCH: &[&str] = &["search.query", "search.index"];

pub(super) const USAGE: &[&str] = &["usage-stats.report"];

pub(super) const TERMINAL: &[&str] = &[
    "terminal.open",
    "terminal.ready",
    "terminal.ack",
    "terminal.write",
    "terminal.resize",
    "terminal.close",
    "terminal.snapshot",
    "terminal.reconnect",
    "terminal.stats",
    "terminal.events",
];

pub(super) const BOTS: &[&str] = &[
    "executions.dispatch",
    "executions.resume",
    "executions.approvePlan",
    "executions.answerChoice",
    "bots.routeMessage",
    "bots.snapshot",
    "bots.list",
    "bots.get",
    "bots.save",
    "bots.create",
    "bots.update",
    "bots.archive",
    "bots.remove",
    "bots.conversations.list",
    "bots.conversations.get",
    "bots.conversations.save",
    "bots.conversations.archive",
    "bots.messages.list",
    "bots.messages.append",
    "bots.sendMessage",
    "bots.queue.enqueue",
    "bots.groupHandoffs",
    "bots.queue.list",
    "bots.queue.cancel",
    "bots.queue.claim",
    "bots.queue.finish",
    "executions.list",
    "executions.get",
    "executions.create",
    "executions.submit",
    "executions.transition",
    "executions.pause",
    "executions.cancel",
    "executions.acceptVerification",
    "executions.events",
    "executions.report",
    "executions.getChoice",
    "executions.requestChoice",
    "schedules.tick",
    "schedules.list",
    "schedules.get",
    "schedules.save",
    "schedules.remove",
    "schedules.due",
    "schedules.runNow",
    "schedules.runs",
    "schedules.startRun",
    "schedules.updateRun",
    "tasks.list",
    "tasks.get",
    "tasks.create",
    "tasks.update",
    "tasks.move",
    "tasks.remove",
    "bot_skills.list",
    "bot_skills.get",
    "bot_skills.verify",
    "bot_skills.install",
    "bot_skills.update",
];

pub(super) const CONNECTORS: &[&str] = &[
    "mcp.status",
    "mcp.grant",
    "mcp.revoke",
    "mcp.request",
    "connectors.list",
    "connectors.get",
    "connectors.save",
    "connectors.remove",
    "connectors.threads.list",
    "connectors.threads.save",
    "connectors.threads.remove",
    "webhooks.list",
    "webhooks.get",
    "webhooks.save",
    "webhooks.remove",
    "repo_rules.list",
    "repo_rules.get",
    "repo_rules.save",
    "repo_rules.remove",
];

pub(super) const AGENTS: &[&str] = &[
    "agents.catalog.list",
    "agents.catalog.get",
    "agents.catalog.register",
    "agents.catalog.remove",
    "agents.catalog.load",
    "agents.thread.list",
    "agents.thread.get",
    "agents.thread.create",
    "agents.thread.rename",
    "agents.daily_chat.rename",
    "agents.thread.close",
    "agents.turn.list",
    "agents.turn.get",
    "agents.turn.start",
    "agents.turn.cancel",
    "agents.approval.list",
    "agents.approval.get",
    "agents.approval.resolve",
    "agents.daily_chat.create",
    "agents.daily_chat.list",
    "agents.daily_chat.get",
    "agents.thread.snapshot",
    "agents.daily_chat.snapshot",
    "agents.daily_chat.send",
    "agents.daily_chat.cancel",
    "agents.acp.open",
    "agents.acp.prompt",
    "agents.acp.cancel",
    "agents.acp.close",
    "agents.codex.open",
    "agents.codex.turn.start",
    "agents.codex.turn.interrupt",
    "agents.codex.close",
];

pub(super) const VOICE: &[&str] = &[
    "voice.token.create",
    "voice.settings.get",
    "voice.settings.set",
    "voice.settings.migrateLegacyToggle",
    "voice.discussion.create",
    "voice.discussion.list",
    "voice.discussion.get",
    "voice.discussion.enqueue",
    "voice.discussion.run",
    "voice.discussion.runStatus",
    "voice.discussion.cancel",
    "voice.discussion.isCallActive",
    "voice.discussion.startCall",
    "voice.discussion.endCall",
    "voice.action.propose",
    "voice.action.listProposals",
    "voice.action.approve",
    "voice.action.deny",
    "voice.action.decline",
    "voice.action.receipt",
    "voice.context.query",
    "voice.gemini.start",
    "voice.gemini.status",
    "voice.gemini.event",
    "voice.gemini.sendText",
    "voice.gemini.sendAudio",
    "voice.gemini.sendBinary",
    "voice.gemini.toolResponse",
    "voice.gemini.stop",
    "voice.gemini.close",
    "voice.runtime.status",
    "voice.runtime.start",
    "voice.runtime.stop",
    "voice.character.get",
    "voice.character.asset",
    "voice.speaker.status",
    "voice.speaker.control",
];

// Background checkpoints can follow Rust Mobile even when Worktrees stays on Node.
pub(super) const MOBILE_CHECKPOINTS: &[&str] = &[
    "mobile.checkpoints.create",
    "mobile.checkpoints.list",
    "mobile.checkpoints.diff",
    "mobile.checkpoints.restore",
];

pub(super) const DEVICES: &[&str] = &[
    "devices.list",
    "devices.screenshot",
    "devices.tap",
    "devices.swipe",
    "devices.type",
    "devices.key",
    "devices.ui-tree",
    "devices.open",
    "devices.shutdown",
    "devices.set-appearance",
    "devices.pair-wireless",
    "devices.connect-wireless",
    "devices.agent-control-get",
    "devices.agent-control-set",
];
