use super::*;

#[test]
fn parses_contextual_insertions_deletions_and_header_only_hunks() {
    let patch = "diff --git a/x b/x\r\n@@ -2,4 +2,5 @@ fn\r\n context\r\n+first\r\n context\r\n-old\r\n+replacement\r\n context\r\n@@ -8 +9,0 @@\r\n-deleted\r\n@@ -12,0 +13,3 @@";
    assert_eq!(
        parse_unified_diff_hunks(patch),
        [
            DiffHunk {
                old_start: 2,
                old_count: 0,
                new_start: 3,
                new_count: 1
            },
            DiffHunk {
                old_start: 4,
                old_count: 1,
                new_start: 5,
                new_count: 1
            },
            DiffHunk {
                old_start: 8,
                old_count: 1,
                new_start: 9,
                new_count: 0
            },
            DiffHunk {
                old_start: 12,
                old_count: 0,
                new_start: 13,
                new_count: 3
            },
        ]
    );
    assert!(parse_unified_diff_hunks("@@ not a hunk @@").is_empty());
    assert_eq!(
        parse_unified_diff_hunks("@@ -4 +4 @@\n--- plain text\n+++ plain text"),
        [DiffHunk {
            old_start: 4,
            old_count: 1,
            new_start: 4,
            new_count: 1
        }],
    );
}

#[test]
fn human_edits_split_ai_ranges_and_shift_survivors_on_disk() {
    let dir = tempfile::tempdir().unwrap();
    let store = PrReviewStateService::new(dir.path());
    store
        .record_ai_patch(
            "local",
            "/repo/",
            &[AiFileEdit {
                path: "./src\\file.rs".into(),
                previous_path: None,
                patch: "@@ -0,0 +1,10 @@".into(),
            }],
            LineAttributionMeta {
                agent: Some("Codex".into()),
                session_id: Some("chat".into()),
                ..Default::default()
            },
        )
        .unwrap();
    let file = store
        .record_human_edit(
            "local",
            "/repo",
            "src/file.rs",
            &[
                HumanEditedRange {
                    start_line: 4,
                    end_line: 6,
                    line_delta: None,
                },
                HumanEditedRange {
                    start_line: 7,
                    end_line: 8,
                    line_delta: Some(2),
                },
            ],
        )
        .unwrap();
    assert_eq!((file.ai_lines, file.human_lines), (7, 5));
    assert_eq!(
        file.ranges
            .iter()
            .map(|r| (r.start_line, r.end_line, r.origin))
            .collect::<Vec<_>>(),
        [
            (1, 3, LineOrigin::Ai),
            (4, 8, LineOrigin::Human),
            (9, 12, LineOrigin::Ai),
        ]
    );
    let stored = std::fs::read(dir.path().join("pr-review-attribution.json")).unwrap();
    let stored: Value = serde_json::from_slice(&stored).unwrap();
    let ranges = &stored["repos"][r#"["local","/repo"]"#]["files"]["src/file.rs"];
    assert_eq!(ranges[0]["agent"], "Codex");
    assert_eq!(ranges[0]["sessionId"], "chat");
    assert!(ranges[1].get("sessionId").is_none());
    let reloaded = PrReviewStateService::new(dir.path());
    let snapshot = reloaded.get_repo_snapshot("local", "/repo/").unwrap();
    assert_eq!(snapshot.ai_ratio, 7.0 / 12.0);
    assert_eq!(snapshot.files["src/file.rs"].ranges, file.ranges);
    reloaded
        .clear_file("local", "/repo", "src/file.rs")
        .unwrap();
    assert!(
        store
            .get_repo_snapshot("local", "/repo")
            .unwrap()
            .files
            .is_empty()
    );
}

#[test]
fn guide_cache_is_keyed_by_base_head_and_diff_and_supports_latest_rpc() {
    let dir = tempfile::tempdir().unwrap();
    let store = PrReviewStateService::new(dir.path());
    let guide = ReviewGuideResult {
        id: "first".into(),
        host_id: "local".into(),
        repository_path: "/repo/".into(),
        base_ref: Some("main".into()),
        head_sha: Some("abc".into()),
        diff_hash: "hash".into(),
        overview: "Changes".into(),
        risk_summary: "Low".into(),
        checklist: vec![],
        walkthrough_order: vec![],
        truncated: false,
        agent_label: "Codex".into(),
        generated_at: "2026-01-01T00:00:00.000Z".into(),
        cached: None,
    };
    store.save_guide(guide.clone()).unwrap();
    store
        .save_guide(ReviewGuideResult {
            id: "latest".into(),
            diff_hash: "hash2".into(),
            head_sha: Some("def".into()),
            generated_at: "2026-01-02T00:00:00.000Z".into(),
            ..guide
        })
        .unwrap();
    let store = PrReviewStateService::new(dir.path());
    let cached = store
        .get_cached_guide("local", "/repo", Some("main"), Some("abc"), "hash")
        .unwrap()
        .unwrap();
    assert_eq!(cached.id, "first");
    assert_eq!(cached.cached, Some(true));
    assert!(
        store
            .get_cached_guide("local", "/repo", Some("other"), Some("abc"), "hash")
            .unwrap()
            .is_none()
    );
    assert!(
        store
            .get_cached_guide("local", "/repo", Some("main"), Some("def"), "hash")
            .unwrap()
            .is_none()
    );
    assert!(
        store
            .get_cached_guide("remote", "/repo", Some("main"), Some("abc"), "hash")
            .unwrap()
            .is_none()
    );
    let latest = store
        .dispatch(
            "pr-review.guide-get",
            json!({"hostId":"local", "repositoryPath":"/repo", "baseRef":"main"}),
        )
        .unwrap();
    assert_eq!(latest["id"], "latest");
    assert_eq!(latest["cached"], true);
}

#[test]
fn watch_cooldown_budget_and_dedupe_survive_reopen_and_upsert() {
    let dir = tempfile::tempdir().unwrap();
    let store = PrReviewStateService::new(dir.path());
    let input = json!({
        "hostId": "local", "repositoryPath": "/repo/", "forge": "github",
        "prUrl": "https://github.com/org/repo/pull/1", "prNumber": 1, "mode": "auto-send",
        "maxAutoRuns": 2, "cooldownMs": 10000, "pollIntervalMs": 300,
    });
    let watch = store.upsert_watch(rpc_params(input).unwrap()).unwrap();
    assert_eq!(watch.poll_interval_ms, 15_000);
    assert_eq!(watch.target.repository_path, "/repo");
    let start = OffsetDateTime::from_unix_timestamp(1_760_000_000).unwrap();
    let record = |store: &PrReviewStateService, key: &str, seconds: i64, available| {
        store
            .record_watch_event_at(
                &watch.id,
                PrWatchEventInput {
                    kind: PrWatchEventKind::Trigger(PrWatchTrigger::CheckFailed),
                    summary: "checks failed".into(),
                    dedupe_key: Some(key.into()),
                    detail: None,
                    head_sha: Some("head".into()),
                    auto_send_available: available,
                },
                start + time::Duration::seconds(seconds),
            )
            .unwrap()
    };
    use PrWatchDispatchStatus::*;
    for (key, seconds, available, expected) in [
        ("busy", 0, false, SkippedBusy),
        ("first", 1, true, AutoSent),
        ("first", 2, true, SkippedDedupe),
        ("cooldown", 3, true, SkippedCooldown),
        ("second", 11, true, AutoSent),
        ("budget", 22, true, SkippedBudget),
    ] {
        let reopened = PrReviewStateService::new(dir.path());
        assert_eq!(
            record(&reopened, key, seconds, available)
                .events
                .last()
                .unwrap()
                .dispatched,
            Some(expected)
        );
    }
    let updated = store.dispatch("pr-review.watch-upsert", json!({
        "hostId":"local", "repositoryPath":"/repo", "prUrl":"https://github.com/org/repo/pull/1",
        "active":false
    })).unwrap();
    assert_eq!(updated["id"], watch.id);
    assert_eq!(updated["target"]["prNumber"], 1);
    assert_eq!(updated["autoRunsUsed"], 2);
    assert_eq!(updated["mode"], "auto-send");
    assert_eq!(updated["lastHeadSha"], "head");
    assert_eq!(updated["active"], false);
    assert_eq!(
        store
            .list_watches(Some("local"), Some("/repo/"))
            .unwrap()
            .len(),
        1
    );
    assert!(store.remove_watch(&watch.id).unwrap());
    assert!(!store.remove_watch(&watch.id).unwrap());
}
