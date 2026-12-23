use std::path::Path;

use elo_bots::{
    auto_mode::{AUTO_CONSECUTIVE_LIMIT, AutoDecision, AutoMode},
    choice_request::{ChoiceAnswer, explicit_choice_request},
    policy::{
        ApprovalLevel, LeadLevel, Permission, evaluate_permission, lead_may_approve,
        lead_may_dispatch,
    },
    prompt_language::{Language, system_prompt, task_prompt},
    queue::{BotMessageQueue, EnqueueMessage, Priority, QueueLane},
    read_only::{argv_is_read_only, command_is_read_only, read_only_tool_verdict},
    risk::{Risk, classify_risk},
    routing::{
        ActiveExecution, AvailableAgent, DeliveryMode, HandoffTrace, Member, MessageRoute,
        RouteMessage, distribute, mentioned_bots, route_group_reply, route_incoming,
    },
    state_machine::{
        ExecutionMode, ExecutionState, WaitReason, can_transition, validate_transition,
    },
};
use serde_json::json;

#[test]
fn transition_matrix_matches_the_legacy_phases() {
    use ExecutionState::*;
    let cases: &[(ExecutionState, &[ExecutionState])] = &[
        (
            Queued,
            &[Understanding, Running, WaitingUser, Failed, Cancelled],
        ),
        (
            Understanding,
            &[
                WaitingUser,
                WaitingApproval,
                Reconnecting,
                Failed,
                Cancelled,
            ],
        ),
        (
            WaitingUser,
            &[
                Queued,
                Running,
                Understanding,
                WaitingUser,
                Verifying,
                Failed,
                Cancelled,
            ],
        ),
        (
            Running,
            &[
                WaitingApproval,
                WaitingUser,
                Reconnecting,
                Verifying,
                Done,
                Failed,
                Cancelled,
            ],
        ),
        (
            WaitingApproval,
            &[Running, Understanding, Reconnecting, Failed, Cancelled],
        ),
        (
            Reconnecting,
            &[
                Running,
                Understanding,
                WaitingApproval,
                Verifying,
                Failed,
                Cancelled,
            ],
        ),
        (
            Verifying,
            &[Done, Running, WaitingUser, Reconnecting, Failed, Cancelled],
        ),
        (Done, &[]),
        (Failed, &[]),
        (Cancelled, &[]),
    ];
    for (from, allowed) in cases {
        for (to, _) in cases {
            assert_eq!(
                can_transition(*from, *to),
                allowed.contains(to),
                "{from:?} → {to:?}"
            );
        }
    }
    assert!(validate_transition(Running, Done, ExecutionMode::Supervised, None).is_err());
    assert!(validate_transition(Running, Done, ExecutionMode::Chat, None).is_ok());
    assert!(validate_transition(Running, WaitingUser, ExecutionMode::Chat, None).is_err());
    assert!(
        validate_transition(
            Running,
            WaitingUser,
            ExecutionMode::Chat,
            Some(WaitReason::Pause)
        )
        .is_ok()
    );
    assert_eq!(serde_json::to_value(WaitReason::Pause).unwrap(), "paused");
    assert_eq!(
        serde_json::from_value::<ExecutionState>(json!("completed")).unwrap(),
        Done
    );
}

#[test]
fn queue_preserves_lane_order_and_reserves_concurrency() {
    let queue = BotMessageQueue::new(2, 8).unwrap();
    let add = |room: &str, bot: &str, text: &str, priority, key: Option<&str>| {
        queue
            .enqueue(EnqueueMessage {
                lane: QueueLane {
                    conversation_id: room.into(),
                    bot_id: bot.into(),
                },
                text: text.into(),
                priority,
                coalesce_key: key.map(str::to_owned),
            })
            .unwrap()
    };
    let first = add("room1", "a", "first", Priority::Normal, None);
    let draft = add("room1", "a", "draft", Priority::Urgent, Some("edit"));
    let coalesced = add("room1", "a", "updated", Priority::Urgent, Some("edit"));
    assert_eq!(draft.id, coalesced.id);
    let urgent = add("room1", "b", "someone else", Priority::Urgent, None);
    let cancelled = add("room2", "a", "cancelled", Priority::Background, None);
    assert!(queue.cancel(&cancelled.id).unwrap());
    assert!(!queue.cancel(&cancelled.id).unwrap());
    assert_eq!(queue.claim_next().unwrap().unwrap().id, urgent.id);
    assert_eq!(queue.claim_next().unwrap().unwrap().id, first.id);
    assert!(queue.cancel(&first.id).is_err());
    assert!(queue.claim_next().unwrap().is_none());
    assert!(queue.finish(&urgent.id).unwrap());
    assert!(queue.claim_next().unwrap().is_none());
    assert!(queue.finish(&first.id).unwrap());
    assert_eq!(queue.claim_next().unwrap().unwrap().message.text, "updated");
}

#[test]
fn group_routes_longest_names_and_blocks_cycles() {
    let members = [
        ("a", "Reviewer"),
        ("b", "Reviewer Two"),
        ("c", "部署"),
        ("d", "Verifier"),
        ("e", "Writer"),
        ("f", "Planner"),
    ]
    .map(|(id, name)| Member {
        id: id.into(),
        name: name.into(),
    });
    let text = "@Reviewer Two then @部署 and @Reviewer. reviewer@example.org \n> @Verifier";
    assert_eq!(
        mentioned_bots(text, &members)
            .iter()
            .map(|member| member.id.as_str())
            .collect::<Vec<_>>(),
        ["b", "c", "a"]
    );
    let trace = HandoffTrace::start("room", "source", "a");
    let targets = route_group_reply(
        &trace,
        "room",
        "a",
        "@Reviewer @Reviewer Two @Reviewer Two",
        &members,
    );
    assert_eq!(targets.len(), 1);
    let chain = &targets[0].1;
    assert_eq!(chain.hop, 1);
    assert!(chain.advance("room", "b", "a").is_none());
    assert!(chain.advance("other", "b", "c").is_none());
    assert!(chain.advance("room", "c", "d").is_none());
    let chain = chain
        .advance("room", "b", "c")
        .unwrap()
        .advance("room", "c", "d")
        .unwrap()
        .advance("room", "d", "e")
        .unwrap();
    assert!(chain.advance("room", "e", "f").is_none());
    assert_eq!(
        distribute([1, 2, 3], &["a".into(), "b".into()]),
        [(1, "a"), (2, "b"), (3, "a")]
    );
}

#[test]
fn message_router_preserves_button_only_choices_and_parallel_capability() {
    let mut active = [ActiveExecution {
        id: "run".into(),
        agent: "codex".into(),
        state: ExecutionState::WaitingUser,
        waiting_for: Some(WaitReason::Choice),
    }];
    let agents = [AvailableAgent {
        id: "claude".into(),
        available: true,
        enforces_read_only: true,
    }];
    let route = |text: &str, delivery_mode, active_executions: &[ActiveExecution]| {
        route_incoming(RouteMessage {
            text,
            delivery_mode,
            target_agent_id: None,
            reply_to_execution_id: Some("run"),
            active_executions,
            available_agents: &agents,
            language: Language::English,
        })
    };
    assert!(matches!(
        route("1", None, &active),
        MessageRoute::Queue { .. }
    ));
    active[0].waiting_for = Some(WaitReason::Question);
    assert!(matches!(
        route("answer", None, &active),
        MessageRoute::ReplyInteraction { .. }
    ));
    active[0].state = ExecutionState::Running;
    assert!(matches!(
        route("Ask Claude to review the patch too", None, &active),
        MessageRoute::ParallelDelegate {
            read_only: true,
            ..
        }
    ));
    assert!(matches!(
        route("revision", Some(DeliveryMode::Steer), &active),
        MessageRoute::Steer { .. }
    ));
}

#[test]
fn risk_and_read_only_rules_distinguish_operations_from_literal_data() {
    assert_eq!(
        classify_risk("if git push; then echo done; fi", "/project"),
        Risk::HardFloor
    );
    assert!(!command_is_read_only("gh pr view 4 --web"));
    assert!(!command_is_read_only("ls README.md"));
    assert_eq!(
        evaluate_permission(
            ApprovalLevel::Readonly,
            &AutoMode::default(),
            "Write",
            &json!({}),
            Path::new("."),
            Some("ls")
        ),
        Permission::Deny
    );
    assert_eq!(classify_risk("git push", "/project"), Risk::HardFloor);
    assert_eq!(
        classify_risk("git -C /project merge main", "/project"),
        Risk::HardFloor
    );
    assert_eq!(
        classify_risk("env bash -lc 'kubectl get pods'", "/project"),
        Risk::HardFloor
    );
    assert_eq!(
        classify_risk("gh api -X PUT repos/a/b/pulls/4/merge", "/project"),
        Risk::HardFloor
    );
    assert_eq!(
        classify_risk("git branch -rD old", "/project"),
        Risk::HardFloor
    );
    assert_eq!(classify_risk("git fetch", "/project"), Risk::High);
    assert_eq!(classify_risk("echo 'git push'", "/project"), Risk::Low);
    assert_eq!(classify_risk("cat ../outside", "/project"), Risk::High);
    for command in [
        "git status --short",
        "rg 'show | here' src | head -n 4",
        "git show HEAD",
        "find . -name '*.rs'",
        "sed -n '1,5p' README.md",
        "gh api -X GET repos/a/b -f sort=updated",
    ] {
        assert!(command_is_read_only(command), "{command}");
    }
    for command in [
        "git config alias.test 'status'",
        "git diff --output=report",
        "git grep -O vim x",
        "rg --pre=tool content",
        "sed -n '1w out' read",
        "find . -delete",
        "sort -o sorted",
        "ls && cat file",
        "echo $(id)",
        "cat file > out",
        "gh api -F name=value resource",
        "gh api -X GET graphql",
        "./ls",
        "docker compose up",
    ] {
        assert!(!command_is_read_only(command), "{command}");
    }
    assert!(argv_is_read_only(&["git.exe", "status"]));
    assert!(
        !read_only_tool_verdict(
            "Bash",
            &json!({"command":"ls","run_in_background":true}),
            Language::English
        )
        .allowed
    );
    assert!(!read_only_tool_verdict("mcp__unknown__write", &json!({}), Language::English).allowed);
    assert!(lead_may_dispatch(LeadLevel::Auto));
    assert!(!lead_may_approve(LeadLevel::Full, Risk::HardFloor));
    assert!(!lead_may_approve(LeadLevel::Auto, Risk::High));
    assert_eq!(
        evaluate_permission(
            ApprovalLevel::Full,
            &AutoMode::default(),
            "Bash",
            &json!({"command":"git push"}),
            Path::new("."),
            None
        ),
        Permission::AskUser
    );
}

#[test]
fn auto_mode_uses_path_boundaries_and_refusal_limits() {
    let cwd = tempfile::tempdir().unwrap();
    let mut auto = AutoMode::default();
    assert_eq!(
        auto.decide("Read", &json!({"path":"safe"}), cwd.path(), None),
        AutoDecision::Allow
    );
    assert_eq!(
        auto.decide("Read", &json!({"path":"../../secret"}), cwd.path(), None),
        AutoDecision::AskUser
    );
    assert_eq!(
        auto.decide("Edit", &json!({"path":".git/config"}), cwd.path(), None),
        AutoDecision::Classify
    );
    assert_eq!(
        auto.decide("Edit", &json!({"path":"new.txt"}), cwd.path(), None),
        AutoDecision::Allow
    );
    assert_eq!(
        auto.decide("Bash", &json!({}), cwd.path(), Some("gh pr view 5")),
        AutoDecision::Classify
    );
    for _ in 0..AUTO_CONSECUTIVE_LIMIT {
        auto.record_classifier_result(false);
    }
    assert_eq!(
        auto.decide("Bash", &json!({}), cwd.path(), Some("ls")),
        AutoDecision::AskUser
    );
    auto.user_resumed();
    assert_eq!(
        auto.decide("Bash", &json!({}), cwd.path(), Some("ls")),
        AutoDecision::Allow
    );
}

#[test]
fn prompt_language_and_choice_cards_follow_configuration() {
    let english = system_prompt(Language::English, "reviewer", true)
        + &task_prompt(Language::English, "Read README", &["ls".into()]);
    assert!(english.contains("Respond in English."));
    assert!(english.is_ascii());
    let chinese = system_prompt(Language::SimplifiedChinese, "reviewer", true)
        + &task_prompt(Language::SimplifiedChinese, "Read README", &["ls".into()]);
    assert!(chinese.contains("请使用简体中文回答"));
    assert!(chinese.contains("验收检查"));
    let choice = explicit_choice_request(
        "Please choose one:\n1. First: extra\n2. Second",
        "q",
        Language::English,
    )
    .unwrap();
    assert_eq!(choice.options[0].description.as_deref(), Some("extra"));
    assert!(
        choice
            .validate_answer(&ChoiceAnswer {
                selected: vec!["Second".into()],
                other: None
            })
            .is_ok()
    );
    assert!(
        choice
            .validate_answer(&ChoiceAnswer {
                selected: vec!["bogus".into()],
                other: None
            })
            .is_err()
    );
    assert!(
        choice
            .validate_answer(&ChoiceAnswer {
                selected: vec!["First".into(), "Second".into()],
                other: None
            })
            .is_err()
    );
    assert!(
        explicit_choice_request(
            "请多选：\nA. 测试\nB. 检查",
            "q",
            Language::SimplifiedChinese
        )
        .unwrap()
        .multi_select
    );
    assert!(
        explicit_choice_request("Results:\n1. Passed\n2. Failed", "q", Language::English).is_none()
    );
    assert!(
        explicit_choice_request(
            "> Please choose:\n> 1. First\n> 2. Second",
            "q",
            Language::English
        )
        .is_none()
    );
}
