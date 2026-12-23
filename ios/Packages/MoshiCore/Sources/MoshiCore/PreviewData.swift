import Foundation

public enum PreviewData {
    public static func workspace(now: Date = .now) -> WorkspaceSnapshot {
        let hosts = [
            Host(id: "mac", name: "MacBook Pro", address: "macbook.tailnet", username: "user", port: 22, online: true),
            Host(id: "aurora", name: "Aurora Dev", address: "aurora.tailnet", username: "dev", port: 22, online: true),
            Host(id: "build", name: "构建机", address: "build.tailnet", username: "builder", port: 22, online: true),
            Host(id: "win", name: "Win Dev", address: "win-dev.tailnet", username: "dev", port: 22, online: false)
        ]
        let stages = [("plan", "计划"), ("design", "设计"), ("develop", "开发"), ("verify", "验证"), ("human_review", "人工审核"), ("done", "完成")].map { BoardStage(id: $0.0, title: $0.1) }
        let sessions = [
            TerminalSession(id: "cb-pr", hostID: "aurora", name: "aurora-pr", kind: .tmux, directory: "~/aurora", state: "waiting"),
            TerminalSession(id: "cb-vector", hostID: "aurora", name: "vector-test", kind: .tmux, directory: "~/aurora", state: "ready"),
            TerminalSession(id: "mac-core", hostID: "mac", name: "moshi-core", kind: .tmux, directory: "~/moshi", state: "idle"),
            TerminalSession(id: "build-package", hostID: "build", name: "package-check", kind: .tmux, directory: "~/build", state: "working"),
            TerminalSession(id: "win-test", hostID: "win", name: "bot-storage", kind: .tmux, directory: "~")
        ]
        func task(_ id: String, _ title: String, _ stage: String, _ session: String, _ bot: String, _ minutes: Double, _ note: String, attention: Bool = false) -> WorkTask {
            WorkTask(id: id, title: title, stageID: stage, sessionID: session, assistant: bot, updatedAt: now.addingTimeInterval(-minutes * 60), note: note, needsAttention: attention)
        }
        let tasks = [
            task("p1", "规划 iOS 与 Mac 的配对流程", "plan", "mac-core", "产品助手", 180, "补充断线后的恢复体验"),
            task("p2", "整理移动端通知范围", "plan", "mac-core", "产品助手", 1440, "区分审批、问题和完成通知"),
            task("d1", "确认 Task 模式的信息层级", "design", "mac-core", "产品助手", 2, "讨论列表切换与聚焦"),
            task("dev1", "完善 ELO 任务关联", "develop", "cb-pr", "代码助手", 60, "执行会话已关联到 Task"),
            task("dev2", "实现手机访问接口", "develop", "mac-core", "代码助手", 120, "梳理 Mac 服务接口"),
            task("dev3", "增加断线自动恢复", "develop", "build-package", "代码助手", 1440, "唤醒后重新同步状态"),
            task("v1", "检查 Aurora PR 的测试结果", "verify", "cb-pr", "代码助手", 8, "等待批准后继续执行", attention: true),
            task("v2", "核对打包后的运行依赖", "verify", "build-package", "测试助手", 21, "当前 7 / 9 项通过"),
            task("v3", "验证关闭窗口后 Core 继续运行", "verify", "mac-core", "测试助手", 60, "需要再次真机复测"),
            task("r1", "批准 Aurora 分支推送", "human_review", "cb-vector", "代码助手", 120, "等待本人确认", attention: true),
            task("done1", "完成 Bot 对话本地持久化", "done", "win-test", "代码助手", 1440, "构建与测试均已通过"),
            task("done2", "恢复 Mac 端窗口生命周期", "done", "mac-core", "代码助手", 2880, "已完成")
        ]
        let bots = [
            Bot(id: "code", name: "代码助手", symbol: "sparkles", responsibility: "检查代码与推进开发任务", runHostID: "aurora", hostIDs: ["aurora", "build"]),
            Bot(id: "product", name: "产品助手", symbol: "square.stack.3d.up", responsibility: "整理需求与产品设计", runHostID: "mac", hostIDs: ["mac"])
        ]
        let messages = [
            ChatMessage(id: "welcome-code", botID: "code", author: .bot, text: "Aurora 验证正在等待你的批准。", createdAt: now.addingTimeInterval(-480)),
            ChatMessage(id: "welcome-product", botID: "product", author: .bot, text: "iOS 配对流程还有 1 个问题待确认。", createdAt: now.addingTimeInterval(-3600))
        ]
        return WorkspaceSnapshot(hosts: hosts, stages: stages, tasks: tasks, sessions: sessions, bots: bots, messages: messages)
    }
}
