use moshi_daemon::emulation::{AlacrittyEmulator, FeedSource, TerminalEmulator};
use moshi_daemon::history::{
    self, Checkpoint, Journal,
    log::{self, Batch, Record},
};
use std::fs;

const AT: &str = "2026-12-04T00:00:00Z";
const QUERY: &[u8] = b"\x1b]7501;?\x1b\\";

#[test]
fn legacy_one_column_checkpoint_and_resize_replay_use_two_columns() {
    let dir = tempfile::tempdir().unwrap();
    let mut snapshot = AlacrittyEmulator::new(2, 1).unwrap().export_snapshot();
    snapshot.cols = 1;
    let mut journal = Journal::checkpoint(dir.path(), snapshot, AT.to_owned()).unwrap();
    journal
        .append(&[
            Record::Resize { cols: 4, rows: 2 },
            Record::Resize { cols: 1, rows: 1 },
            Record::Output("中".into()),
        ])
        .unwrap();
    let restored = history::restore(dir.path()).unwrap();
    assert!(!restored.partial);
    let state = restored.emulator.state();
    assert_eq!((state.cols, state.rows), (2, 1));
    assert_eq!(state.normal.lines[0].cells[0].text, "中");
    assert_eq!(state.normal.lines[0].cells[1].width, 0);
}

#[test]
fn ockl_golden_all_frame_types_and_torn_tails() {
    let records = [
        Record::Output("中".into()),
        Record::Resize {
            cols: 258,
            rows: 39,
        },
        Record::Clear,
    ];
    let golden = [
        b'O', b'C', b'K', b'L', 1, 4, 3, 2, 1, // header
        1, 4, 0, 0, 0, 12, 0, 0, 0, // batch
        2, 3, 0, 0, 0, 0xe4, 0xb8, 0xad, // output
        3, 4, 0, 0, 0, 2, 1, 39, 0, // resize
        4, 0, 0, 0, 0, // clear
    ];
    let mut bytes = log::encode_header(0x0102_0304).to_vec();
    bytes.extend(log::encode_batch(12, &records).unwrap());
    assert_eq!(bytes, golden);
    let complete = log::decode_log(&bytes).unwrap();
    assert_eq!(complete.generation, 0x0102_0304);
    assert_eq!(
        complete.batches,
        vec![Batch {
            seq: 12,
            records: records.to_vec()
        }]
    );
    assert!(!complete.truncated_tail);
    for cut in [1, 4, 6, 7, 10] {
        let torn = log::decode_log(&bytes[..bytes.len() - cut]).unwrap();
        assert!(torn.truncated_tail);
        assert_eq!(torn.batches[0].records.first(), records.first());
    }
    let mut gap = bytes.clone();
    gap.extend(log::encode_batch(14, &[]).unwrap());
    assert!(log::decode_log(&gap).is_err());
    let mut malformed = bytes.clone();
    malformed[18] = 55;
    assert!(log::decode_log(&malformed).is_err());
    assert!(log::decode_log(&bytes[..8]).is_err());
}

#[test]
fn snapshot_replays_scroll_wrap_modes_styles_and_inactive_screen() {
    let mut source = AlacrittyEmulator::new(9, 3).unwrap();
    source.feed(
        "one\r\ntwo\r\nabc中🚀12wrapped\r\n\x1b[2;2H\x1b[38;5;201m\x1b7\x1b[?1049h\x1b[H\x1b[0malt\x1b[2;1H\x1b7\x1b[?1003h\x1b[?1006h\x1b[?2004h"
            .as_bytes(),
        FeedSource::Live,
    );
    let mut restored = AlacrittyEmulator::new(80, 24).unwrap();
    restored
        .restore_snapshot(&source.export_snapshot())
        .unwrap();
    assert_eq!(source.state(), restored.state());
    for terminal in [&mut source, &mut restored] {
        terminal.feed(b"\x1b[?1049l\x1b8X", FeedSource::Live);
    }
    let state = restored.state();
    assert!(state.alternate.is_none());
    assert_eq!(state, source.state());
}

#[test]
fn snapshots_preserve_synchronized_output_across_a_split_end_marker() {
    let mut source = AlacrittyEmulator::new(120, 40).unwrap();
    source.feed(b"\x1b[?20", FeedSource::Live);
    assert!(!source.export_snapshot().synchronized_output_mode);
    source.feed(b"26hframe\x1b[?2026", FeedSource::Live);
    let snapshot = source.export_snapshot();
    assert!(snapshot.synchronized_output_mode);
    assert_eq!(snapshot.pending_escape_tail_ansi, "\x1b[?2026");

    let mut restored = AlacrittyEmulator::new(80, 24).unwrap();
    restored.restore_snapshot(&snapshot).unwrap();
    assert!(restored.export_snapshot().synchronized_output_mode);
    for emulator in [&mut source, &mut restored] {
        emulator.feed(b"l live", FeedSource::Live);
        assert!(!emulator.export_snapshot().synchronized_output_mode);
    }
    assert_eq!(source.state(), restored.state());
}

#[test]
fn partial_utf8_and_csi_survive_the_same_snapshot() {
    let mut source = AlacrittyEmulator::new(10, 3).unwrap();
    source.feed(
        b"\x1b]8;;https://example.test\x07AB\x1b]8;;\x07\x1b[?2004h\x1b[3",
        FeedSource::Live,
    );
    assert_eq!(source.export_snapshot().pending_escape_tail_ansi, "\x1b[3");
    let mut restored = AlacrittyEmulator::new(2, 1).unwrap();
    restored
        .restore_snapshot(&source.export_snapshot())
        .unwrap();
    for terminal in [&mut source, &mut restored] {
        terminal.feed(b"1m\xf0\x9f", FeedSource::Live);
    }
    let continuation = restored.export_snapshot();
    assert_eq!(continuation.pending_utf8_base64, "8J8=");
    restored.restore_snapshot(&continuation).unwrap();
    for terminal in [&mut source, &mut restored] {
        terminal.feed(b"\x9a\x80Z", FeedSource::Live);
    }
    assert_eq!(source.state(), restored.state());
    assert_eq!(restored.state().normal.lines[0].cells[2].text, "🚀");
}

#[test]
fn replay_and_historical_challenge_prefix_are_silent() {
    let mut terminal = AlacrittyEmulator::new(10, 3).unwrap();
    let replay = terminal.feed(b"\x1b]52;c;QQ==\x07\x1b]133;A\x07", FeedSource::Replay);
    assert!(replay.clipboard.is_empty() && replay.shell_marks.is_empty());
    assert!(terminal.feed(QUERY, FeedSource::Replay).replies.is_empty());

    terminal.feed(b"\x1b]7501;", FeedSource::Live);
    terminal
        .restore_snapshot(&terminal.export_snapshot())
        .unwrap();
    assert!(
        terminal
            .feed(b"?\x1b\\", FeedSource::Live)
            .replies
            .is_empty()
    );
    assert_eq!(terminal.feed(QUERY, FeedSource::Live).replies.len(), 1);
}

#[test]
fn generation_and_torn_log_recover_safe_prefix() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path();
    let mut terminal = AlacrittyEmulator::new(10, 3).unwrap();
    terminal.feed(b"base", FeedSource::Live);
    let mut journal = Journal::checkpoint(path, terminal.export_snapshot(), AT.into()).unwrap();
    journal.append(&[Record::Output("+next".into())]).unwrap();
    let checkpoint = history::read_checkpoint(path).unwrap().unwrap();
    assert_eq!(checkpoint.generation, Some(1));
    let mut log = fs::read(path.join("output.log")).unwrap();
    log.extend_from_slice(&[2, 8, 0]);
    fs::write(path.join("output.log"), log).unwrap();
    let recovered = history::restore(path).unwrap();
    assert!(recovered.partial);
    assert_eq!(recovered.emulator.state().normal.cursor, [9, 0]);

    // Checkpoint already published, old log still visible after an interrupted rotation.
    let newer = Checkpoint {
        generation: Some(2),
        ..checkpoint
    };
    fs::write(
        path.join("checkpoint.json"),
        serde_json::to_vec(&newer).unwrap(),
    )
    .unwrap();
    let recovered = history::restore(path).unwrap();
    assert!(!recovered.partial);
    assert_eq!(recovered.emulator.state().normal.cursor, [4, 0]);
}

#[test]
fn legacy_checkpoint_and_generation_zero_log_only_history() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path();
    let old_checkpoint = br#"{"snapshotAnsi":"legacy","scrollbackAnsi":"","rehydrateSequences":"","cwd":null,"cols":10,"rows":3,"modes":{"bracketedPaste":false,"mouseTracking":false,"applicationCursor":false,"alternateScreen":false},"scrollbackLines":0,"checkpointedAt":"2026-12-04"}"#;
    fs::write(path.join("checkpoint.json"), old_checkpoint).unwrap();
    assert_eq!(
        history::restore(path)
            .unwrap()
            .emulator
            .state()
            .normal
            .cursor,
        [6, 0]
    );
    fs::remove_file(path.join("checkpoint.json")).unwrap();
    fs::write(path.join("meta.json"), br#"{"cols":10,"rows":3}"#).unwrap();
    let mut bytes = log::encode_header(0).to_vec();
    bytes.extend(log::encode_batch(81, &[Record::Output("log only".into())]).unwrap());
    fs::write(path.join("output.log"), bytes).unwrap();
    let recovered = history::restore(path).unwrap();
    assert!(!recovered.partial);
    assert_eq!(recovered.emulator.state().normal.cursor, [8, 0]);
}

#[test]
fn cli_handles_jsonl_and_rejects_unknown_operations() {
    use moshi_daemon::diff::run;
    let operations = b"{\"op\":\"resize\",\"cols\":12,\"rows\":3}\n{ \"op\":\"feed\",\"bytesBase64\":\"5Lit\" }\n{\"op\":\"attach\",\"clientId\":\"test\"}\n";
    let mut out = Vec::new();
    run(operations.as_slice(), &mut out).unwrap();
    let responses: Vec<serde_json::Value> = std::str::from_utf8(&out)
        .unwrap()
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    assert_eq!(responses.len(), 3);
    assert_eq!(responses[2]["clientId"], "test");
    assert_eq!(
        responses[2]["state"]["normal"]["lines"][0]["cells"][0]["width"],
        2
    );
    assert!(run(b"{\"op\":\"skip\"}\n".as_slice(), std::io::sink()).is_err());
}

#[test]
fn decoded_log_output_consumes_a_checkpoint_utf8_prefix_once() {
    let dir = tempfile::tempdir().unwrap();
    let mut terminal = AlacrittyEmulator::new(10, 3).unwrap();
    terminal.feed(b"\xf0\x9f", FeedSource::Live);
    let mut journal =
        Journal::checkpoint(dir.path(), terminal.export_snapshot(), AT.into()).unwrap();
    let checkpoint_only = history::restore(dir.path()).unwrap();
    assert_eq!(checkpoint_only.emulator.state().pending_utf8_base64, "8J8=");
    journal.append(&[Record::Output("🚀".into())]).unwrap();
    let recovered = history::restore(dir.path()).unwrap();
    let state = recovered.emulator.state();
    assert_eq!(state.normal.lines[0].cells[0].text, "🚀");
    assert_eq!(state.normal.cursor, [2, 0]);
}

#[test]
fn truncated_checkpoint_is_replaced_using_log_generation_and_metadata_cwd() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path();
    let mut terminal = AlacrittyEmulator::new(12, 3).unwrap();
    fs::write(
        path.join("meta.json"),
        br#"{"cwd":"/tmp/from-meta","cols":12,"rows":3}"#,
    )
    .unwrap();
    fs::write(path.join("checkpoint.json"), br#"{"generation":"#).unwrap();
    fs::write(path.join("output.log"), log::encode_header(41)).unwrap();

    terminal.feed(b"base", FeedSource::Live);
    let mut journal = Journal::checkpoint(path, terminal.export_snapshot(), AT.into()).unwrap();
    journal
        .append(&[Record::Output(format!(
            "-tail{}",
            std::str::from_utf8(QUERY).unwrap()
        ))])
        .unwrap();

    let checkpoint = history::read_checkpoint(path).unwrap().unwrap();
    assert_eq!(checkpoint.generation, Some(42));
    assert_eq!(checkpoint.snapshot.cwd.as_deref(), Some("/tmp/from-meta"));
    let disk_log = log::decode_log(&fs::read(path.join("output.log")).unwrap()).unwrap();
    assert_eq!(disk_log.generation, 42);
    let restored = history::restore(path).unwrap();
    assert!(!restored.partial);
    assert!(restored.events.is_empty());
    let state = restored.emulator.state();
    assert_eq!(state.cwd.as_deref(), Some("/tmp/from-meta"));
    assert_eq!(state.normal.cursor, [9, 0]);
}

#[test]
fn invalid_snapshot_carry_recovers_checkpoint_without_replaying_incremental_log() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path();
    let mut terminal = AlacrittyEmulator::new(12, 3).unwrap();
    terminal.feed(b"base", FeedSource::Live);
    let mut journal = Journal::checkpoint(path, terminal.export_snapshot(), AT.into()).unwrap();
    journal.append(&[Record::Output("-tail".into())]).unwrap();

    let file = path.join("checkpoint.json");
    let mut checkpoint: serde_json::Value =
        serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    checkpoint["pendingUtf8Base64"] = serde_json::json!("bad!");
    checkpoint["modes"]["kittyKeyboardFlags"] = serde_json::json!(9_007_199_254_740_991_u64);
    fs::write(file, serde_json::to_vec(&checkpoint).unwrap()).unwrap();
    assert_eq!(
        history::read_checkpoint(path)
            .unwrap()
            .unwrap()
            .snapshot
            .modes
            .kitty_keyboard_flags,
        u16::MAX
    );
    let restored = history::restore(path).unwrap();
    assert!(restored.partial);
    assert!(restored.events.is_empty());
    let state = restored.emulator.state();
    assert_eq!(state.normal.cursor, [4, 0]);
    assert!(state.pending_utf8_base64.is_empty());
}

#[test]
fn clipboard_observer_accepts_its_limit_and_recovers_after_overflow() {
    let mut terminal = AlacrittyEmulator::new(10, 3).unwrap();
    let payload = "A".repeat(1024 * 1024 - 2);
    for extra in ["", "A"] {
        assert!(
            terminal
                .feed(b"\x1b]52;c;", FeedSource::Live)
                .clipboard
                .is_empty()
        );
        for chunk in payload.as_bytes().chunks(8192) {
            assert!(terminal.feed(chunk, FeedSource::Live).clipboard.is_empty());
        }
        terminal.feed(extra.as_bytes(), FeedSource::Live);
        let events = terminal.feed(b"\x07", FeedSource::Live);
        if extra.is_empty() {
            assert_eq!(events.clipboard.len(), 1);
            assert_eq!(events.clipboard[0].data, payload);
        } else {
            assert!(events.clipboard.is_empty());
        }
    }
    let events = terminal.feed(b"\x1b]52;p;QQ==\x07x", FeedSource::Live);
    assert_eq!(events.clipboard[0].data, "QQ==");
    assert_eq!(terminal.state().normal.lines[0].cells[0].text, "x");
    assert!(
        terminal
            .feed(b"\x1b]133;A\x1b", FeedSource::Live)
            .shell_marks
            .is_empty()
    );
    assert_eq!(
        terminal.feed(b"\\", FeedSource::Live).shell_marks,
        vec!['A']
    );
}

#[test]
fn invalid_sizes_return_an_error_without_mutating_the_terminal() {
    assert!(AlacrittyEmulator::new(0, 24).is_err());
    assert!(AlacrittyEmulator::new(80, 501).is_err());
    let mut terminal = AlacrittyEmulator::new(10, 3).unwrap();
    terminal.feed(b"base", FeedSource::Live);
    let before = terminal.state();
    assert!(terminal.resize(1001, 3).is_err());
    assert!(terminal.resize(10, 0).is_err());
    assert_eq!(terminal.state(), before);
    terminal.resize(1, 1).unwrap();
    assert_eq!(terminal.state().cols, 2);
}

#[test]
fn journal_rotation_uses_the_owned_generation_and_reopen_reconciles_disk() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path();
    let terminal = AlacrittyEmulator::new(80, 24).unwrap();
    let first = Journal::checkpoint(path, terminal.export_snapshot(), AT.into()).unwrap();
    // A rotation is owned by the live writer. Replacing the previous metadata
    // with a sentinel distinguishes the in-memory increment from a reread.
    let mut old = history::read_checkpoint(path).unwrap().unwrap();
    old.generation = Some(99);
    fs::write(
        path.join("checkpoint.json"),
        serde_json::to_vec(&old).unwrap(),
    )
    .unwrap();
    let second = first.rotate(terminal.export_snapshot(), AT.into()).unwrap();
    assert_eq!(
        history::read_checkpoint(path).unwrap().unwrap().generation,
        Some(2)
    );
    drop(second);
    fs::write(
        path.join("checkpoint.json"),
        serde_json::to_vec(&old).unwrap(),
    )
    .unwrap();
    Journal::checkpoint(path, terminal.export_snapshot(), AT.into()).unwrap();
    assert_eq!(
        history::read_checkpoint(path).unwrap().unwrap().generation,
        Some(100)
    );
}
