use super::escapes::{OscStream, update_tail};
use super::width::Cluster;
use super::{
    FeedEvents, FeedSource, MIN_COLUMNS, Modes, MouseMode, Snapshot, SnapshotCapture,
    TerminalEmulator, TerminalState, Utf8Stream, valid_size,
};
use alacritty_terminal::event::VoidListener;
use alacritty_terminal::grid::{Dimensions, Grid};
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::cell::{Cell, Flags};
use alacritty_terminal::term::{Config, Term, TermMode};
use alacritty_terminal::vte::ansi::{
    Attr, CharsetIndex, ClearMode, Color, CursorShape, CursorStyle, Handler, Hyperlink,
    KeyboardModes, KeyboardModesApplyBehavior, LineClearMode, Mode, ModifyOtherKeys,
    NamedPrivateMode, PrivateMode, Processor, Rgb, StandardCharset, TabulationClearMode, Timeout,
};
use std::ops::Range;
use std::time::Duration;
use std::{io, mem};
use unicode_width::UnicodeWidthChar;

// Alacritty uses ' ' for both a null cell and a printed space. xterm's reflow
// needs to distinguish them even after a row has moved or been resized.
// Bit 15 is unused in the pinned alacritty_terminal version.
pub(super) const WRITTEN_SPACE: Flags = Flags::from_bits_retain(1 << 15);

#[derive(Clone, Copy)]
struct Size(u16, u16);

impl Dimensions for Size {
    fn columns(&self) -> usize {
        self.0.max(MIN_COLUMNS).into()
    }
    fn screen_lines(&self) -> usize {
        self.1.into()
    }
    fn total_lines(&self) -> usize {
        self.screen_lines()
    }
}

// Synchronized output batches presentation. This headless adapter always applies input to its grid.
#[derive(Default)]
struct NoPresentationTimeout;

impl Timeout for NoPresentationTimeout {
    fn set_timeout(&mut self, _: Duration) {}
    fn clear_timeout(&mut self) {}
    fn pending_timeout(&self) -> bool {
        false
    }
}

pub struct AlacrittyEmulator {
    parser: Processor<NoPresentationTimeout>,
    pub(super) backend: Backend,
    pub(super) utf8: Utf8Stream,
    pub(super) osc: OscStream,
    pub(super) tail: String,
}

// Replay deliberately suppresses side effects. At a live cut the suffix of
// an outstanding OSC must still be able to complete a report or shell mark.
#[cfg(unix)]
#[derive(serde::Serialize, serde::Deserialize)]
pub(crate) struct LiveParser {
    pub(crate) modes: u32,
    osc: OscStream,
    trimmed: u64,
}

#[cfg(unix)]
impl AlacrittyEmulator {
    pub(crate) fn live_parser(&self) -> LiveParser {
        LiveParser {
            modes: self.backend.term.mode().bits(),
            osc: self.osc.clone(),
            trimmed: self.history_start(),
        }
    }

    pub(crate) fn restore_live(
        &mut self,
        snapshot: &Snapshot,
        state: LiveParser,
    ) -> io::Result<()> {
        super::snapshot::restore(
            self,
            snapshot,
            Some(TermMode::from_bits_retain(state.modes)),
        )?;
        self.resume_parser(state);
        Ok(())
    }

    fn resume_parser(&mut self, state: LiveParser) {
        self.osc = state.osc;
        self.backend.normal_trimmed = state.trimmed;
    }

    pub(crate) fn pending_escape(&self) -> &[u8] {
        self.tail.as_bytes()
    }
}

pub(super) const SCROLLBACK_ROWS: usize = 10_000;

pub(crate) struct ScreenPosition {
    pub line: usize,
    pub trimmed: u64,
    pub alternate: bool,
}

impl AlacrittyEmulator {
    pub fn new(cols: u16, rows: u16) -> io::Result<Self> {
        check_size(cols, rows)?;
        Ok(Self {
            parser: Processor::default(),
            backend: Backend {
                term: Term::new(
                    Config {
                        scrolling_history: SCROLLBACK_ROWS,
                        kitty_keyboard: true,
                        ..Config::default()
                    },
                    &Size(cols, rows),
                    VoidListener,
                ),
                normal: None,
                normal_trimmed: 0,
                cluster: Cluster::default(),
                explicit_linefeed: false,
                mouse: MouseMode::None,
                encoding: MouseEncoding::Default,
                modify_other_keys: None,
                scroll_region: (1, usize::from(rows)),
                saved: SavedModes::default(),
                normal_saved: SavedModes::default(),
                normal_region: (1, usize::from(rows)),
                active_charset: CharsetIndex::G0,
                synchronized_output_mode: false,
            },
            utf8: Utf8Stream::default(),
            osc: OscStream::default(),
            tail: String::new(),
        })
    }
    pub(crate) fn modes(&self) -> Modes {
        self.backend.modes()
    }

    pub(crate) fn labels(&self) -> (Option<&str>, Option<&str>) {
        (self.osc.cwd.as_deref(), self.osc.title.as_deref())
    }

    pub(crate) fn set_cwd(&mut self, cwd: String) {
        self.osc.cwd = Some(cwd);
    }

    pub(crate) fn history_rows(&self) -> usize {
        self.backend
            .normal
            .as_ref()
            .unwrap_or(self.backend.term.grid())
            .history_size()
    }

    pub(crate) fn history_start(&self) -> u64 {
        self.backend.normal_trimmed
    }

    pub(crate) fn screen_position(&self) -> ScreenPosition {
        let grid = self.backend.term.grid();
        ScreenPosition {
            line: absolute_y(grid),
            trimmed: self.history_start(),
            alternate: self.backend.normal.is_some(),
        }
    }

    pub(crate) fn screen_lines(&self, range: Range<usize>) -> impl Iterator<Item = String> + '_ {
        let grid = self.backend.term.grid();
        let first = grid.topmost_line().0;
        range.map(move |offset| {
            super::snapshot::line_text(&grid[Line(first + offset as i32)], grid.columns())
        })
    }

    pub(crate) fn history_lines(
        &self,
        range: Range<usize>,
    ) -> impl DoubleEndedIterator<Item = String> + '_ {
        let grid = self
            .backend
            .normal
            .as_ref()
            .unwrap_or(self.backend.term.grid());
        let first = grid.topmost_line().0;
        range.map(move |offset| {
            super::snapshot::line_text(&grid[Line(first + offset as i32)], grid.columns())
        })
    }

    pub(crate) fn screen_line_count(&self) -> usize {
        self.backend.term.grid().total_lines()
    }

    pub(crate) fn wire_snapshot(&self, history: usize) -> Snapshot {
        super::snapshot::export_with_history(self, history)
    }

    pub(crate) fn snapshot_capture(&self, history: usize) -> SnapshotCapture {
        SnapshotCapture::capture(self, history)
    }

    pub(crate) fn capture(&self, history: usize, escapes: bool) -> String {
        super::snapshot::capture(self.backend.term.grid(), history, escapes)
    }

    /// OCKL output records contain complete decoded text. An in-memory UTF-8 carry from
    /// the checkpoint is already represented in the first such record's decoded scalar.
    pub(crate) fn feed_history_text(&mut self, text: &str) -> FeedEvents {
        if !text.is_empty() {
            self.utf8 = Utf8Stream::default();
            return self.feed(text.as_bytes(), FeedSource::Replay);
        }
        FeedEvents::default()
    }

    pub(crate) fn replay_snapshot(&mut self, snapshot: &Snapshot) -> io::Result<Vec<FeedEvents>> {
        super::snapshot::restore(self, snapshot, None)
    }
}

fn check_size(cols: u16, rows: u16) -> io::Result<()> {
    if !valid_size(cols, rows) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid terminal dimensions",
        ));
    }
    Ok(())
}

impl AlacrittyEmulator {
    fn feed_text(&mut self, text: &str, source: FeedSource) -> FeedEvents {
        let (events, parser_input) = self.osc.scan(text, source);
        update_tail(&mut self.tail, text);
        // Escape/control boundaries end a grapheme even when the ANSI command has no Handler method.
        let parser_input = parser_input.as_bytes();
        let mut start = 0;
        for (index, &byte) in parser_input.iter().enumerate() {
            if byte < 0x20 {
                self.parser
                    .advance(&mut self.backend, &parser_input[start..index]);
                self.backend.cluster = Cluster::default();
                start = index;
                // VTE dispatches ESC D and ESC E through linefeed too. xterm only
                // clears a continuation on an explicit LF, VT, or FF.
                if matches!(byte, 0x0a..=0x0c) {
                    self.backend.explicit_linefeed = true;
                    self.parser
                        .advance(&mut self.backend, &parser_input[index..=index]);
                    self.backend.explicit_linefeed = false;
                    start += 1;
                }
            }
        }
        self.parser
            .advance(&mut self.backend, &parser_input[start..]);
        events
    }

    pub(crate) fn feed_live(&mut self, bytes: &[u8]) -> (String, FeedEvents) {
        let text = self.utf8.push(bytes);
        let events = self.feed_text(&text, FeedSource::Live);
        (text, events)
    }
}

impl TerminalEmulator for AlacrittyEmulator {
    fn feed(&mut self, bytes: &[u8], source: FeedSource) -> FeedEvents {
        let text = self.utf8.push(bytes);
        self.feed_text(&text, source)
    }

    fn resize(&mut self, cols: u16, rows: u16) -> io::Result<()> {
        check_size(cols, rows)?;
        let size = Size(cols, rows);
        let backend = &mut self.backend;
        let term = &mut backend.term;
        if term.columns() == size.columns() && term.screen_lines() == size.screen_lines() {
            return Ok(());
        }
        // Resize Term's tabs, margins and damage information independently of xterm's reflow.
        let viewport = Grid::new(term.screen_lines(), term.columns(), 0);
        let mut active = mem::replace(term.grid_mut(), viewport);
        term.resize(size);
        let (cols, rows) = (size.columns(), size.screen_lines());
        let active_trimmed = super::resize::resize(
            &mut active,
            &mut backend.saved,
            cols,
            rows,
            backend.normal.is_none(),
        );
        *term.grid_mut() = active;
        let normal_trimmed = match &mut backend.normal {
            Some(normal) => {
                super::resize::resize(normal, &mut backend.normal_saved, cols, rows, true)
            }
            None => active_trimmed,
        };
        backend.normal_trimmed += normal_trimmed as u64;
        backend.scroll_region = (1, rows);
        backend.normal_region = backend.scroll_region;
        Ok(())
    }

    fn clear_scrollback(&mut self) {
        let grid = self.backend.term.grid_mut();
        let line = grid.cursor.point.line;
        if line == Line(0) && grid.history_size() == 0 {
            return;
        }
        if self.backend.normal.is_none() {
            self.backend.normal_trimmed += absolute_y(grid) as u64;
        }
        let row = grid[line].clone();
        let cursor = grid.cursor.clone();
        let saved = grid.saved_cursor.clone();
        grid.reset::<Color>();
        grid[Line(0)] = row;
        grid.cursor = cursor;
        grid.cursor.point.line = Line(0);
        grid.saved_cursor = saved;
        self.backend.saved.first_wrapped = false;
        self.backend.cluster = Cluster::default();
    }

    fn state(&self) -> TerminalState {
        super::snapshot::state(self)
    }

    fn export_snapshot(&self) -> Snapshot {
        super::snapshot::export(self)
    }

    fn restore_snapshot(&mut self, snapshot: &Snapshot) -> std::io::Result<()> {
        self.replay_snapshot(snapshot).map(drop)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Default)]
enum MouseEncoding {
    #[default]
    Default,
    Sgr,
    SgrPixels,
}

#[derive(Clone, Copy)]
pub(super) struct SavedModes {
    pub origin: bool,
    pub wrap: bool,
    pub absolute_y: usize,
    pub first_wrapped: bool,
    charset: CharsetIndex,
}

impl Default for SavedModes {
    fn default() -> Self {
        Self {
            origin: false,
            wrap: true,
            absolute_y: 0,
            first_wrapped: false,
            charset: CharsetIndex::G0,
        }
    }
}

pub(super) struct Backend {
    pub term: Term<VoidListener>,
    /// Own the inactive primary grid while Term runs the alternate screen.
    pub normal: Option<Grid<Cell>>,
    /// Primary rows discarded from the head, independent of the capped history size.
    normal_trimmed: u64,
    cluster: Cluster,
    explicit_linefeed: bool,
    mouse: MouseMode,
    encoding: MouseEncoding,
    modify_other_keys: Option<u16>,
    pub scroll_region: (usize, usize),
    pub normal_region: (usize, usize),
    pub saved: SavedModes,
    pub normal_saved: SavedModes,
    active_charset: CharsetIndex,
    pub synchronized_output_mode: bool,
}

impl Backend {
    fn count_history_scroll(&mut self) {
        let grid = self.term.grid();
        if self.normal.is_none()
            && self.scroll_region.0 == 1
            && grid.cursor.point.line.0 + 1 == self.scroll_region.1 as i32
            && grid.history_size() == SCROLLBACK_ROWS
        {
            self.normal_trimmed += 1;
        }
    }

    fn input_glyph(&mut self, glyph: char, width: usize) {
        let cursor = &self.term.grid().cursor;
        if (cursor.input_needs_wrap || cursor.point.column.0 + width > self.term.columns())
            && self.wrap()
        {
            self.count_history_scroll();
        }
        self.term.input(glyph);
    }

    pub(super) fn modes(&self) -> Modes {
        let mode = self.term.mode();
        let alternate = self.normal.is_some();
        Modes {
            bracketed_paste: mode.contains(TermMode::BRACKETED_PASTE),
            mouse_tracking: self.mouse != MouseMode::None,
            mouse_tracking_mode: Some(self.mouse),
            sgr_mouse_mode: self.encoding == MouseEncoding::Sgr,
            sgr_mouse_pixels_mode: self.encoding == MouseEncoding::SgrPixels,
            application_cursor: !alternate && mode.contains(TermMode::APP_CURSOR),
            alternate_screen: alternate,
            kitty_keyboard_flags: ((mode.bits() & TermMode::KITTY_KEYBOARD_PROTOCOL.bits())
                >> TermMode::DISAMBIGUATE_ESC_CODES.bits().trailing_zeros())
                as u16,
            modify_other_keys: self.modify_other_keys,
        }
    }

    pub(super) fn wrap(&self) -> bool {
        self.term.mode().contains(TermMode::LINE_WRAP)
    }

    fn screen_switch(&mut self, mode: u16, entering: bool) {
        if entering && self.normal.is_none() {
            if mode == 1049 {
                self.save_cursor_position();
            }
            let normal = mem::replace(self.term.grid_mut(), Grid::new(1, 2, 0));
            let cursor = normal.cursor.clone();
            self.normal = Some(normal);
            self.normal_saved = self.saved;
            self.normal_region = self.scroll_region;
            self.term.swap_alt();
            let region = (1, self.term.screen_lines());
            self.term.set_scrolling_region(region.0, Some(region.1));
            let grid = self.term.grid_mut();
            grid.cursor = cursor;
            grid.saved_cursor = Default::default();
            grid.reset_region::<Color, _>(..);
            self.scroll_region = region;
            self.saved = SavedModes::default();
        } else if !entering {
            let Some(normal) = self.normal.take() else {
                if mode == 1049 {
                    self.restore_cursor_position();
                }
                return;
            };
            let alternate = self.term.grid().cursor.clone();
            self.term.swap_alt();
            *self.term.grid_mut() = normal;
            self.saved = self.normal_saved;
            self.scroll_region = self.normal_region;
            self.term
                .set_scrolling_region(self.normal_region.0, Some(self.normal_region.1));
            // The rendition is global across a plain screen switch. 1049 additionally does DECRC.
            self.term.grid_mut().cursor = alternate;
            if mode == 1049 {
                self.restore_cursor_position();
            }
        }
    }

    fn private_mode(&mut self, mode: PrivateMode, enabled: bool) {
        let raw = match &mode {
            PrivateMode::Named(named) => *named as u16,
            PrivateMode::Unknown(raw) => *raw,
        };
        match raw {
            9 | 1000 | 1002 | 1003 => {
                self.mouse = if enabled {
                    match raw {
                        9 => MouseMode::X10,
                        1000 => MouseMode::Vt200,
                        1002 => MouseMode::Drag,
                        _ => MouseMode::Any,
                    }
                } else {
                    MouseMode::None
                };
            }
            1006 | 1016 => {
                self.encoding = match (enabled, raw) {
                    (true, 1006) => MouseEncoding::Sgr,
                    (true, _) => MouseEncoding::SgrPixels,
                    _ => MouseEncoding::Default,
                };
            }
            47 | 1047 | 1049 => {
                self.screen_switch(raw, enabled);
                return;
            }
            1048 => {
                if enabled {
                    self.save_cursor_position();
                } else {
                    self.restore_cursor_position();
                }
                return;
            }
            2026 => {
                self.synchronized_output_mode = enabled;
                return;
            }
            _ => {}
        }
        if enabled {
            self.term.set_private_mode(mode);
        } else {
            self.term.unset_private_mode(mode);
            if raw == 6 {
                self.term.goto(0, 0);
            }
        }
    }

    fn edit_columns(&mut self, count: usize, edit: Edit) {
        let grid = self.term.grid_mut();
        let cols = grid.columns();
        let cursor = &mut grid.cursor;
        cursor.input_needs_wrap = false;
        let start = cursor.point.column.0;
        let end = start + count.min(cols - start);
        let blank = Cell::from(cursor.template.bg);
        let line = cursor.point.line;
        let row = &mut grid[line][..Column(cols)];
        let wrap = row[cols - 1].flags & Flags::WRAPLINE;
        row[cols - 1].flags.remove(Flags::WRAPLINE);

        if start > 0 && row[start - 1].flags.contains(Flags::WIDE_CHAR) {
            row[start - 1] = blank.clone();
        }
        match edit {
            Edit::Insert => {
                row[start..].rotate_right(end - start);
                row[start..end].fill(blank.clone());
                if row[cols - 1].flags.contains(Flags::WIDE_CHAR) {
                    row[cols - 1] = blank;
                }
            }
            Edit::Delete => {
                row[start..].rotate_left(end - start);
                row[cols - (end - start)..].fill(blank.clone());
                if row[start].flags.contains(Flags::WIDE_CHAR_SPACER) {
                    row[start] = blank;
                }
            }
            Edit::Erase => {
                if end < cols && row[end - 1].flags.contains(Flags::WIDE_CHAR) {
                    row[end] = blank.clone();
                }
                row[start..end].fill(blank);
            }
        }
        row[cols - 1].flags.insert(wrap);
    }

    /// SU, SD, IL and DL edit the viewport in place. LF and autowrap still use native history.
    fn shift_lines(&mut self, start: i32, end: i32, count: usize, down: bool) {
        use alacritty_terminal::grid::Row;

        let grid = self.term.grid_mut();
        let count = (count.min((end - start) as usize)) as i32;
        if count == 0 {
            return;
        }
        let cols = grid.columns();
        let last_col = Column(cols - 1);
        let mut wrapped: Vec<_> = (start..end)
            .map(|y| {
                if Line(y) == grid.topmost_line() {
                    self.saved.first_wrapped
                } else {
                    grid[Line(y - 1)][last_col].flags.contains(Flags::WRAPLINE)
                }
            })
            .collect();
        let next_wrapped = grid[Line(end - 1)][last_col]
            .flags
            .contains(Flags::WRAPLINE);
        let mut blank = Row::new(cols);
        blank.reset::<Color>(&grid.cursor.template);
        if down {
            for y in (start + count..end).rev() {
                grid[Line(y)] = mem::take(&mut grid[Line(y - count)]);
            }
            for y in start..start + count {
                grid[Line(y)] = blank.clone();
            }
            wrapped.rotate_right(count as usize);
            wrapped[..count as usize].fill(false);
        } else {
            for y in start..end - count {
                grid[Line(y)] = mem::take(&mut grid[Line(y + count)]);
            }
            for y in end - count..end {
                grid[Line(y)] = blank.clone();
            }
            wrapped.rotate_left(count as usize);
            wrapped[(end - start - count) as usize..].fill(false);
        }
        for (y, wrapped) in (start..=end).zip(wrapped.into_iter().chain([next_wrapped])) {
            if Line(y) == grid.topmost_line() {
                self.saved.first_wrapped = wrapped;
            } else {
                grid[Line(y - 1)][last_col]
                    .flags
                    .set(Flags::WRAPLINE, wrapped);
            }
        }
    }

    fn edit_lines(&mut self, count: usize, insert: bool) {
        let cursor = &mut self.term.grid_mut().cursor;
        cursor.input_needs_wrap = false;
        let y = cursor.point.line.0;
        let (top, bottom) = self.scroll_region;
        if (top as i32 - 1..bottom as i32).contains(&y) {
            cursor.point.column = Column(0);
            self.shift_lines(y, bottom as i32, count, insert);
        }
    }
}

enum Edit {
    Insert,
    Delete,
    Erase,
}

pub(super) fn saved_row(grid: &Grid<Cell>, saved: SavedModes) -> usize {
    saved
        .absolute_y
        .saturating_sub(grid.history_size())
        .min(grid.screen_lines() - 1)
}

fn absolute_y(grid: &Grid<Cell>) -> usize {
    grid.history_size() + grid.cursor.point.line.0 as usize
}

macro_rules! delegate {
    ($($method:ident($($argument:ident: $ty:ty),*);)*) => {
        $(
            fn $method(&mut self, $($argument: $ty),*) {
                self.term.$method($($argument),*);
            }
        )*
    };
}

impl Handler for Backend {
    fn input(&mut self, ch: char) {
        if ch == '\u{ad}' {
            return;
        }
        let previous = self.cluster;
        let (cluster, joins) = previous.advance(ch);
        self.cluster = cluster;
        let wrap = self.wrap();
        let columns = self.term.columns();
        let cursor = &self.term.grid().cursor;
        let x = cursor.point.column.0 + usize::from(cursor.input_needs_wrap);
        let extends = joins && x > 0;
        if extends {
            let mut col = x.saturating_sub(previous.width);
            let mut line = cursor.point.line;
            if cluster.width > previous.width && x == columns {
                if !wrap {
                    return;
                }
                // At the edge xterm moves the base glyph to the next row before widening it.
                let previous_cell = self.term.grid()[line][Column(col)].clone();
                self.input_glyph('x', 1);
                let grid = self.term.grid_mut();
                let next_line = grid.cursor.point.line;
                let old_line = next_line - 1i32;
                if old_line >= grid.topmost_line() {
                    grid[old_line][Column(col)] = Cell {
                        flags: Flags::WRAPLINE | Flags::LEADING_WIDE_CHAR_SPACER,
                        ..Cell::default()
                    };
                }
                grid[next_line][Column(0)] = previous_cell;
                col = 0;
                line = next_line;
            }
            let grid = self.term.grid_mut();
            grid[line][Column(col)].push_zerowidth(ch);
            if cluster.width > previous.width {
                grid[line][Column(col)].flags.insert(Flags::WIDE_CHAR);
                let mut spacer = grid.cursor.template.clone();
                spacer.flags.insert(Flags::WIDE_CHAR_SPACER);
                grid[line][Column(col + 1)] = spacer;
                grid.cursor.point.column = Column((col + 2).min(columns - 1));
                grid.cursor.input_needs_wrap = col + 2 == columns;
            }
            return;
        }

        let width = cluster.width;
        if width == 2 && !wrap && x + width > columns {
            let cursor = &mut self.term.grid_mut().cursor;
            cursor.point.column = Column(columns - 1);
            cursor.input_needs_wrap = false;
            return;
        }

        // Let Alacritty handle wrap, insert and overwrite with the correct number of cells, even
        // when its Unicode table assigns a different width. Preserve the original scalar
        // and mark printed space cells for reflow.
        let glyph = match (width, ch.width()) {
            (0, _) => '\u{fffd}',
            (1, _) if ch == ' ' => ' ',
            (_, Some(actual)) if width == actual => {
                self.input_glyph(ch, width);
                return;
            }
            (2, _) => '中',
            _ => '\u{fffd}',
        };
        self.input_glyph(glyph, width.max(1));
        let grid = self.term.grid_mut();
        let cursor = &grid.cursor;
        let after = cursor.point.column.0 + usize::from(cursor.input_needs_wrap);
        let line = cursor.point.line;
        let cell = &mut grid[line][Column(after.saturating_sub(width.max(1)))];
        cell.c = ch;
        cell.flags.set(WRITTEN_SPACE, ch == ' ');
    }

    fn set_private_mode(&mut self, mode: PrivateMode) {
        self.private_mode(mode, true);
    }
    fn unset_private_mode(&mut self, mode: PrivateMode) {
        self.private_mode(mode, false);
    }

    fn set_active_charset(&mut self, index: CharsetIndex) {
        self.active_charset = index;
        self.term.set_active_charset(index);
    }

    fn save_cursor_position(&mut self) {
        let grid = self.term.grid();
        self.saved = SavedModes {
            origin: self.term.mode().contains(TermMode::ORIGIN),
            wrap: self.wrap(),
            absolute_y: absolute_y(grid),
            first_wrapped: self.saved.first_wrapped,
            charset: self.active_charset,
        };
        self.term.save_cursor_position();
    }

    fn restore_cursor_position(&mut self) {
        let link = self.term.grid().cursor.template.hyperlink();
        let mut line = saved_row(self.term.grid(), self.saved);
        if self.saved.origin {
            line = line.clamp(self.scroll_region.0 - 1, self.scroll_region.1 - 1);
        }
        // Disabling DECOM in xterm also moves to home. DECRC restores the register afterwards.
        self.private_mode(NamedPrivateMode::Origin.into(), self.saved.origin);
        self.private_mode(NamedPrivateMode::LineWrap.into(), self.saved.wrap);
        self.term.grid_mut().saved_cursor.point.line = Line(line as i32);
        self.term.restore_cursor_position();
        let cursor = &mut self.term.grid_mut().cursor;
        cursor.point.line = Line(line as i32);
        cursor.input_needs_wrap = false;
        cursor.template.set_hyperlink(link);
        self.set_active_charset(self.saved.charset);
    }

    fn set_scrolling_region(&mut self, top: usize, bottom: Option<usize>) {
        let bottom = bottom
            .unwrap_or(self.term.screen_lines())
            .min(self.term.screen_lines());
        if top != 0 && top < bottom {
            self.scroll_region = (top, bottom);
            self.term.set_scrolling_region(top, Some(bottom));
        }
    }

    fn clear_screen(&mut self, mode: ClearMode) {
        if matches!(mode, ClearMode::All) {
            // xterm ED2 erases the viewport in place. Alacritty would push it into scrollback.
            self.term.grid_mut().reset_region::<Color, _>(..);
        } else {
            if matches!(mode, ClearMode::Saved) && self.normal.is_none() {
                self.normal_trimmed += self.term.grid().history_size() as u64;
            }
            self.term.clear_screen(mode);
        }
    }

    fn reset_state(&mut self) {
        self.screen_switch(47, false);
        self.normal_trimmed += self.term.grid().total_lines() as u64;
        self.saved = SavedModes::default();
        self.normal_saved = self.saved;
        self.set_active_charset(CharsetIndex::G0);
        self.mouse = MouseMode::None;
        self.encoding = MouseEncoding::Default;
        self.modify_other_keys = self.modify_other_keys.map(|_| 0);
        self.synchronized_output_mode = false;
        self.scroll_region = (1, self.term.screen_lines());
        self.normal_region = self.scroll_region;
        self.term.reset_state();
    }

    fn set_modify_other_keys(&mut self, mode: ModifyOtherKeys) {
        let level = mode as u16;
        if level != 0 || self.modify_other_keys.is_some() {
            self.modify_other_keys = Some(level);
        }
    }

    fn insert_blank(&mut self, count: usize) {
        self.edit_columns(count, Edit::Insert);
    }

    fn delete_chars(&mut self, count: usize) {
        self.edit_columns(count, Edit::Delete);
    }

    fn erase_chars(&mut self, count: usize) {
        self.edit_columns(count, Edit::Erase);
    }

    fn insert_blank_lines(&mut self, count: usize) {
        self.edit_lines(count, true);
    }

    fn delete_lines(&mut self, count: usize) {
        self.edit_lines(count, false);
    }

    fn scroll_up(&mut self, count: usize) {
        let (top, bottom) = self.scroll_region;
        self.shift_lines(top as i32 - 1, bottom as i32, count, false);
    }

    fn scroll_down(&mut self, count: usize) {
        let (top, bottom) = self.scroll_region;
        self.shift_lines(top as i32 - 1, bottom as i32, count, true);
    }

    fn linefeed(&mut self) {
        let previous = self.term.grid().cursor.point.line;
        let scrolling = previous.0 + 1 == self.scroll_region.1 as i32;
        let last = Column(self.term.columns() - 1);
        let wraps_after_region = scrolling
            && self.term.grid()[previous][last]
                .flags
                .contains(Flags::WRAPLINE);
        self.count_history_scroll();
        self.term.linefeed();
        let grid = self.term.grid_mut();
        grid.cursor.input_needs_wrap = false;
        // Alacritty stores a continuation's marker on the preceding row.
        if scrolling {
            if previous > grid.topmost_line() {
                grid[previous - 1i32][last].flags.remove(Flags::WRAPLINE);
            } else {
                self.saved.first_wrapped = false;
            }
            grid[previous][last]
                .flags
                .set(Flags::WRAPLINE, wraps_after_region);
        } else if self.explicit_linefeed && grid.cursor.point.line > previous {
            grid[previous][last].flags.remove(Flags::WRAPLINE);
        }
    }

    fn put_tab(&mut self, count: u16) {
        if self.term.grid().cursor.input_needs_wrap && self.wrap() {
            self.count_history_scroll();
        }
        self.term.put_tab(count);
    }

    fn newline(&mut self) {
        self.count_history_scroll();
        self.term.newline();
    }

    // Clipboard commands are consumed by the OSC observer. The backend has no clipboard or PTY.
    delegate! {
        set_title(title: Option<String>);
        set_cursor_style(style: Option<CursorStyle>);
        set_cursor_shape(shape: CursorShape);
        goto(line: i32, col: usize);
        goto_line(line: i32);
        goto_col(col: usize);
        move_up(count: usize);
        move_down(count: usize);
        move_forward(count: usize);
        move_backward(count: usize);
        move_down_and_cr(count: usize);
        move_up_and_cr(count: usize);
        backspace();
        carriage_return();
        set_horizontal_tabstop();
        move_backward_tabs(count: u16);
        move_forward_tabs(count: u16);
        clear_line(mode: LineClearMode);
        clear_tabs(mode: TabulationClearMode);
        set_tabs(interval: u16);
        reverse_index();
        terminal_attribute(attr: Attr);
        set_mode(mode: Mode);
        unset_mode(mode: Mode);
        set_keypad_application_mode();
        unset_keypad_application_mode();
        configure_charset(index: CharsetIndex, charset: StandardCharset);
        set_color(index: usize, color: Rgb);
        reset_color(index: usize);
        decaln();
        push_title();
        pop_title();
        set_hyperlink(link: Option<Hyperlink>);
        push_keyboard_mode(mode: KeyboardModes);
        pop_keyboard_modes(count: u16);
        set_keyboard_mode(mode: KeyboardModes, behavior: KeyboardModesApplyBehavior);
    }
}
