use elo_knowledge::{
    knowledge::{
        self, DraftRules, Entry, EntryKind, KnowledgeRepo, KnowledgeSearch, PendingEdits,
        PendingItem, PendingStore, ProposeResult,
    },
    parsers::{AgentKind, ParseContext, parse_line},
    redactor::{Redactor, RedactorOptions},
};
use serde_json::{Value, json};
use tempfile::tempdir;

#[test]
fn redaction_matches_node_hmac_markers_and_adds_phone_contacts() {
    let redact = Redactor::new(
        "golden-key",
        RedactorOptions {
            contacts: true,
            redact_always: vec!["ProjectFalcon".into()],
            redact_never: vec!["keepValue".into()],
        },
    );
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("fixtures/legacy-redaction.json")).unwrap();
    for case in cases {
        let text = case["text"].as_str().unwrap();
        let expected = case["expected"].as_str().unwrap();
        let actual = redact.redact(text);
        assert_eq!(actual, expected, "{text}");
        assert_eq!(redact.redact(&actual), actual);
    }
    let phone = "Call +86 13800138000 or (415) 555-0123";
    let masked = redact.redact(phone);
    assert_eq!(masked.matches("[已脱敏:phone:").count(), 2);
    let disabled = Redactor::new("golden-key", RedactorOptions::default());
    assert_eq!(disabled.redact(phone), phone);
}

#[test]
fn parses_claude_records_and_resumes_tool_context() {
    let mut context = ParseContext::default();
    let line = r#"{"type":"assistant","cwd":"/repo","timestamp":"2026-04-13T13:30:00.000Z","sessionId":"session","gitBranch":"main","message":{"content":[{"type":"thinking","thinking":"skip"},{"type":"text","text":"Working"},{"type":"tool_use","id":"b","name":"Bash","input":{"command":"cargo test","description":"Verify"}},{"type":"tool_use","id":"w","name":"Write","input":{"file_path":"/repo/notes.md","content":"中文"}}]}}"#;
    let parsed = parse_line(AgentKind::Claude, line, 10, &mut context);
    let meta = parsed.meta.unwrap();
    assert_eq!(meta.git_branch.as_deref(), Some("main"));
    assert_eq!(meta.cwd.as_deref(), Some("/repo"));
    assert_eq!(
        parsed
            .records
            .iter()
            .map(|item| (
                item.record.role.as_str(),
                item.part,
                item.record.source.line
            ))
            .collect::<Vec<_>>(),
        [
            ("assistant", 0, 10),
            ("tool_call", 1, 10),
            ("tool_call", 2, 10)
        ]
    );
    assert_eq!(
        parsed.records[1].record.command.as_deref(),
        Some("cargo test")
    );
    assert_eq!(parsed.writes[0].content.as_deref(), Some("中文"));
    let saved = serde_json::to_string(&context).unwrap();
    let mut context = ParseContext::restore(Some(&saved), 0);
    let line = r#"{"type":"user","toolUseResult":{"interrupted":false},"message":{"content":[{"type":"tool_result","tool_use_id":"b","content":[{"type":"text","text":"passed"},{"type":"image"}]},{"type":"text","text":"谢谢"}]}}"#;
    let parsed = parse_line(AgentKind::Claude, line, 11, &mut context);
    assert_eq!(parsed.records[0].record.text, "谢谢");
    assert_eq!(parsed.records[1].record.tool.as_deref(), Some("Bash"));
    assert_eq!(parsed.records[1].record.exit_code, Some(0));
    assert_eq!(parsed.records[1].record.text, "passed\n[图片]");
    assert_eq!(parsed.records[1].record.ts, 1776087000000);
}

#[test]
fn parses_codex_subagents_tool_variants_and_added_files() {
    let mut context = ParseContext::default();
    let sub = parse_line(
        AgentKind::Codex,
        r#"{"timestamp":"2026-04-13T13:30:00Z","type":"session_meta","payload":{"id":"child","cwd":"/repo","git":{"branch":"main","repository_url":"https://example.com/repo"},"source":{"subagent":{"thread_spawn":{"parent_thread_id":"parent"}}}}}"#,
        1,
        &mut context,
    );
    assert_eq!(
        sub.meta.unwrap().parent_session_id.as_deref(),
        Some("parent")
    );
    let skipped = parse_line(
        AgentKind::Codex,
        r#"{"type":"session_meta","payload":{"source":{"subagent":"guardian"}}}"#,
        1,
        &mut context,
    );
    assert!(skipped.meta.unwrap().skip);
    let injected = parse_line(
        AgentKind::Codex,
        r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>"}]}}"#,
        2,
        &mut context,
    );
    assert!(injected.records.is_empty());

    let shell = json!({"type":"response_item","payload":{"type":"local_shell_call","id":"shell","action":{"command":["/bin/zsh","-lc","cargo check"]}}});
    let parsed = parse_line(AgentKind::Codex, &shell.to_string(), 3, &mut context);
    assert_eq!(
        parsed.records[0].record.command.as_deref(),
        Some("cargo check")
    );

    let patch = json!({"type":"response_item","payload":{"type":"custom_tool_call","name":"apply_patch","call_id":"patch",
        "input":"*** Begin Patch\n*** Add File: notes.md\n+Emoji 🦀\n+中文\n*** Update File: README.md\n+later\n*** Delete File: old.md\n*** End Patch"}});
    let parsed = parse_line(AgentKind::Codex, &patch.to_string(), 4, &mut context);
    assert_eq!(parsed.records[0].record.path.as_deref(), Some("notes.md"));
    assert_eq!(parsed.writes.len(), 2);
    assert_eq!(
        parsed.writes[0].content.as_deref(),
        Some("Emoji 🦀\n中文\n")
    );
    assert!(parsed.writes[1].content.is_none());
    let wrapped = json!({"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"patch",
        "output":json!({"output":"could not apply","metadata":{"exit_code":2}}).to_string()}});
    let parsed = parse_line(AgentKind::Codex, &wrapped.to_string(), 5, &mut context);
    assert_eq!(
        parsed.records[0].record.tool.as_deref(),
        Some("apply_patch")
    );
    assert_eq!(parsed.records[0].record.exit_code, Some(2));
    assert_eq!(parsed.records[0].record.is_error, Some(true));
}

#[test]
fn reads_legacy_frontmatter_and_round_trips_markdown() {
    let path = "skills/publish-doc/SKILL.md";
    let text = "---\r\nname: publish-doc\r\ndescription: 'Build and publish'\r\ntags:\r\n - DOCS\r\n - \"团队\"\r\nkeywords: [\"guide\"]\r\ncreated: 2026-04-13T00:00:00Z\r\nproposed_by: remote:build-host\r\n---\r\n## A workflow\r\n";
    let entry = knowledge::entry_from_file(path, text).unwrap();
    assert_eq!(entry.id, "skills/publish-doc");
    assert_eq!(entry.kind, EntryKind::Skill);
    assert_eq!(entry.title, "Build and publish");
    assert_eq!(entry.tags, ["DOCS", "团队"]);
    assert_eq!(entry.proposed_by.as_deref(), Some("remote:build-host"));
    let written = knowledge::serialize_entry(&entry).unwrap();
    assert!(written.contains("created: \"2026-04-13T00:00:00.000Z\""));
    assert_eq!(
        knowledge::entry_from_file(path, &written).unwrap().body,
        "## A workflow\n"
    );
    assert!(knowledge::entry_from_file("experience/../../secret.md", text).is_none());
}

#[test]
fn filters_bot_and_harness_noise_but_keeps_engineering_failures() {
    let default = DraftRules::default();
    assert!(default.ignored_bot("Normal title", Some(r"C:\Users\me\.moshi\bots\watch"), None));
    assert!(default.ignored_bot(" Look around the repo", None, None));
    assert!(!default.ignored_bot("Investigate queue backpressure", Some("/repo"), None));
    assert!(default.noise_failure("cargo test", "blocked by approved sandbox policy"));
    assert!(default.noise_failure("rg --bad", "unknown option"));
    assert!(!default.noise_failure("cargo test", "error[E0308]: mismatched types"));
    let custom = DraftRules::normalized(
        &json!({"filterHarnessNoise":false,"ignoreTitlePrefixes":["bot", " BOT "]}),
    );
    assert!(!custom.noise_failure("rg --bad", "unknown option"));
    assert_eq!(custom.ignore_title_prefixes, ["bot"]);
}

#[test]
fn pending_approval_is_idempotent_and_enforces_revisions_and_update_baselines() {
    let dir = tempdir().unwrap();
    let redact = Redactor::new("test", RedactorOptions::default());
    let mut queue = PendingStore::new(dir.path().join("pending"));
    let mut repo = KnowledgeRepo::new(dir.path().join("knowledge"));
    let draft = PendingItem {
        title: "Fix WAL replay ordering".into(),
        body: "# WAL\n\nKeep the ordering.".into(),
        project: Some("github.com/example/project".into()),
        tags: vec!["SQLite".into()],
        sources: vec!["host/codex/session".into()],
        origin: "session-end".into(),
        ..PendingItem::default()
    };
    let ProposeResult::Added { item } = queue.add(draft.clone(), &redact).unwrap() else {
        panic!("expected a new draft")
    };
    let id = item.id;
    let mut duplicate = draft.clone();
    duplicate.sources = vec!["host/codex/second".into()];
    let ProposeResult::Duplicate { item, .. } = queue.add(duplicate, &redact).unwrap() else {
        panic!("expected merged provenance")
    };
    assert_eq!(item.sources.len(), 2);
    assert_eq!(item.revision, 1);
    let edited = queue
        .update(
            &id,
            PendingEdits {
                body: Some("Updated example with password=hunter2".into()),
                ..PendingEdits::default()
            },
            Some(1),
            &redact,
        )
        .unwrap();
    assert_eq!(edited.revision, 2);
    assert!(!edited.body.contains("hunter2"));
    assert!(
        queue
            .approve(&mut repo, &id, None, Some(1), &redact)
            .is_err()
    );
    let (entry, outcome) = queue
        .approve(&mut repo, &id, None, Some(2), &redact)
        .unwrap();
    assert_eq!(
        entry.id,
        "experience/example-project/fix-wal-replay-ordering"
    );
    assert!(outcome.committed);
    assert!(queue.list().unwrap().is_empty());

    let mut repo = KnowledgeRepo::new(dir.path().join("knowledge"));
    let (retried, receipt) = queue
        .approve(&mut repo, &id, None, Some(2), &redact)
        .unwrap();
    assert_eq!(id.len(), 36);
    assert_eq!(retried.id, entry.id);
    assert_eq!(receipt.commit, outcome.commit);
    let repo_path = repo.dir().join(&entry.path);
    std::fs::write(&repo_path, "uncommitted text").unwrap();
    assert!(
        !repo
            .get(&entry.id)
            .unwrap()
            .unwrap()
            .body
            .contains("uncommitted")
    );

    let update = PendingItem {
        body: "Follow-up example".into(),
        action: "update".into(),
        target_id: Some(entry.id.clone()),
        target_updated_at: Some(entry.updated - 1),
        ..draft
    };
    let ProposeResult::Added { item } = queue.add(update.clone(), &redact).unwrap() else {
        panic!("expected update draft")
    };
    assert!(
        queue
            .approve(&mut repo, &item.id, None, Some(1), &redact)
            .is_err()
    );
    queue.reject(&item.id, Some(1)).unwrap();
    assert!(matches!(
        queue.add(update, &redact).unwrap(),
        ProposeResult::Dismissed { .. }
    ));
}

#[test]
fn snippets_map_folded_matches_to_the_original_body_and_preserve_han_fallback() {
    let body = format!("{}ﬃ ＷＡＬ{}恢复", "界".repeat(120), "尾".repeat(120));
    let entries = [Entry {
        id: "experience/database".into(),
        title: "数据库".into(),
        body,
        ..Entry::default()
    }];
    let direct = knowledge::search_entries(&entries, "fi wal", None, 1);
    assert_eq!(direct.len(), 1);
    assert_eq!(
        direct[0].snippet,
        format!("…{}ﬃ ＷＡＬ{}…", "界".repeat(80), "尾".repeat(75))
    );
    let fallback = knowledge::search_entries(&entries, "数据库恢复", None, 1);
    assert_eq!(fallback.len(), 1);
    assert!(fallback[0].snippet.ends_with("恢复"));
}

#[test]
fn snapshot_reads_multiple_committed_blobs_across_pipe_boundaries() {
    let root = tempdir().unwrap();
    let mut repo = KnowledgeRepo::new(root.path());
    let body = "first\nblob 2\n中\0文\n".repeat(8000);
    for (id, content, timestamp) in [
        ("experience/large", body.as_str(), 7),
        ("skills/small", "trailing entry", 8),
    ] {
        repo.write(
            Entry {
                id: id.into(),
                title: id.into(),
                body: content.into(),
                created: timestamp,
                updated: timestamp,
                ..Entry::default()
            },
            true,
            None,
            None,
        )
        .unwrap();
    }
    let mut reopened = KnowledgeRepo::new(root.path());
    let entries = reopened.list().unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].id, "skills/small");
    assert_eq!(entries[0].body.trim_end(), "trailing entry");
    assert_eq!(entries[1].body.trim_end(), body.trim_end());
}

#[test]
fn a_draft_of_the_node_engine_with_loose_numbers_is_still_waiting() {
    let dir = tempdir().unwrap();
    let id = "5f0c8c5e-3f1b-4d57-9a53-0d9a6b7c1e22";
    let items = dir.path().join("pending/items");
    std::fs::create_dir_all(&items).unwrap();
    let draft = json!({
        "id": id, "kind": "experience", "action": "update", "targetId": "experience/a",
        "targetUpdatedAt": 1_798_716_106_462.25, "title": "Old draft", "body": "Text",
        "tags": [], "hosts": [], "sources": [], "origin": "session-end",
        "createdAt": 1_798_716_106_462.5, "updatedAt": 1_798_716_106_463.0, "revision": null
    });
    std::fs::write(items.join(format!("{id}.json")), draft.to_string()).unwrap();
    let queue = PendingStore::new(dir.path().join("pending"));
    let waiting = queue.list().unwrap();
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting[0].created_at, 1_798_716_106_462);
    assert_eq!(waiting[0].target_updated_at, Some(1_798_716_106_462));
    assert_eq!(waiting[0].revision, 1);
}

#[test]
fn pending_search_is_opt_in_and_demoted_after_published_entries() {
    let dir = tempdir().unwrap();
    let redact = Redactor::new("test", RedactorOptions::default());
    let mut queue = PendingStore::new(dir.path().join("pending"));
    let mut repo = KnowledgeRepo::new(dir.path().join("knowledge"));
    repo.write(
        Entry {
            id: "experience/general/wal".into(),
            title: "WAL".into(),
            body: "恢复步骤".into(),
            status: "active".into(),
            created: 1,
            updated: 1,
            ..Entry::default()
        },
        true,
        None,
        None,
    )
    .unwrap();
    for (title, origin) in [
        ("WAL troubleshooting", "session-end"),
        ("WAL remote draft", "mcp"),
    ] {
        queue
            .add(
                PendingItem {
                    title: title.into(),
                    origin: origin.into(),
                    body: format!("{title} command walkthrough"),
                    ..PendingItem::default()
                },
                &redact,
            )
            .unwrap();
    }
    for (enabled, remote, count) in [(false, false, 1), (true, false, 2), (true, true, 1)] {
        let hits = knowledge::search_knowledge(
            &mut repo,
            &queue,
            &redact,
            "ＷＡＬ",
            KnowledgeSearch {
                kind: None,
                project: None,
                limit: 10,
                include_pending: enabled,
                include_mcp_pending: false,
                redact_saved: false,
                remote,
            },
        )
        .unwrap();
        assert_eq!(hits.len(), count);
        assert_eq!(hits[0].id, "experience/general/wal");
        if enabled && !remote {
            assert!(hits[1].is_pending);
            assert!(hits[1].score < hits[0].score);
        }
    }
}

#[test]
fn reports_summarized_overlapping_sessions_using_an_exclusive_end() {
    let start = elo_knowledge::parsers::parse_date("2026-04-13").unwrap();
    let end = start + knowledge::DAY_MS;
    let sessions = vec![
        json!({"id":"late","hostId":"a","startedAt":end,"endedAt":end+100,"did":["exclude"]}),
        json!({"id":"pending","hostId":"a","startedAt":start,"endedAt":end}),
        json!({"id":"included","hostId":"a","startedAt":start-1,"endedAt":start,"title":"Fixed WAL setup","did":["Built"],"outcome":"success"}),
    ];
    let report = knowledge::prepare_report(start, end, sessions).unwrap();
    assert_eq!(report.entry.id, "reports/daily/2026/2026-04-13");
    assert_eq!(report.entry.sources, ["included"]);
    assert_eq!(report.pending_summary_count, 1);
    assert_eq!(report.request.purpose, knowledge::ModelPurpose::Report);
    assert!(report.request.prompt.contains("Fixed WAL setup"));
    assert!(!report.request.prompt.contains("exclude"));
}

#[test]
fn report_placement_uses_the_hosts_calendar_offset() {
    let offset = time::UtcOffset::from_hms(8, 0, 0).unwrap();
    let start = elo_knowledge::parsers::parse_date("2026-04-12T16:00:00Z").unwrap();
    let report = knowledge::prepare_report_with_offset(start, start + knowledge::DAY_MS, vec![
        json!({"id":"s","hostId":"host","startedAt":start+1,"endedAt":start+2,"title":"Local day","did":["Compiled"]})
    ], offset).unwrap();
    assert_eq!(report.entry.id, "reports/daily/2026/2026-04-13");
    assert!(report.request.prompt.contains("[2026-04-13] Local day"));
}

#[test]
fn repeated_skill_discovery_returns_the_longest_verified_sequence() {
    let commands = ["git status", "cargo check", "cargo test", "git diff"];
    let sessions = (0..3)
        .map(|index| knowledge::SessionCommands {
            id: format!("session-{index}"),
            day: format!("2026-04-{}", 12 + index / 2),
            templates: commands.iter().map(|command| command.to_string()).collect(),
        })
        .collect::<Vec<_>>();
    let candidates = knowledge::repeated_sequences(&sessions);
    assert_eq!(candidates.len(), 1);
    assert_eq!(candidates[0].steps, commands);
    assert_eq!(candidates[0].score, 12);
}

#[test]
fn private_ipv4_with_trailing_punctuation_is_redacted() {
    let redactor = Redactor::new(
        "golden-key",
        RedactorOptions {
            contacts: true,
            ..RedactorOptions::default()
        },
    );
    let text = redactor.redact("Host 10.0.0.42. Versions 1.10.0.0.42 and 10.0.0.42.5.");
    assert_eq!(text.matches("[已脱敏:private-ip:").count(), 1);
    assert!(text.contains("Versions 1.10.0.0.42 and 10.0.0.42.5."));
}
