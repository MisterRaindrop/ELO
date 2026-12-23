//! Alacritty-backed authority. It applies synchronized writes immediately to
//! the headless grid and records the presentation mode for the renderer.

mod ansi;

use std::time::Duration;

use alacritty_terminal::event::VoidListener;
use alacritty_terminal::grid::{Dimensions, Grid};
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::cell::{Cell, Flags};
use alacritty_terminal::term::{Config, Term, TermMode};
use alacritty_terminal::vte::ansi::{
    Attr, CharsetIndex, ClearMode, CursorShape, CursorStyle, Handler, Hyperlink, KeyboardModes,
    KeyboardModesApplyBehavior, LineClearMode, Mode, ModifyOtherKeys, NamedPrivateMode,
    PrivateMode, Processor, Rgb, StandardCharset, TabulationClearMode, Timeout,
};
use elo_protocol::error::{CoreError, CoreResult};
use serde::{Deserialize, Serialize};

use crate::scheduler::Utf8Stream;

pub const MIRROR_SCROLLBACK: usize = 10_000;
const ESCAPE_TAIL_LIMIT: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScreenSize {
    #[serde(alias = "cols")]
    pub columns: u16,
    pub rows: u16,
}

impl Default for ScreenSize {
    fn default() -> Self {
        Self {
            columns: 80,
            rows: 24,
        }
    }
}

impl ScreenSize {
    pub fn validate(self) -> CoreResult<Self> {
        if !(2..=1000).contains(&self.columns) || !(1..=500).contains(&self.rows) {
            return Err(CoreError::invalid_argument("Invalid terminal dimensions"));
        }
        Ok(self)
    }
}

impl Dimensions for ScreenSize {
    fn columns(&self) -> usize {
        self.columns.into()
    }

    fn screen_lines(&self) -> usize {
        self.rows.into()
    }

    fn total_lines(&self) -> usize {
        self.screen_lines()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenSnapshot {
    pub size: ScreenSize,
    pub ansi: String,
    pub text: String,
    pub osc7_path: Option<String>,
    pub synchronized_output_mode: bool,
    pub scrollback_rows: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_utf8: Vec<u8>,
}

pub struct AuthorityScreen {
    size: ScreenSize,
    scrollback: usize,
    parser: Processor<NoPresentationTimeout>,
    state: ScreenState,
    decoder: Utf8Stream,
    tail: EscapeTail,
    cwd: Option<String>,
}

impl AuthorityScreen {
    pub fn new(columns: u16, rows: u16, scrollback: usize) -> CoreResult<Self> {
        let size = ScreenSize { columns, rows }.validate()?;
        if scrollback > MIRROR_SCROLLBACK {
            return Err(CoreError::invalid_argument(
                "Terminal scrollback exceeds 10000 rows",
            ));
        }
        let config = Config {
            scrolling_history: scrollback,
            kitty_keyboard: true,
            ..Config::default()
        };
        Ok(Self {
            size,
            scrollback,
            parser: Processor::new(),
            state: ScreenState {
                term: Term::new(config, &size, VoidListener),
                normal: None,
                region: (1, size.screen_lines()),
                synchronized: false,
                modify_other_keys: None,
                pixel_mouse: false,
                x10_mouse: false,
                charset: CharsetIndex::G0,
            },
            decoder: Utf8Stream::default(),
            tail: EscapeTail::default(),
            cwd: None,
        })
    }

    pub fn size(&self) -> ScreenSize {
        self.size
    }

    pub fn scrollback_cap(&self) -> usize {
        self.scrollback
    }

    pub fn resize(&mut self, columns: u16, rows: u16) -> CoreResult<()> {
        let size = ScreenSize { columns, rows }.validate()?;
        if size != self.size {
            self.state.term.resize(size);
            if let Some(normal) = &mut self.state.normal {
                normal.resize::<alacritty_terminal::vte::ansi::Color>(
                    true,
                    size.screen_lines(),
                    size.columns(),
                );
            }
            self.state.region = (1, size.screen_lines());
            self.size = size;
        }
        Ok(())
    }

    /// The returned text contains complete decoded scalars and is suitable for
    /// delivery. OSC 7 changes are reported in the order they were parsed.
    pub fn feed(&mut self, bytes: &[u8]) -> ScreenOutput {
        let text = self.decoder.push(bytes);
        self.apply(text)
    }

    pub(crate) fn finish(&mut self) -> ScreenOutput {
        let text = self.decoder.finish();
        self.apply(text.to_owned())
    }

    fn apply(&mut self, text: String) -> ScreenOutput {
        let mut cwd_changes = Vec::new();
        self.tail
            .advance(&text, &mut self.cwd, &mut cwd_changes, |chunk| {
                self.parser.advance(&mut self.state, chunk);
            });
        ScreenOutput { text, cwd_changes }
    }

    pub fn osc7_path(&self) -> Option<&str> {
        self.cwd.as_deref()
    }

    pub fn synchronized_output_mode(&self) -> bool {
        self.state.synchronized
    }

    pub fn bracketed_paste_mode(&self) -> bool {
        self.state.term.mode().contains(TermMode::BRACKETED_PASTE)
    }

    pub fn cursor(&self) -> (usize, usize) {
        let point = self.state.term.grid().cursor.point;
        (point.column.0, point.line.0 as usize)
    }

    pub fn viewport(&self) -> Vec<String> {
        let grid = self.state.term.grid();
        (0..grid.screen_lines() as i32)
            .map(|line| line_text(grid, line))
            .collect()
    }

    /// The most recent retained primary-buffer rows, oldest first.
    pub fn scrollback(&self, lines: usize) -> Vec<String> {
        let grid = self
            .state
            .normal
            .as_ref()
            .unwrap_or_else(|| self.state.term.grid());
        let count = lines.min(grid.history_size()) as i32;
        (-count..0).map(|line| line_text(grid, line)).collect()
    }

    pub fn screen_text(&self, history_lines: usize) -> String {
        let grid = self.state.term.grid();
        let first = -(history_lines.min(grid.history_size()) as i32);
        let text = (first..grid.screen_lines() as i32)
            .map(|line| line_text(grid, line))
            .collect::<Vec<_>>()
            .join("\n");
        text.trim_end_matches('\n').to_owned()
    }

    pub fn snapshot_ansi(&self, history_lines: usize) -> String {
        ansi::serialize(&self.state, self.cwd.as_deref(), &self.tail, history_lines)
    }

    pub fn snapshot(&self, history_lines: usize) -> ScreenSnapshot {
        let history = self
            .state
            .normal
            .as_ref()
            .unwrap_or_else(|| self.state.term.grid());
        ScreenSnapshot {
            size: self.size,
            ansi: self.snapshot_ansi(history_lines),
            text: self.screen_text(history_lines),
            osc7_path: self.cwd.clone(),
            synchronized_output_mode: self.state.synchronized,
            scrollback_rows: history.history_size().min(history_lines),
            pending_utf8: self.decoder.pending().to_vec(),
        }
    }

    pub fn from_snapshot(snapshot: &ScreenSnapshot, scrollback: usize) -> CoreResult<Self> {
        let mut screen = Self::new(snapshot.size.columns, snapshot.size.rows, scrollback)?;
        screen.feed(snapshot.ansi.as_bytes());
        screen.cwd.clone_from(&snapshot.osc7_path);
        screen.state.synchronized = snapshot.synchronized_output_mode;
        if !screen.decoder.restore_pending(&snapshot.pending_utf8) {
            return Err(CoreError::invalid_argument(
                "Invalid UTF-8 prefix in terminal snapshot",
            ));
        }
        Ok(screen)
    }
}

#[derive(Debug, Default)]
pub struct ScreenOutput {
    pub text: String,
    pub cwd_changes: Vec<String>,
}

fn line_text(grid: &Grid<Cell>, line: i32) -> String {
    let row = &grid[Line(line)];
    let mut text = String::new();
    for col in 0..grid.columns() {
        let cell = &row[Column(col)];
        if cell
            .flags
            .intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER)
        {
            continue;
        }
        text.push(if cell.c == '\t' { ' ' } else { cell.c });
        if let Some(extra) = cell.zerowidth() {
            text.extend(extra);
        }
    }
    text.truncate(text.trim_end_matches(' ').len());
    text
}

/// The host in an OSC 7 report is descriptive. Strip the drive's leading
/// slash only for local reports, on every platform as the desktop mirror does.
pub fn osc7_path(uri: &str) -> Option<String> {
    let uri = uri.strip_prefix("file://")?;
    if uri.contains(['\r', '\n', '\u{2028}', '\u{2029}']) {
        return None;
    }
    let (host, _) = uri.split_once('/')?;
    let mut bytes = uri.as_bytes()[host.len()..].iter().copied();
    let mut path = Vec::with_capacity(bytes.len());
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let high = (bytes.next()? as char).to_digit(16)?;
            let low = (bytes.next()? as char).to_digit(16)?;
            path.push((high * 16 + low) as u8);
        } else {
            path.push(byte);
        }
    }
    let mut path = String::from_utf8(path).ok()?;
    if path.contains(['\0', '\r', '\n']) {
        return None;
    }
    if (host.is_empty() || host.eq_ignore_ascii_case("localhost"))
        && matches!(
            path.as_bytes(),
            [b'/', b'a'..=b'z' | b'A'..=b'Z', b':', b'/', ..]
        )
    {
        path.remove(0);
    }
    Some(path)
}

#[derive(Clone, Copy, Default)]
enum EscapeState {
    #[default]
    Ground,
    Escape,
    Intermediate,
    Csi,
    Osc,
    String,
}

#[derive(Default)]
struct EscapeTail {
    state: EscapeState,
    pending: String,
    chars: usize,
    discarded: bool,
}

impl EscapeTail {
    fn clear(&mut self, state: EscapeState) {
        self.pending.clear();
        self.chars = 0;
        self.state = state;
        self.discarded = false;
    }

    fn advance(
        &mut self,
        text: &str,
        cwd: &mut Option<String>,
        changes: &mut Vec<String>,
        mut parse: impl FnMut(&[u8]),
    ) {
        use EscapeState::*;
        if matches!(self.state, Ground) && !text.as_bytes().contains(&0x1b) {
            parse(text.as_bytes());
            return;
        }
        let mut start = 0;
        for (offset, ch) in text.char_indices() {
            let end = offset + ch.len_utf8();
            let discarded = self.discarded;
            if matches!(self.state, Osc) && matches!(ch, '\x07' | '\x1b') && !discarded {
                if let Some(path) = self.pending.strip_prefix("\x1b]7;").and_then(osc7_path) {
                    if cwd.as_ref() != Some(&path) {
                        cwd.replace(path.clone());
                        changes.push(path);
                    }
                }
            }
            let state = match (self.state, ch) {
                (_, '\x18' | '\x1a') | (Osc, '\x07') => Ground,
                (_, '\x1b') => {
                    self.clear(Escape);
                    Escape
                }
                (Escape, '[') => Csi,
                (Escape, ']') => Osc,
                (Escape, 'P' | 'X' | '^' | '_') => String,
                (Escape, '\x20'..='\x2f') => Intermediate,
                (Escape | Intermediate, '\x30'..='\x7e') | (Csi, '\x40'..='\x7e') => Ground,
                (state, _) => state,
            };
            self.state = state;
            if discarded && ch != '\x1b' {
                start = end;
            }
            if matches!(state, Ground) {
                self.clear(Ground);
                continue;
            }
            if self.discarded {
                continue;
            }
            self.chars += ch.len_utf16();
            if self.chars > ESCAPE_TAIL_LIMIT {
                // VTE's OSC buffer grows dynamically. Cancel an oversized
                // escape in the mirror and ignore its remainder until resync.
                parse(&text.as_bytes()[start..offset]);
                parse(b"\x18");
                self.pending.clear();
                self.discarded = true;
                start = end;
            } else {
                self.pending.push(ch);
            }
        }
        parse(&text.as_bytes()[start..]);
    }
}

#[derive(Default)]
struct NoPresentationTimeout;

impl Timeout for NoPresentationTimeout {
    fn set_timeout(&mut self, _: Duration) {}
    fn clear_timeout(&mut self) {}
    fn pending_timeout(&self) -> bool {
        false
    }
}

struct ScreenState {
    term: Term<VoidListener>,
    // Term keeps the inactive buffer private. Take a copy at the alternate
    // screen switch and perform the same primary reflow on later resizes.
    normal: Option<Grid<Cell>>,
    region: (usize, usize),
    synchronized: bool,
    modify_other_keys: Option<ModifyOtherKeys>,
    pixel_mouse: bool,
    x10_mouse: bool,
    charset: CharsetIndex,
}

impl ScreenState {
    fn private_mode(&mut self, mode: PrivateMode, enabled: bool) {
        use NamedPrivateMode::*;
        let mode = match mode {
            PrivateMode::Unknown(47 | 1047) => SwapScreenAndSetRestoreCursor.into(),
            mode => mode,
        };
        match mode {
            PrivateMode::Named(SyncUpdate) => self.synchronized = enabled,
            PrivateMode::Named(SwapScreenAndSetRestoreCursor)
                if enabled && self.normal.is_none() =>
            {
                let mut normal = self.term.grid().clone();
                normal.saved_cursor = normal.cursor.clone();
                self.normal = Some(normal);
            }
            PrivateMode::Named(SwapScreenAndSetRestoreCursor) if !enabled => self.normal = None,
            PrivateMode::Named(ColumnMode) => self.region = (1, self.term.screen_lines()),
            PrivateMode::Unknown(1016) => self.pixel_mouse = enabled,
            PrivateMode::Unknown(9) => self.x10_mouse = enabled,
            PrivateMode::Named(SgrMouse | Utf8Mouse) if enabled => self.pixel_mouse = false,
            PrivateMode::Named(
                ReportMouseClicks | ReportCellMouseMotion | ReportAllMouseMotion,
            ) if enabled => {
                self.x10_mouse = false;
            }
            _ => {}
        }
        if enabled {
            self.term.set_private_mode(mode);
        } else {
            self.term.unset_private_mode(mode);
        }
    }
}

macro_rules! forward_to_term {
    ($($name:ident($($arg:ident : $ty:ty),*)),* $(,)?) => {
        $(fn $name(&mut self, $($arg: $ty),*) {
            self.term.$name($($arg),*);
        })*
    };
}

impl Handler for ScreenState {
    forward_to_term! {
        input(c: char), goto(line: i32, col: usize), goto_line(line: i32), goto_col(col: usize),
        insert_blank(count: usize), move_up(rows: usize), move_down(rows: usize),
        move_forward(cols: usize), move_backward(cols: usize), move_down_and_cr(rows: usize),
        move_up_and_cr(rows: usize), put_tab(count: u16), backspace(), carriage_return(),
        linefeed(), substitute(), newline(), set_horizontal_tabstop(), scroll_up(lines: usize),
        scroll_down(lines: usize), insert_blank_lines(lines: usize), delete_lines(lines: usize),
        erase_chars(count: usize), delete_chars(count: usize), move_backward_tabs(count: u16),
        move_forward_tabs(count: u16), save_cursor_position(), restore_cursor_position(),
        clear_line(mode: LineClearMode), clear_screen(mode: ClearMode), clear_tabs(mode: TabulationClearMode),
        reverse_index(), terminal_attribute(attr: Attr), set_mode(mode: Mode), unset_mode(mode: Mode),
        set_keypad_application_mode(), unset_keypad_application_mode(),
        configure_charset(index: CharsetIndex, charset: StandardCharset), set_color(index: usize, color: Rgb),
        reset_color(index: usize), decaln(), set_hyperlink(link: Option<Hyperlink>),
        set_cursor_style(style: Option<CursorStyle>), set_cursor_shape(shape: CursorShape),
        push_keyboard_mode(mode: KeyboardModes), pop_keyboard_modes(count: u16),
        set_keyboard_mode(mode: KeyboardModes, behavior: KeyboardModesApplyBehavior),
    }

    fn set_active_charset(&mut self, index: CharsetIndex) {
        self.charset = index;
        self.term.set_active_charset(index);
    }

    fn set_modify_other_keys(&mut self, mode: ModifyOtherKeys) {
        self.modify_other_keys = Some(mode);
    }

    fn set_scrolling_region(&mut self, top: usize, bottom: Option<usize>) {
        let rows = self.term.screen_lines();
        let bottom = bottom.unwrap_or(rows).min(rows);
        if (1..bottom).contains(&top) {
            self.region = (top, bottom);
            self.term.set_scrolling_region(top, Some(bottom));
        }
    }

    fn set_private_mode(&mut self, mode: PrivateMode) {
        self.private_mode(mode, true);
    }

    fn unset_private_mode(&mut self, mode: PrivateMode) {
        self.private_mode(mode, false);
    }

    fn reset_state(&mut self) {
        self.term.reset_state();
        self.normal = None;
        self.region = (1, self.term.screen_lines());
        self.synchronized = false;
        self.modify_other_keys = None;
        self.pixel_mouse = false;
        self.x10_mouse = false;
        self.charset = CharsetIndex::G0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_osc7_and_rejects_malformed_file_uris() {
        for (uri, path) in [
            (
                "file:///C:/Users/A%20B/src/a%23b",
                Some("C:/Users/A B/src/a#b"),
            ),
            ("file://LoCaLhOsT/D:/repo", Some("D:/repo")),
            ("file://devbox/C:/src", Some("/C:/src")),
            ("file://devbox/srv/中文;dir", Some("/srv/中文;dir")),
            ("file:///C:/bad%00path", None),
            ("file:///bad%0Apath", None),
            ("file:///bad%FFpath", None),
            ("file:///bad%2", None),
            ("file://hostname", None),
        ] {
            assert_eq!(osc7_path(uri).as_deref(), path, "{uri}");
        }
        let mut screen = AuthorityScreen::new(10, 3, 5).unwrap();
        screen.feed(b"\x1b]7;file://localhost/home/a%2");
        assert_eq!(screen.osc7_path(), None);
        let changes = screen.feed(b"0b\x1b").cwd_changes;
        assert_eq!(changes, ["/home/a b"]);
        screen.feed(b"\\\x1b]7;file:///ignored\x18");
        assert_eq!(screen.osc7_path(), Some("/home/a b"));
    }

    #[test]
    fn scrollback_resize_and_snapshot_round_trip_with_wide_cells_and_sgr() {
        let mut screen = AuthorityScreen::new(12, 4, 3).unwrap();
        for n in 0..9 {
            screen.feed(format!("line {n}\r\n").as_bytes());
        }
        assert_eq!(screen.scrollback(10), ["line 3", "line 4", "line 5"]);
        screen.resize(8, 3).unwrap();
        screen.feed("\r\x1b[31m界😀e\u{301}Z\x1b[0m\x1b[?2004h".as_bytes());
        let snapshot = screen.snapshot(MIRROR_SCROLLBACK);
        assert_eq!(
            snapshot.size,
            ScreenSize {
                columns: 8,
                rows: 3
            }
        );
        assert!(snapshot.text.contains("界😀e\u{301}Z"));
        assert!(snapshot.ansi.contains("[0;31m"));
        let replay = AuthorityScreen::from_snapshot(&snapshot, 3).unwrap();
        assert_eq!(screen.screen_text(3), replay.screen_text(3));
        assert_eq!(screen.scrollback(3), replay.scrollback(3));
        assert_eq!(screen.cursor(), replay.cursor());
        assert!(replay.bracketed_paste_mode());
    }

    #[test]
    fn snapshot_restores_alternate_screen_sync_and_split_escape_then_returns_to_shell() {
        let mut screen = AuthorityScreen::new(10, 4, 5).unwrap();
        screen.feed(b"shell\r\n$ \x1b[?1049h\x1b[Hfull-screen\x1b[?2026h\x1b[");
        let snapshot = screen.snapshot(5);
        assert!(snapshot.synchronized_output_mode);
        assert!(snapshot.ansi.ends_with("\x1b["));
        let mut replay = AuthorityScreen::from_snapshot(&snapshot, 5).unwrap();
        assert_eq!(screen.viewport(), replay.viewport());
        assert!(replay.synchronized_output_mode());
        for target in [&mut screen, &mut replay] {
            target.feed(b"2;2H*\x1b[?2026l\x1b[?1049l");
        }
        assert_eq!(screen.viewport(), replay.viewport());
        assert_eq!(replay.screen_text(0), "shell\n$");
        assert!(!replay.synchronized_output_mode());
    }

    #[test]
    fn retains_a_split_utf8_scalar_in_an_authority_snapshot() {
        let mut screen = AuthorityScreen::new(10, 2, 0).unwrap();
        screen.feed(b"x\xf0\x9f");
        let snapshot = screen.snapshot(0);
        let mut replay = AuthorityScreen::from_snapshot(&snapshot, 0).unwrap();
        assert_eq!(replay.feed(b"\x98\x80y").text, "😀y");
        assert_eq!(replay.screen_text(0), "x😀y");
    }

    #[test]
    fn cancels_oversized_osc_without_printing_the_payload() {
        let mut screen = AuthorityScreen::new(10, 2, 0).unwrap();
        screen.feed(b"x\x1b]7;file:///");
        screen.feed("a".repeat(5000).as_bytes());
        screen.feed(b"discarded\x07y\x1b]7;file:///cwd\x07");
        assert_eq!(screen.screen_text(0), "xy");
        assert_eq!(screen.osc7_path(), Some("/cwd"));
    }
}
