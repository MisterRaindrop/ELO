use super::runtime::Runtime;
use crate::emulation::{AlacrittyEmulator, MAX_OSC7_URI_BYTES};
use crate::protocol::{Error, Result, encoded_len, integer};
use crate::session::Session;
use alacritty_terminal::vte::{Params, Perform};
use serde_json::{Map, Value, json};
use std::collections::VecDeque;
use std::time::Instant;

const MAX_HISTORY_SNAPSHOTS: usize = 32;
const MAX_COMMAND_MARKS: usize = 2_000;
// One page must fit the control line even with the worst JSON escaping.
const MAX_PAGE_TEXT_BYTES: usize = 2 * 1024 * 1024;

#[derive(Default)]
pub(super) struct ScreenState {
    marks: VecDeque<(u64, char)>,
    started: Option<Instant>,
    pages: VecDeque<HistorySnapshot>,
}

// History page leases belong to a particular client attachment. Marks and an
// in-progress command, in contrast, belong to the lifetime of the shell.
#[cfg(unix)]
#[derive(serde::Serialize, serde::Deserialize)]
pub(super) struct ShellState {
    marks: VecDeque<(u64, char)>,
    running_for: Option<std::time::Duration>,
}

#[cfg(unix)]
impl ScreenState {
    pub(super) fn shell_state(&self) -> ShellState {
        ShellState {
            marks: self.marks.clone(),
            running_for: self.started.map(|start| start.elapsed()),
        }
    }

    pub(super) fn resume_shell(&mut self, state: ShellState) {
        self.marks = state.marks;
        self.started = state
            .running_for
            .and_then(|elapsed| Instant::now().checked_sub(elapsed));
    }
}

impl ScreenState {
    fn record_mark(&mut self, emulator: &AlacrittyEmulator, mark: char) {
        let position = emulator.screen_position();
        if !position.alternate {
            self.marks
                .push_back((position.trimmed + position.line as u64, mark));
            if self.marks.len() > MAX_COMMAND_MARKS {
                self.marks.drain(..3);
            }
        }
    }

    pub(super) fn trim_history(&mut self, start: u64) {
        self.marks.retain(|&(line, _)| line >= start);
    }

    pub(super) fn resized(&mut self, width_changed: bool, emulator: &AlacrittyEmulator, rows: u16) {
        self.pages.clear();
        if width_changed {
            self.marks.clear();
        } else {
            let start = emulator.history_start();
            let end = start + (emulator.history_rows() + usize::from(rows)) as u64;
            self.marks.retain(|&(line, _)| (start..end).contains(&line));
        }
    }

    fn snapshot_marks(&self, start: u64, total: usize, tail: usize) -> Vec<Value> {
        let end = start + total as u64;
        let first = end - tail as u64;
        self.marks
            .iter()
            .filter(|&&(line, _)| (first..end).contains(&line))
            .map(|&(line, mark)| json!({ "line": -((end - line) as i64), "mark": mark }))
            .collect()
    }
}

#[derive(Default)]
pub(super) struct ShellObserver {
    pub action: Option<ShellAction>,
    // Marks and resets still affect the next snapshot when nobody is watching.
    pub suppress_transient: bool,
}

pub(super) enum ShellAction {
    Bell,
    Cwd(String),
    Mark(char, Option<u64>),
    Clear(bool),
}

impl Perform for ShellObserver {
    fn execute(&mut self, byte: u8) {
        if byte == 7 && !self.suppress_transient {
            self.action = Some(ShellAction::Bell);
        }
    }

    fn osc_dispatch(&mut self, params: &[&[u8]], _: bool) {
        match params {
            [b"7", path, ..] if !self.suppress_transient && path.len() <= MAX_OSC7_URI_BYTES => {
                if let Ok(uri) = std::str::from_utf8(path)
                    && let Some((_, path)) = uri
                        .strip_prefix("file://")
                        .and_then(|uri| uri.split_once('/'))
                    && let Ok(path) = percent_encoding::percent_decode_str(path).decode_utf8()
                    && !path.contains(['\0', '\r', '\n'])
                {
                    self.action = Some(ShellAction::Cwd(format!("/{path}")));
                }
            }
            [b"133", [mark @ (b'A' | b'C' | b'D')], rest @ ..] => {
                let exit_code = rest
                    .first()
                    .and_then(|value| std::str::from_utf8(value).ok())
                    .filter(|value| value.bytes().all(|byte| byte.is_ascii_digit()))
                    .and_then(|value| value.parse().ok());
                self.action = Some(ShellAction::Mark(*mark as char, exit_code));
            }
            _ => {}
        }
    }

    fn esc_dispatch(&mut self, intermediates: &[u8], ignore: bool, byte: u8) {
        if !ignore && intermediates.is_empty() && byte == b'c' {
            self.action = Some(ShellAction::Clear(true));
        }
    }

    fn csi_dispatch(&mut self, params: &Params, intermediates: &[u8], ignore: bool, action: char) {
        if !ignore
            && intermediates.is_empty()
            && action == 'J'
            && params.iter().next() == Some(&[3][..])
        {
            self.action = Some(ShellAction::Clear(false));
        }
    }

    fn terminated(&self) -> bool {
        self.action.is_some()
    }
}

impl Runtime {
    pub(super) fn shell_action(&mut self, action: ShellAction, deliver: bool) -> Option<Value> {
        let session = &self.session;
        match action {
            ShellAction::Bell => deliver.then(|| json!({ "kind": "bell" })),
            ShellAction::Cwd(path) => deliver.then(|| json!({ "kind": "cwd", "path": path })),
            ShellAction::Clear(reset) => {
                if reset || !session.emulator.screen_position().alternate {
                    self.invalidate_cuts();
                    self.screen.pages.clear();
                    if reset {
                        self.screen = ScreenState::default();
                    }
                }
                None
            }
            ShellAction::Mark(mark, exit_code) => {
                let screen = &mut self.screen;
                screen.record_mark(&session.emulator, mark);
                if mark == 'C' {
                    screen.started = Some(Instant::now());
                    deliver.then(|| json!({ "kind": "command-start" }))
                } else if mark == 'D' {
                    screen.started.take().filter(|_| deliver).map(|start| {
                        let mut event = json!({ "kind": "command-end", "durationMs": start.elapsed().as_millis() });
                        if let Some(code) = exit_code {
                            event["exitCode"] = json!(code);
                        }
                        event
                    })
                } else {
                    None
                }
            }
        }
    }

    pub(super) fn screen_cut(&self) -> ScreenCut {
        ScreenCut {
            rows: usize::from(self.meta.rows),
            history: self.emulator.history_rows(),
            start: self.emulator.history_start(),
            marks: if self.emulator.screen_position().alternate {
                VecDeque::new()
            } else {
                self.screen.marks.clone()
            },
        }
    }

    pub(super) fn screen_metadata(
        &mut self,
        cut: ScreenCut,
        generation: u64,
        attachment: &str,
        scrollback: usize,
        pageable: bool,
    ) -> Value {
        let tail = cut.rows + scrollback;
        let mut snapshot = json!({});
        if pageable && cut.history > scrollback {
            self.screen
                .pages
                .retain(|page| page.generation != generation || page.id != attachment);
            self.screen.pages.push_back(HistorySnapshot {
                generation,
                id: attachment.to_owned(),
                first: cut.start,
                count: cut.history - scrollback,
            });
            while self.screen.pages.len() > MAX_HISTORY_SNAPSHOTS {
                self.screen.pages.pop_front();
            }
            snapshot = json!({ "snapshotId": attachment, "snapshotTailLines": tail });
        }
        let marks = ScreenState {
            marks: cut.marks,
            ..Default::default()
        }
        .snapshot_marks(cut.start, cut.rows + cut.history, tail);
        if !marks.is_empty() {
            snapshot["snapshotCommandMarks"] = json!(marks);
        }
        snapshot
    }

    pub(super) fn forget_pages(&mut self, generation: u64) {
        self.screen.pages.retain(|p| p.generation != generation);
    }

    pub(super) fn screen_page(
        &self,
        generation: u64,
        snapshot_id: &str,
        params: &Map<String, Value>,
    ) -> Result<Value> {
        let Some(page) = self
            .screen
            .pages
            .iter()
            .find(|page| page.generation == generation && page.id == snapshot_id)
        else {
            return Ok(stale(snapshot_id));
        };
        let start = self.emulator.history_start();
        page.read_page(params, |index| {
            let absolute = page.first + index as u64;
            let offset = absolute.checked_sub(start)? as usize;
            if offset >= self.emulator.history_rows() {
                return None;
            }
            self.emulator.history_lines(offset..offset + 1).next()
        })
    }
}

// Only scrollback lines, never mutable viewport cells, are indexed. Reflow
// and clear invalidate the index. Trimming is checked at page read time.
pub(super) struct ScreenCut {
    rows: usize,
    history: usize,
    start: u64,
    marks: VecDeque<(u64, char)>,
}

struct HistorySnapshot {
    generation: u64,
    id: String,
    first: u64,
    count: usize,
}

pub(super) fn stale(snapshot_id: &str) -> Value {
    json!({
        "snapshotId": snapshot_id, "lines": [], "startLine": 0, "nextCursor": null,
        "done": true, "staleSnapshot": true,
    })
}

impl HistorySnapshot {
    fn read_page(
        &self,
        params: &Map<String, Value>,
        mut read: impl FnMut(usize) -> Option<String>,
    ) -> Result<Value> {
        let snapshot_id = &self.id;
        let end = if let Some(cursor) = params.get("cursor") {
            let cursor = cursor.as_str().unwrap_or_default();
            cursor
                .strip_prefix(snapshot_id)
                .and_then(|s| s.strip_prefix(':'))
                .and_then(|s| s.parse::<usize>().ok())
                .filter(|end| {
                    *end > 0 && *end <= self.count && cursor == format!("{snapshot_id}:{end}")
                })
                .ok_or_else(|| Error::new("Invalid terminal history cursor"))?
        } else {
            self.count
        };
        let count = params
            .get("lines")
            .map(|value| integer(value, "lines"))
            .transpose()?
            .unwrap_or(1)
            .clamp(1, 5_000) as usize;
        let mut bytes = 0;
        let mut lines = Vec::new();
        for index in (end.saturating_sub(count)..end).rev() {
            let Some(mut line) = read(index) else {
                if lines.is_empty() {
                    return Ok(stale(snapshot_id));
                }
                break;
            };
            line.truncate(line.floor_char_boundary(MAX_PAGE_TEXT_BYTES));
            bytes += encoded_len(&line).map_err(std::io::Error::from)? + 1;
            if !lines.is_empty() && bytes > MAX_PAGE_TEXT_BYTES {
                break;
            }
            lines.push(line);
        }
        lines.reverse();
        let start = end - lines.len();
        Ok(json!({
            "snapshotId": snapshot_id, "lines": lines, "startLine": start,
            "nextCursor": (start > 0).then(|| format!("{snapshot_id}:{start}")), "done": start == 0,
        }))
    }
}

pub(super) fn screen_text(session: &Session, history: usize) -> String {
    let total = session.emulator.screen_line_count();
    let start = total.saturating_sub(usize::from(session.meta.rows) + history);
    let mut result = String::new();
    for line in session.emulator.screen_lines(start..total) {
        result.push_str(&line);
        result.push('\n');
    }
    result.truncate(result.trim_end_matches('\n').len());
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::emulation::{FeedSource, TerminalEmulator};
    use alacritty_terminal::vte::Parser;
    use std::time::Duration;

    const PROMPT: &[u8] = b"\x1b]133;A\x07";

    fn feed(emulator: &mut AlacrittyEmulator, screen: &mut ScreenState, mut bytes: &[u8]) {
        let mut parser = Parser::<1024>::new();
        while !bytes.is_empty() {
            let mut observer = ShellObserver::default();
            let count = parser.advance_until_terminated(&mut observer, bytes);
            let start = emulator.history_start();
            emulator.feed(&bytes[..count], FeedSource::Live);
            bytes = &bytes[count..];
            if emulator.history_start() != start {
                screen.trim_history(emulator.history_start());
            }
            if let Some(ShellAction::Mark(mark, _)) = observer.action {
                screen.record_mark(emulator, mark);
            }
        }
    }

    #[test]
    fn parked_observer_ignores_bells_and_cwd_but_retains_prompt_boundaries() {
        let mut observer = ShellObserver {
            suppress_transient: true,
            ..Default::default()
        };
        let mut parser = Parser::<1024>::new();
        let transient = b"\x07\x1b]7;file://localhost/a%20path\x07";
        assert_eq!(
            parser.advance_until_terminated(&mut observer, transient),
            transient.len()
        );
        assert!(observer.action.is_none());
        assert_eq!(
            parser.advance_until_terminated(&mut observer, PROMPT),
            PROMPT.len()
        );
        assert!(matches!(observer.action, Some(ShellAction::Mark('A', _))));
    }

    #[test]
    fn screen_lines_preserve_spacing_and_visible_columns() {
        let mut emulator = AlacrittyEmulator::new(20, 4).unwrap();
        emulator.feed(
            "hello world  中   \r\n  indent  中 X \r\nA\tB  \r\n   ".as_bytes(),
            FeedSource::Live,
        );
        assert_eq!(
            emulator.screen_lines(0..4).collect::<Vec<_>>(),
            ["hello world  中", "  indent  中 X", "A       B", ""],
        );
    }

    #[test]
    fn overlong_osc7_is_ignored_and_later_shell_events_are_parsed() {
        let mut observer = ShellObserver::default();
        let mut parser = Parser::<1024>::new();
        let prefix = "file://host/";
        let limit = format!("{prefix}{}", "x".repeat(MAX_OSC7_URI_BYTES - prefix.len()));
        observer.osc_dispatch(&[b"7", limit.as_bytes()], true);
        assert!(matches!(observer.action.take(), Some(ShellAction::Cwd(_))));

        let output = format!("\x1b]7;{limit}x\x07\x1b]7;file://host/valid%20cwd\x07");
        let consumed = parser.advance_until_terminated(&mut observer, output.as_bytes());
        assert_eq!(consumed, output.len());
        assert!(
            matches!(observer.action, Some(ShellAction::Cwd(ref path)) if path == "/valid cwd")
        );

        let mut emulator = AlacrittyEmulator::new(20, 4).unwrap();
        emulator.feed(output.as_bytes(), FeedSource::Live);
        emulator.feed(format!("\x1b]7;{limit}x\x07").as_bytes(), FeedSource::Live);
        assert_eq!(emulator.labels().0, Some("/valid cwd"));
    }

    #[test]
    fn one_oversized_history_row_advances_the_cursor() {
        let page = HistorySnapshot {
            first: 0,
            generation: 1,
            id: "snap".into(),
            count: 2,
        };
        let lines = ["  older  中".into(), "\"".repeat(MAX_PAGE_TEXT_BYTES)];
        let read = |index: usize| lines.get(index).cloned();
        let result = page
            .read_page(json!({"lines": 10}).as_object().unwrap(), read)
            .map_err(|error| error.reply("test"))
            .unwrap();
        assert_eq!(result["lines"].as_array().unwrap().len(), 1);
        assert_eq!(
            result["lines"][0].as_str().unwrap().len(),
            MAX_PAGE_TEXT_BYTES
        );
        assert_eq!(result["nextCursor"], "snap:1");
        assert!(crate::protocol::encode(&result).is_ok());
        let result = page
            .read_page(json!({"cursor": "snap:1"}).as_object().unwrap(), read)
            .map_err(|error| error.reply("test"))
            .unwrap();
        assert_eq!(result["lines"], json!(["  older  中"]));
        assert_eq!(result["done"], true);
        assert_eq!(result["nextCursor"], Value::Null);
    }

    #[test]
    fn marks_follow_their_lines_past_the_scrollback_limit() {
        let mut emulator = AlacrittyEmulator::new(80, 24).unwrap();
        let mut screen = ScreenState::default();
        feed(&mut emulator, &mut screen, &b"\r\n".repeat(250));
        feed(&mut emulator, &mut screen, PROMPT);
        feed(&mut emulator, &mut screen, &b"\r\n".repeat(9_600));
        feed(&mut emulator, &mut screen, b"kept\x1b]133;C\x07");
        feed(&mut emulator, &mut screen, &b"\r\n".repeat(173));
        feed(&mut emulator, &mut screen, b"latest\x1b]133;D;0\x07");
        assert_eq!(emulator.history_rows(), 10_000);
        assert_eq!(emulator.history_start(), 0);

        feed(&mut emulator, &mut screen, &b"\r\n".repeat(500));
        let start = emulator.history_start();
        let total = emulator.screen_line_count();
        assert_eq!(start, 500);
        assert_eq!(screen.marks.len(), 2);
        let marks = screen.snapshot_marks(start, total, total);
        assert_eq!(
            marks,
            [
                json!({ "line": -674, "mark": "C" }),
                json!({ "line": -501, "mark": "D" }),
            ]
        );
        assert_eq!(
            emulator
                .screen_lines(total - 674..total - 673)
                .next()
                .unwrap(),
            "kept"
        );
        assert_eq!(
            emulator
                .screen_lines(total - 501..total - 500)
                .next()
                .unwrap(),
            "latest"
        );
    }

    #[test]
    fn row_resize_keeps_retained_marks_and_column_reflow_invalidates_them() {
        let mut emulator = AlacrittyEmulator::new(12, 3).unwrap();
        let mut screen = ScreenState::default();
        feed(
            &mut emulator,
            &mut screen,
            b"long wrapped line\r\n\x1b]133;C\x07",
        );
        feed(&mut emulator, &mut screen, &b"\r\n".repeat(10_000));
        feed(&mut emulator, &mut screen, PROMPT);

        emulator.resize(12, 2).unwrap();
        screen.resized(false, &emulator, 2);
        assert_eq!(emulator.history_start(), 1);
        assert_eq!(
            screen.snapshot_marks(1, 10_002, 10_002),
            [
                json!({ "line": -10_001, "mark": "C" }),
                json!({ "line": -1, "mark": "A" }),
            ]
        );

        emulator.resize(7, 2).unwrap();
        screen.resized(true, &emulator, 2);
        assert!(
            screen
                .snapshot_marks(emulator.history_start(), emulator.screen_line_count(), 2)
                .is_empty()
        );
        assert!(screen.marks.is_empty());
        feed(&mut emulator, &mut screen, PROMPT);
        assert_eq!(
            screen.snapshot_marks(emulator.history_start(), emulator.screen_line_count(), 2),
            [json!({ "line": -1, "mark": "A" })]
        );
    }

    #[test]
    fn wrap_and_tabs_trim_only_normal_history() {
        let mut emulator = AlacrittyEmulator::new(4, 3).unwrap();
        let mut screen = ScreenState::default();
        feed(&mut emulator, &mut screen, &b"\r\n".repeat(10_002));
        feed(
            &mut emulator,
            &mut screen,
            "abcdX\rabc中\rabcd\t".as_bytes(),
        );
        assert_eq!(emulator.history_start(), 3);
        feed(&mut emulator, &mut screen, b"\x1b[2;3r\x1b[3;1H\n");
        assert_eq!(emulator.history_start(), 3);
        feed(
            &mut emulator,
            &mut screen,
            b"\x1b[?1049h\n\n\n\x1b]133;A\x07\x1b[?1049l",
        );
        assert_eq!(emulator.history_start(), 3);
        assert!(screen.marks.is_empty());

        feed(&mut emulator, &mut screen, PROMPT);
        feed(&mut emulator, &mut screen, b"\x1b[3J");
        assert_eq!(emulator.history_start(), 10_003);
        assert_eq!(
            screen.snapshot_marks(10_003, 3, 3),
            [json!({ "line": -1, "mark": "A" })]
        );
    }

    #[test]
    fn one_hundred_osc_marks_are_fast_with_full_scrollback() {
        let mut emulator = AlacrittyEmulator::new(80, 24).unwrap();
        let mut screen = ScreenState::default();
        feed(&mut emulator, &mut screen, &b"history\r\n".repeat(10_023));
        assert_eq!(emulator.history_rows(), 10_000);
        let marks = PROMPT.repeat(100);

        let now = Instant::now();
        feed(&mut emulator, &mut screen, &marks);
        let elapsed = now.elapsed();
        assert_eq!(screen.marks.len(), 100);
        assert!(
            elapsed < Duration::from_millis(100),
            "100 OSC marks took {elapsed:?}"
        );
    }
}
