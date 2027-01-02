use super::alacritty::{AlacrittyEmulator, SavedModes, WRITTEN_SPACE, saved_row};
use super::{
    CellColor, CellState, FeedEvents, FeedSource, GridMetadata, GridRegisters, LinkRange, Modes,
    MouseMode, Screen, ScreenLine, Snapshot, TerminalEmulator, TerminalState,
};
use alacritty_terminal::grid::{Cursor, Dimensions, Grid, Row};
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::TermMode;
use alacritty_terminal::term::cell::{Cell, Flags, Hyperlink};
use alacritty_terminal::vte::ansi::{Color, NamedColor};
use std::collections::VecDeque;
use std::fmt::Write;
use std::io;

const BOLD: u8 = 1;
const ITALIC: u8 = 2;
const UNDERLINE: u8 = 4;
const INVERSE: u8 = 8;
const DIM: u8 = 16;
const HIDDEN: u8 = 32;
const STRIKE: u8 = 64;

pub(super) fn state(emulator: &AlacrittyEmulator) -> TerminalState {
    let backend = &emulator.backend;
    let grid = backend.term.grid();
    let (normal, alternate) = match &backend.normal {
        Some(normal) => (
            screen(normal, backend.normal_saved),
            Some(screen(grid, backend.saved)),
        ),
        None => (screen(grid, backend.saved), None),
    };
    TerminalState {
        cols: grid.columns() as u16,
        rows: grid.screen_lines() as u16,
        normal,
        alternate,
        modes: backend.modes(),
        wraparound: backend.wrap(),
        cwd: emulator.osc.cwd.clone(),
        last_title: emulator.osc.title.clone(),
        pending_escape_tail_ansi: emulator.tail.clone(),
        pending_utf8_base64: emulator.utf8.pending_base64(),
        osc_links: links(&GridCut::borrow(grid), usize::MAX, usize::MAX).unwrap(),
    }
}

fn screen(grid: &Grid<Cell>, saved: SavedModes) -> Screen {
    let mut wrapped = saved.first_wrapped;
    let mut lines = Vec::with_capacity(grid.total_lines());
    for line in grid.topmost_line().0..grid.screen_lines() as i32 {
        let row = &grid[Line(line)];
        lines.push(ScreenLine {
            wrapped,
            cells: (0..grid.columns())
                .map(|col| describe(&row[Column(col)]))
                .collect(),
        });
        wrapped = row[Column(grid.columns() - 1)]
            .flags
            .contains(Flags::WRAPLINE);
    }
    Screen {
        cursor: [
            grid.cursor.point.column.0 + usize::from(grid.cursor.input_needs_wrap),
            grid.cursor.point.line.0.max(0) as usize,
        ],
        saved_cursor: [grid.saved_cursor.point.column.0, saved_row(grid, saved)],
        lines,
    }
}

fn describe(cell: &Cell) -> CellState {
    let spacer = cell.flags.contains(Flags::WIDE_CHAR_SPACER);
    let mut text = if spacer {
        String::new()
    } else {
        cell.c.to_string()
    };
    if !spacer {
        if let Some(extra) = cell.zerowidth() {
            text.extend(extra);
        }
    }
    let blank = spacer || text == " " || text == "\t";
    let inverse = cell.flags.contains(Flags::INVERSE);
    let mut attrs = [
        (Flags::BOLD, BOLD),
        (Flags::ITALIC, ITALIC),
        (Flags::ALL_UNDERLINES, UNDERLINE),
        (Flags::INVERSE, INVERSE),
        (Flags::DIM, DIM),
        (Flags::HIDDEN, HIDDEN),
        (Flags::STRIKEOUT, STRIKE),
    ]
    .into_iter()
    .fold(0, |attrs, (flag, bit)| {
        if cell.flags.intersects(flag) {
            attrs | bit
        } else {
            attrs
        }
    });
    if cell.hyperlink().is_some()
        && !cell
            .flags
            .intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER)
    {
        attrs |= UNDERLINE;
    }
    CellState {
        text: if blank { String::new() } else { text },
        width: if spacer {
            0
        } else if cell.flags.contains(Flags::WIDE_CHAR) {
            2
        } else {
            1
        },
        fg: if blank && !inverse {
            None
        } else {
            project_color(cell.fg)
        },
        bg: project_color(cell.bg),
        attrs: if spacer || cell.flags.contains(Flags::LEADING_WIDE_CHAR_SPACER) {
            attrs & INVERSE
        } else if blank {
            attrs & (INVERSE | UNDERLINE | STRIKE)
        } else {
            attrs
        },
    }
}

fn project_color(color: Color) -> Option<CellColor> {
    match color {
        Color::Indexed(index) => Some(CellColor::Palette(index)),
        Color::Spec(rgb) => Some(CellColor::Rgb([rgb.r, rgb.g, rgb.b])),
        Color::Named(named) if (named as usize) < 16 => Some(CellColor::Palette(named as u8)),
        Color::Named(_) => None,
    }
}

fn cell_text(row: &Row<Cell>, cols: usize, combining: bool) -> String {
    let mut text = String::new();
    for col in 0..cols {
        let cell = &row[Column(col)];
        if cell.flags.contains(Flags::WIDE_CHAR_SPACER)
            && col > 0
            && row[Column(col - 1)].flags.contains(Flags::WIDE_CHAR)
        {
            continue;
        }
        // Alacritty records a tab in its first cell. The grid already includes
        // the remaining columns, including when the program sets custom stops.
        text.push(if cell.c == '\t' { ' ' } else { cell.c });
        if combining {
            text.extend(cell.zerowidth().unwrap_or_default());
        }
    }
    text.truncate(text.trim_end_matches(' ').len());
    text
}

pub(super) fn line_text(row: &Row<Cell>, cols: usize) -> String {
    cell_text(row, cols, true)
}

fn links(grid: &GridCut<'_>, history: usize, limit: usize) -> Option<Vec<LinkRange>> {
    let mut ranges = Vec::new();
    let mut bytes = 0;
    let first = -(history.min(grid.history_size()) as i32);
    for (index, line) in (first..grid.screen_lines() as i32).enumerate() {
        let row = &grid[Line(line)];
        let mut start = 0;
        let mut active: Option<Hyperlink> = None;
        for column in 0..=grid.columns() {
            let link = (column < grid.columns())
                .then(|| row[Column(column)].hyperlink())
                .flatten();
            if link != active {
                if let Some(previous) = active {
                    bytes += previous.uri().len() + 48;
                    if bytes > limit {
                        return None;
                    }
                    ranges.push(LinkRange {
                        row: index as i32,
                        start_col: start as i32,
                        end_col: column as i32,
                        uri: previous.uri().to_owned(),
                    });
                }
                start = column;
                active = link;
            }
        }
    }
    Some(ranges)
}

fn set_links(grid: &mut Grid<Cell>, ranges: &[LinkRange]) {
    let cols = grid.columns() as i32;
    let first = grid.topmost_line().0;
    let end = grid.screen_lines() as i32;
    for range in ranges {
        let Some(line) = first.checked_add(range.row) else {
            continue;
        };
        if line < first || line >= end {
            continue;
        }
        let link = Some(Hyperlink::new(None::<String>, range.uri.clone()));
        for col in range.start_col.clamp(0, cols)..range.end_col.clamp(0, cols) {
            let cell = &mut grid[Line(line)][Column(col as usize)];
            if cell
                .hyperlink()
                .is_none_or(|present| present.uri() != range.uri)
            {
                cell.set_hyperlink(link.clone());
            }
        }
    }
}

pub(super) fn export(emulator: &AlacrittyEmulator) -> Snapshot {
    export_with_history(emulator, usize::MAX)
}

pub(super) fn export_with_history(emulator: &AlacrittyEmulator, history: usize) -> Snapshot {
    export_bounded(emulator, history, usize::MAX).unwrap()
}

pub(super) fn export_bounded(
    emulator: &AlacrittyEmulator,
    history: usize,
    limit: usize,
) -> Option<Snapshot> {
    Export::capture(emulator, GridCut::borrow).render(history, limit)
}

// Copy only the selected rows. A short-lived Alacritty Grid would itself grow
// in 1,000-row increments, and cloning it would also copy its unused capacity.
enum Rows<'a> {
    Live(&'a Grid<Cell>),
    Captured(Vec<Row<Cell>>),
}

struct GridCut<'a> {
    rows: Rows<'a>,
    cursor: Cursor<Cell>,
    saved_cursor: Cursor<Cell>,
    columns: usize,
    visible: usize,
    original_history: usize,
}

impl<'a> GridCut<'a> {
    fn borrow(grid: &'a Grid<Cell>) -> Self {
        Self::new(grid, Rows::Live(grid))
    }

    fn new(grid: &Grid<Cell>, rows: Rows<'a>) -> Self {
        Self {
            rows,
            cursor: grid.cursor.clone(),
            saved_cursor: grid.saved_cursor.clone(),
            columns: grid.columns(),
            visible: grid.screen_lines(),
            original_history: grid.history_size(),
        }
    }

    fn capture(grid: &Grid<Cell>, history: usize) -> GridCut<'static> {
        let first = -(history.min(grid.history_size()) as i32);
        let rows = (first..grid.screen_lines() as i32)
            .map(|line| grid[Line(line)].clone())
            .collect();
        GridCut::new(grid, Rows::Captured(rows))
    }
}

impl Dimensions for GridCut<'_> {
    fn total_lines(&self) -> usize {
        match &self.rows {
            Rows::Live(grid) => grid.total_lines(),
            Rows::Captured(rows) => rows.len(),
        }
    }
    fn screen_lines(&self) -> usize {
        self.visible
    }
    fn columns(&self) -> usize {
        self.columns
    }
}

impl std::ops::Index<Line> for GridCut<'_> {
    type Output = Row<Cell>;
    fn index(&self, line: Line) -> &Self::Output {
        match &self.rows {
            Rows::Live(grid) => &grid[line],
            Rows::Captured(rows) => &rows[(line.0 - self.topmost_line().0) as usize],
        }
    }
}

struct Export<'a> {
    active: GridCut<'a>,
    normal: Option<GridCut<'a>>,
    saved: SavedModes,
    normal_saved: SavedModes,
    scroll_region: (usize, usize),
    normal_region: (usize, usize),
    origin: bool,
    wrap: bool,
    app_cursor: bool,
    post_render: String,
    snapshot: Snapshot,
}

impl<'cut> Export<'cut> {
    fn capture<'a>(
        emulator: &'a AlacrittyEmulator,
        take: impl Fn(&'a Grid<Cell>) -> GridCut<'cut>,
    ) -> Self {
        let backend = &emulator.backend;
        let mut snapshot = snapshot_with_ansi(emulator, String::new(), String::new());
        snapshot.scrollback_lines = emulator.history_rows();
        snapshot.pending_escape_tail_ansi.clone_from(&emulator.tail);
        snapshot.pending_utf8_base64 = emulator.utf8.pending_base64();
        Self {
            active: take(backend.term.grid()),
            normal: backend.normal.as_ref().map(take),
            saved: backend.saved,
            normal_saved: backend.normal_saved,
            scroll_region: backend.scroll_region,
            normal_region: backend.normal_region,
            origin: backend.term.mode().contains(TermMode::ORIGIN),
            wrap: backend.wrap(),
            app_cursor: backend.term.mode().contains(TermMode::APP_CURSOR),
            post_render: post_render_modes(*backend.term.mode()),
            snapshot,
        }
    }

    fn render(&self, history: usize, limit: usize) -> Option<Snapshot> {
        let active = &self.active;
        let mut snapshot = self.snapshot.clone();
        let (ansi, has_extras) = serialize_grid(
            active,
            self.saved,
            self.scroll_region,
            self.origin,
            self.wrap,
            history,
            limit,
        )?;
        snapshot.snapshot_ansi = ansi;
        // Application cursor is global even in alt, where the Node wire mode intentionally hides it.
        if self.normal.is_some() && self.app_cursor {
            snapshot.snapshot_ansi.insert_str(0, "\x1b[?1h");
        }
        // INSERT cannot be enabled until after the last grid cell is painted.
        // Keeping this suffix in the frame also orders it before a split CSI.
        snapshot.snapshot_ansi.push_str(&self.post_render);
        let mut remaining = limit.checked_sub(snapshot.snapshot_ansi.len())?;
        if let Some(grid) = &self.normal {
            snapshot.scrollback_ansi = serialize_grid(
                grid,
                self.normal_saved,
                self.normal_region,
                self.normal_saved.origin,
                self.normal_saved.wrap,
                history,
                remaining,
            )?
            .0;
            remaining -= snapshot.scrollback_ansi.len();
        }
        // Hyperlinks live in CellExtra. Plain output needs no second
        // viewport-wide pass (and no visit to rows before the requested cut).
        if has_extras {
            snapshot.osc_links = links(active, history, remaining)?;
        }
        snapshot.scrollback_lines = snapshot.scrollback_lines.min(history);
        snapshot.grid_metadata = (history == usize::MAX).then(|| match &self.normal {
            Some(normal) => GridMetadata {
                normal: registers(normal, self.normal_saved),
                alternate: Some(registers(active, self.saved)),
            },
            None => GridMetadata {
                normal: registers(active, self.saved),
                alternate: None,
            },
        });
        Some(snapshot)
    }

    fn plain_viewport(&self) -> Snapshot {
        fn plain_grid(
            grid: &GridCut<'_>,
            region: (usize, usize),
            origin: bool,
            wrap: bool,
        ) -> String {
            let mut ansi = String::from("\x1b[?6l\x1b[?7h\x1b[r");
            for line in 0..grid.screen_lines() {
                let text = cell_text(&grid[Line(line as i32)], grid.columns(), false);
                if !text.is_empty() {
                    cup(&mut ansi, 0, line);
                    ansi.push_str(&text);
                }
            }
            let y = restore_margins(&mut ansi, grid, region, origin, wrap);
            let x = grid.cursor.point.column.0;
            if grid.cursor.input_needs_wrap {
                let (base, cell) = pending_wrap_cell(grid);
                cup(&mut ansi, base, y);
                ansi.push(
                    if cell.flags.contains(Flags::WIDE_CHAR_SPACER) || cell.c == '\t' {
                        ' '
                    } else {
                        cell.c
                    },
                );
            } else {
                cup(&mut ansi, x, y);
            }
            ansi
        }

        let active = &self.active;
        let mut snapshot = self.snapshot.clone();
        snapshot.snapshot_ansi = plain_grid(active, self.scroll_region, self.origin, self.wrap);
        snapshot.snapshot_ansi.push_str(&self.post_render);
        snapshot.scrollback_ansi = self.normal.as_ref().map_or_else(String::new, |grid| {
            plain_grid(
                grid,
                self.normal_region,
                self.normal_saved.origin,
                self.normal_saved.wrap,
            )
        });
        snapshot.cwd = None;
        snapshot.last_title = None;
        snapshot
    }
}

/// A point-in-time terminal snapshot. Grid cells and lightweight metadata are copied while the
/// caller owns its terminal lock. ANSI rendering and JSON budgeting can then run independently.
pub(crate) struct SnapshotCapture {
    export: Export<'static>,
    total_history: usize,
    frame_restore: Option<String>,
}

impl SnapshotCapture {
    pub(crate) fn capture(emulator: &AlacrittyEmulator, history: usize) -> Self {
        Self {
            export: Export::capture(emulator, |grid| GridCut::capture(grid, history)),
            total_history: emulator.history_rows(),
            frame_restore: frame_restore(emulator),
        }
    }

    pub(crate) fn history_rows(&self) -> usize {
        self.total_history
    }

    pub(crate) fn frame_restore(&self) -> Option<&str> {
        self.frame_restore.as_deref()
    }

    pub(crate) fn bounded_snapshot(&self, history: usize, limit: usize) -> Option<Snapshot> {
        self.export.render(history, limit)
    }

    pub(crate) fn plain_viewport(&self) -> Snapshot {
        self.export.plain_viewport()
    }
}

/// Immutable prefix assembled in short critical sections. Keep the newest
/// scrollback row with the viewport because its wrap flag can still change.
/// Absolute offsets survive scrolling, while resize invalidates the whole prefix.
#[derive(Default)]
pub(crate) struct HistoryRows {
    start: u64,
    resize: u64,
    rows: VecDeque<Row<Cell>>,
}

impl HistoryRows {
    pub(crate) fn collect(
        &mut self,
        emulator: &AlacrittyEmulator,
        resize: u64,
        lines: usize,
    ) -> bool {
        let grid = emulator
            .backend
            .normal
            .as_ref()
            .unwrap_or(emulator.backend.term.grid());
        let history = lines.min(grid.history_size());
        let start = emulator.history_start() + (grid.history_size() - history) as u64;
        if resize != self.resize || start < self.start {
            self.rows.clear();
        } else {
            let skip = (start - self.start).min(self.rows.len() as u64) as usize;
            self.rows.drain(..skip);
        }
        self.start = start;
        self.resize = resize;
        let block = (32 * 1024 / grid.columns()).clamp(32, 256);
        let before = self.rows.len();
        let end = (before + block).min(history.saturating_sub(1));
        self.rows
            .extend((before..end).map(|index| grid[Line(index as i32 - history as i32)].clone()));
        end + 1 >= history
    }

    pub(crate) fn export(
        self,
        emulator: &AlacrittyEmulator,
        lines: usize,
    ) -> impl FnOnce() -> Snapshot + use<> {
        let remaining = lines
            .min(emulator.history_rows())
            .saturating_sub(self.rows.len());
        let mut export = Export::capture(emulator, |grid| GridCut::capture(grid, remaining));
        move || {
            let primary = export.normal.as_mut().unwrap_or(&mut export.active);
            if let Rows::Captured(tail) = &mut primary.rows
                && !self.rows.is_empty()
            {
                let mut rows = Vec::from(self.rows);
                rows.append(tail);
                *tail = rows;
            }
            export.render(lines, usize::MAX).unwrap()
        }
    }
}

fn snapshot_with_ansi(
    emulator: &AlacrittyEmulator,
    snapshot_ansi: String,
    scrollback_ansi: String,
) -> Snapshot {
    let grid = emulator.backend.term.grid();
    let modes = emulator.backend.modes();
    Snapshot {
        snapshot_ansi,
        scrollback_ansi,
        rehydrate_sequences: rehydrate(&modes),
        cwd: emulator.osc.cwd.clone(),
        cols: grid.columns() as u16,
        rows: grid.screen_lines() as u16,
        modes,
        scrollback_lines: 0,
        synchronized_output_mode: emulator.backend.synchronized_output_mode,
        osc_links: Vec::new(),
        pending_escape_tail_ansi: String::new(),
        pending_utf8_base64: String::new(),
        last_title: emulator.osc.title.clone(),
        grid_metadata: None,
    }
}

// A pathological viewport can exceed the frame limit through rendition, links or
// combining characters. Keep base glyphs and the parser state for subsequent output.
#[cfg(test)]
pub(super) fn plain_viewport(emulator: &AlacrittyEmulator) -> Snapshot {
    Export::capture(emulator, GridCut::borrow).plain_viewport()
}

fn post_render_modes(mode: TermMode) -> String {
    let mut out = String::new();
    for (flag, sequence) in [
        (TermMode::APP_KEYPAD, "\x1b="),
        (TermMode::INSERT, "\x1b[4h"),
        (TermMode::FOCUS_IN_OUT, "\x1b[?1004h"),
    ] {
        if mode.contains(flag) {
            out.push_str(sequence);
        }
    }
    if !mode.contains(TermMode::SHOW_CURSOR) {
        out.push_str("\x1b[?25l");
    }
    out
}

pub(super) fn frame_restore(emulator: &AlacrittyEmulator) -> Option<String> {
    let backend = &emulator.backend;
    backend.normal.as_ref()?;
    let grid = backend.term.grid();
    let mode = *backend.term.mode();
    let mut modes = backend.modes();
    modes.application_cursor = mode.contains(TermMode::APP_CURSOR);
    if modes.sgr_mouse_pixels_mode {
        modes.sgr_mouse_mode = false;
    }
    let mut out = rehydrate(&modes);
    out.push_str(&post_render_modes(mode));
    let mut pen = Pen::default();
    let mut saved_pen = Pen::from_cell(&grid.saved_cursor.template);
    saved_pen.link = None;
    private_mode(&mut out, 6, false);
    private_mode(&mut out, 7, backend.saved.wrap);
    cup(
        &mut out,
        grid.saved_cursor.point.column.0,
        grid.saved_cursor.point.line.0.max(0) as usize,
    );
    pen.set(&mut out, saved_pen);
    out.push_str("\x1b7");
    let (top, bottom) = backend.scroll_region;
    if (top, bottom) != (1, grid.screen_lines()) {
        write!(out, "\x1b[{top};{bottom}r").unwrap();
    }
    private_mode(&mut out, 6, mode.contains(TermMode::ORIGIN));
    private_mode(&mut out, 7, backend.wrap());
    let cursor = grid.cursor.point;
    let y = (cursor.line.0.max(0) as usize).saturating_sub(if mode.contains(TermMode::ORIGIN) {
        top - 1
    } else {
        0
    });
    cup(&mut out, cursor.column.0, y);
    let mut live_pen = Pen::from_cell(&grid.cursor.template);
    live_pen.link = None;
    pen.set(&mut out, live_pen);
    Some(out)
}

fn registers(grid: &GridCut<'_>, saved: SavedModes) -> GridRegisters {
    let mut detached_spacers = Vec::new();
    for (y, line) in (grid.topmost_line().0..grid.screen_lines() as i32).enumerate() {
        let row = &grid[Line(line)];
        for x in 0..grid.columns() {
            if row[Column(x)].flags.contains(Flags::WIDE_CHAR_SPACER)
                && (x == 0 || !row[Column(x - 1)].flags.contains(Flags::WIDE_CHAR))
            {
                detached_spacers.push([x, y]);
            }
        }
    }
    GridRegisters {
        saved_y: saved.absolute_y,
        first_wrapped: saved.first_wrapped,
        detached_spacers,
    }
}

fn restore_registers(grid: &mut Grid<Cell>, saved: &mut SavedModes, registers: &GridRegisters) {
    saved.absolute_y = registers
        .saved_y
        .min(super::alacritty::SCROLLBACK_ROWS + 499);
    saved.first_wrapped = registers.first_wrapped;
    let first = grid.topmost_line().0;
    for &[x, y] in &registers.detached_spacers {
        if x < grid.columns() && y < grid.total_lines() {
            grid[Line(first + y as i32)][Column(x)]
                .flags
                .insert(Flags::WIDE_CHAR_SPACER);
        }
    }
}

fn rehydrate(modes: &Modes) -> String {
    let mut ansi = String::new();
    if modes.alternate_screen {
        ansi.push_str("\x1b[?1049h\x1b[0m");
    }
    if modes.bracketed_paste {
        ansi.push_str("\x1b[?2004h");
    }
    if modes.application_cursor {
        ansi.push_str("\x1b[?1h");
    }
    if let Some(level) = modes.modify_other_keys {
        write!(ansi, "\x1b[>4;{level}m").unwrap();
    }
    let tracking = match modes.mouse_tracking_mode.unwrap_or_default() {
        MouseMode::None => "",
        MouseMode::X10 => "\x1b[?9h",
        MouseMode::Vt200 => "\x1b[?1000h",
        MouseMode::Drag => "\x1b[?1002h",
        MouseMode::Any => "\x1b[?1003h",
    };
    ansi.push_str(tracking);
    if modes.sgr_mouse_mode {
        ansi.push_str("\x1b[?1006h");
    }
    if modes.sgr_mouse_pixels_mode {
        ansi.push_str("\x1b[?1016h");
    }
    ansi
}

fn serialize_grid(
    grid: &GridCut<'_>,
    saved: SavedModes,
    region: (usize, usize),
    origin: bool,
    wrap: bool,
    history: usize,
    limit: usize,
) -> Option<(String, bool)> {
    let cols = grid.columns();
    let mut has_extras = false;
    let mut ansi = String::from("\x1b[?6l\x1b[?7h\x1b[H");
    let mut pen = Pen::default();
    let mut continue_wrap = false;
    let first = -((history.min(grid.history_size())) as i32);
    for line in first..grid.screen_lines() as i32 {
        let row = &grid[Line(line)];
        let wrapped = row[Column(cols - 1)].flags.contains(Flags::WRAPLINE);
        let leading_spacer = row[Column(cols - 1)]
            .flags
            .contains(Flags::LEADING_WIDE_CHAR_SPACER);
        let end = if wrapped {
            has_extras |= leading_spacer && row[Column(cols - 1)].extra.is_some();
            cols - usize::from(leading_spacer)
        } else {
            (0..cols)
                .rfind(|&col| cell_has_content(&row[Column(col)]))
                .map_or(usize::from(continue_wrap), |col| col + 1)
        };
        if line != first && !continue_wrap {
            ansi.push_str("\r\n");
        }
        for col in 0..end {
            let cell = &row[Column(col)];
            has_extras |= cell.extra.is_some();
            if cell.flags.contains(Flags::WIDE_CHAR_SPACER)
                && (col == 0 || !row[Column(col - 1)].flags.contains(Flags::WIDE_CHAR))
            {
                // ANSI has no direct way to write an isolated spacer. Write its rendition
                // and advance one column so the grid metadata can restore its width.
                pen.set(&mut ansi, Pen::from_cell(cell));
                ansi.push(' ');
            } else {
                print_cell(&mut ansi, &mut pen, cell);
            }
            if ansi.len() > limit {
                return None;
            }
        }
        continue_wrap = wrapped;
    }

    let saved_x = grid.saved_cursor.point.column.0;
    // Saved cursor coordinates are absolute within the original scrollback.
    let saved_y = saved
        .absolute_y
        .saturating_sub(grid.original_history)
        .min(grid.screen_lines() - 1);
    if saved_x != 0
        || saved_y != 0
        || saved.origin
        || !saved.wrap
        || Pen::from_cell(&grid.saved_cursor.template) != Pen::default()
    {
        private_mode(&mut ansi, 6, saved.origin);
        private_mode(&mut ansi, 7, saved.wrap);
        cup(&mut ansi, saved_x, saved_y);
        pen.set(&mut ansi, Pen::from_cell(&grid.saved_cursor.template));
        ansi.push_str("\x1b7");
    }
    let relative_y = restore_margins(&mut ansi, grid, region, origin, wrap);
    let x = grid.cursor.point.column.0;
    if grid.cursor.input_needs_wrap {
        let (base, cell) = pending_wrap_cell(grid);
        cup(&mut ansi, base, relative_y);
        if cell.flags.contains(Flags::WIDE_CHAR_SPACER) {
            pen.set(&mut ansi, Pen::from_cell(cell));
            ansi.push(' ');
        } else {
            print_cell(&mut ansi, &mut pen, cell);
        }
    } else {
        cup(&mut ansi, x, relative_y);
    }
    pen.set(&mut ansi, Pen::from_cell(&grid.cursor.template));
    (ansi.len() <= limit).then_some((ansi, has_extras))
}

fn restore_margins(
    ansi: &mut String,
    grid: &GridCut<'_>,
    region: (usize, usize),
    origin: bool,
    wrap: bool,
) -> usize {
    if region != (1, grid.screen_lines()) {
        write!(ansi, "\x1b[{};{}r", region.0, region.1).unwrap();
    }
    private_mode(ansi, 6, origin);
    private_mode(ansi, 7, wrap);
    (grid.cursor.point.line.0.max(0) as usize).saturating_sub(if origin { region.0 - 1 } else { 0 })
}

fn pending_wrap_cell<'a>(grid: &'a GridCut<'_>) -> (usize, &'a Cell) {
    let x = grid.cursor.point.column.0;
    let row = &grid[grid.cursor.point.line];
    let base = if x > 0
        && row[Column(x)].flags.contains(Flags::WIDE_CHAR_SPACER)
        && row[Column(x - 1)].flags.contains(Flags::WIDE_CHAR)
    {
        x - 1
    } else {
        x
    };
    (base, &row[Column(base)])
}

fn cell_has_content(cell: &Cell) -> bool {
    cell.c != ' '
        || cell.bg != Color::Named(NamedColor::Background)
        || cell.flags.intersects(
            Flags::INVERSE
                | Flags::ALL_UNDERLINES
                | Flags::STRIKEOUT
                | Flags::WIDE_CHAR_SPACER
                | WRITTEN_SPACE,
        )
        || cell.hyperlink().is_some()
        || cell.zerowidth().is_some_and(|chars| !chars.is_empty())
}

fn cup(ansi: &mut String, x: usize, y: usize) {
    write!(ansi, "\x1b[{};{}H", y + 1, x + 1).unwrap();
}

fn private_mode(ansi: &mut String, mode: u8, enabled: bool) {
    write!(ansi, "\x1b[?{mode}{}", if enabled { 'h' } else { 'l' }).unwrap();
}

fn print_cell(ansi: &mut String, pen: &mut Pen, cell: &Cell) {
    if cell.flags.contains(Flags::WIDE_CHAR_SPACER) {
        return;
    }
    pen.set(ansi, Pen::from_cell(cell));
    ansi.push(if cell.c == '\t' { ' ' } else { cell.c });
    if let Some(extra) = cell.zerowidth() {
        ansi.extend(extra);
    }
}

#[derive(PartialEq)]
struct Pen {
    fg: Color,
    bg: Color,
    flags: Flags,
    underline: Option<Color>,
    link: Option<Hyperlink>,
}

impl Default for Pen {
    fn default() -> Self {
        Self::from_cell(&Cell::default())
    }
}

impl Pen {
    fn from_cell(cell: &Cell) -> Self {
        Self {
            fg: cell.fg,
            bg: cell.bg,
            flags: cell.flags
                - (Flags::WIDE_CHAR
                    | Flags::WIDE_CHAR_SPACER
                    | Flags::LEADING_WIDE_CHAR_SPACER
                    | Flags::WRAPLINE
                    | WRITTEN_SPACE),
            underline: cell.underline_color(),
            link: cell.hyperlink(),
        }
    }

    fn set(&mut self, ansi: &mut String, next: Self) {
        if self.link != next.link {
            if let Some(link) = &next.link {
                write!(ansi, "\x1b]8;id={};{}\x1b\\", link.id(), link.uri()).unwrap();
            } else {
                ansi.push_str("\x1b]8;;\x1b\\");
            }
        }
        if self.fg != next.fg
            || self.bg != next.bg
            || self.flags != next.flags
            || self.underline != next.underline
        {
            ansi.push_str("\x1b[0");
            for (flag, sgr) in [
                (Flags::BOLD, "1"),
                (Flags::DIM, "2"),
                (Flags::ITALIC, "3"),
                (Flags::UNDERLINE, "4"),
                (Flags::DOUBLE_UNDERLINE, "4:2"),
                (Flags::UNDERCURL, "4:3"),
                (Flags::DOTTED_UNDERLINE, "4:4"),
                (Flags::DASHED_UNDERLINE, "4:5"),
                (Flags::INVERSE, "7"),
                (Flags::HIDDEN, "8"),
                (Flags::STRIKEOUT, "9"),
            ] {
                if next.flags.contains(flag) {
                    write!(ansi, ";{sgr}").unwrap();
                }
            }
            sgr_color(ansi, 38, next.fg);
            sgr_color(ansi, 48, next.bg);
            if let Some(color) = next.underline {
                sgr_color(ansi, 58, color);
            }
            ansi.push('m');
        }
        *self = next;
    }
}

fn sgr_color(ansi: &mut String, mode: u8, color: Color) {
    match project_color(color) {
        Some(CellColor::Palette(index)) => write!(ansi, ";{mode};5;{index}").unwrap(),
        Some(CellColor::Rgb([r, g, b])) => write!(ansi, ";{mode};2;{r};{g};{b}").unwrap(),
        None => {}
    }
}

pub(super) fn restore(
    emulator: &mut AlacrittyEmulator,
    snapshot: &Snapshot,
    live: Option<TermMode>,
) -> io::Result<Vec<FeedEvents>> {
    let mut restored = AlacrittyEmulator::new(snapshot.cols, snapshot.rows)?;
    restored
        .utf8
        .restore_pending(&snapshot.pending_utf8_base64)?;
    let utf8 = std::mem::take(&mut restored.utf8);
    let mut events = Vec::new();
    for text in [
        &snapshot.scrollback_ansi,
        &snapshot.rehydrate_sequences,
        &snapshot.snapshot_ansi,
    ] {
        restored
            .feed(text.as_bytes(), FeedSource::Replay)
            .record(&mut events);
    }
    if snapshot.modes.kitty_keyboard_flags != 0 {
        let kitty = format!("\x1b[={};1u", snapshot.modes.kitty_keyboard_flags);
        restored
            .feed(kitty.as_bytes(), FeedSource::Replay)
            .record(&mut events);
    }
    restored.osc.cwd.clone_from(&snapshot.cwd);
    if snapshot.last_title.is_some() {
        restored.osc.title.clone_from(&snapshot.last_title);
    }
    set_links(restored.backend.term.grid_mut(), &snapshot.osc_links);
    let backend = &mut restored.backend;
    backend.synchronized_output_mode = snapshot.synchronized_output_mode;
    if let Some(metadata) = &snapshot.grid_metadata {
        let active = backend.term.grid_mut();
        if let (Some(normal), Some(alternate)) = (&mut backend.normal, &metadata.alternate) {
            restore_registers(normal, &mut backend.normal_saved, &metadata.normal);
            restore_registers(active, &mut backend.saved, alternate);
        } else if backend.normal.is_none() {
            restore_registers(active, &mut backend.saved, &metadata.normal);
        }
    }
    if let Some(wanted) = live {
        // Grid replay restores margins, origin, wrap, mouse and keyboard
        // protocols. Apply runtime-only differences after painting cells
        // (insert mode would corrupt the paint), before opening the parser.
        let current = *restored.backend.term.mode();
        for (flag, enable, disable) in [
            (TermMode::APP_CURSOR, "\x1b[?1h", "\x1b[?1l"),
            (TermMode::APP_KEYPAD, "\x1b=", "\x1b>"),
            (TermMode::INSERT, "\x1b[4h", "\x1b[4l"),
            (TermMode::FOCUS_IN_OUT, "\x1b[?1004h", "\x1b[?1004l"),
            (TermMode::SHOW_CURSOR, "\x1b[?25h", "\x1b[?25l"),
            (TermMode::LINE_FEED_NEW_LINE, "\x1b[20h", "\x1b[20l"),
            (TermMode::ALTERNATE_SCROLL, "\x1b[?1007h", "\x1b[?1007l"),
            (TermMode::URGENCY_HINTS, "\x1b[?1042h", "\x1b[?1042l"),
        ] {
            if wanted.contains(flag) != current.contains(flag) {
                let sequence = if wanted.contains(flag) {
                    enable
                } else {
                    disable
                };
                restored
                    .feed(sequence.as_bytes(), FeedSource::Replay)
                    .record(&mut events);
            }
        }
    }
    // The first continuation must see the terminal already restored and the parser still open.
    restored
        .feed(
            snapshot.pending_escape_tail_ansi.as_bytes(),
            FeedSource::Replay,
        )
        .record(&mut events);
    restored.utf8 = utf8;
    *emulator = restored;
    Ok(events)
}

pub(super) fn capture(grid: &Grid<Cell>, history: usize, escapes: bool) -> String {
    let cols = grid.columns();
    let first = -(history.min(grid.history_size()) as i32);
    let last = grid.screen_lines() as i32 - 1;
    let mut out = String::new();
    let mut previous = Pen::default();
    for line in first..=last {
        let row = &grid[Line(line)];
        let wraps = line < last && row[Column(cols - 1)].flags.contains(Flags::WRAPLINE);
        let end = if wraps {
            cols
        } else {
            (0..cols)
                .rfind(|&col| cell_has_content(&row[Column(col)]))
                .map_or(0, |col| col + 1)
        };
        for col in 0..end {
            let cell = &row[Column(col)];
            if cell
                .flags
                .intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER)
            {
                continue;
            }
            if escapes {
                let next = Pen::from_cell(cell);
                capture_sgr(&mut out, &previous, &next);
                previous = next;
            }
            out.push(if cell.c == '\t' { ' ' } else { cell.c });
            if let Some(extra) = cell.zerowidth() {
                out.extend(extra);
            }
        }
        if !wraps {
            out.push('\n');
        }
    }
    out
}

fn capture_sgr(out: &mut String, previous: &Pen, next: &Pen) {
    let attributes = Flags::BOLD
        | Flags::DIM
        | Flags::ITALIC
        | Flags::ALL_UNDERLINES
        | Flags::INVERSE
        | Flags::HIDDEN
        | Flags::STRIKEOUT;
    let reset = ((previous.flags & attributes) - next.flags).bits() != 0;
    let before = if reset {
        Pen::default()
    } else {
        Pen {
            flags: previous.flags,
            fg: previous.fg,
            bg: previous.bg,
            ..Pen::default()
        }
    };
    let mut codes = Vec::new();
    if reset {
        codes.push("0");
    }
    for (flag, sgr) in [
        (Flags::BOLD, "1"),
        (Flags::DIM, "2"),
        (Flags::ITALIC, "3"),
        (Flags::ALL_UNDERLINES, "4"),
        (Flags::INVERSE, "7"),
        (Flags::HIDDEN, "8"),
        (Flags::STRIKEOUT, "9"),
    ] {
        if next.flags.intersects(flag) && !before.flags.intersects(flag) {
            codes.push(sgr);
        }
    }
    if !codes.is_empty() {
        write!(out, "\x1b[{}m", codes.join(";")).unwrap();
    }
    for (base, from, to) in [(30, before.fg, next.fg), (40, before.bg, next.bg)] {
        if from == to {
            continue;
        }
        match (to, project_color(to)) {
            (Color::Named(_), Some(CellColor::Palette(i))) if i < 8 => {
                write!(out, "\x1b[{}m", base + i).unwrap()
            }
            (Color::Named(_), Some(CellColor::Palette(i))) if i < 16 => {
                write!(out, "\x1b[{}m", base + 60 + i - 8).unwrap()
            }
            (_, Some(CellColor::Palette(i))) => write!(out, "\x1b[{};5;{i}m", base + 8).unwrap(),
            (_, Some(CellColor::Rgb([r, g, b]))) => {
                write!(out, "\x1b[{};2;{r};{g};{b}m", base + 8).unwrap()
            }
            _ => write!(out, "\x1b[{}m", base + 9).unwrap(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkpoint_blocks_track_trimming_reflow_clear_and_alternate_screen() {
        let mut emulator = AlacrittyEmulator::new(24, 8).unwrap();
        for index in 0..10_050 {
            emulator.feed(format!("before-{index}\r\n").as_bytes(), FeedSource::Live);
        }
        let mut rows = HistoryRows::default();
        assert!(!rows.collect(&emulator, 0, usize::MAX));
        assert!(rows.rows.len() <= 256);
        emulator.feed(&b"more\r\n".repeat(100), FeedSource::Live);
        assert!(!rows.collect(&emulator, 0, usize::MAX));
        assert_eq!(
            rows.export(&emulator, usize::MAX)(),
            emulator.export_snapshot()
        );

        let mut rows = HistoryRows::default();
        assert!(!rows.collect(&emulator, 0, usize::MAX));
        emulator.resize(16, 4).unwrap();
        assert!(!rows.collect(&emulator, 1, usize::MAX));
        emulator.feed(b"\x1b[3J", FeedSource::Live);
        emulator.feed(&b"fresh\r\n".repeat(800), FeedSource::Live);
        emulator.feed(b"\x1b[?1049hOTHER", FeedSource::Live);
        while !rows.collect(&emulator, 1, usize::MAX) {}
        let original = emulator.export_snapshot();
        let export = rows.export(&emulator, usize::MAX);
        emulator.feed(b"post-cut", FeedSource::Live);
        assert_eq!(export(), original);
    }

    #[test]
    fn viewport_and_recent_copy_only_the_selected_rows_in_both_buffers() {
        let mut emulator = AlacrittyEmulator::new(120, 40).unwrap();
        emulator.feed(&b"same line\r\n".repeat(10_100), FeedSource::Live);
        emulator.feed(
            b"\x1b[10;4H\x1b7\x1b[30;1H\x1b[31mvisible",
            FeedSource::Live,
        );
        for alternate in [false, true] {
            if alternate {
                emulator.feed(b"\x1b[?1049hother buffer", FeedSource::Live);
            }
            for history in [0, 310] {
                let cut = emulator.snapshot_capture(history);
                assert_eq!(cut.history_rows(), 10_000);
                let export = &cut.export;
                let normal = export.normal.as_ref().unwrap_or(&export.active);
                assert_eq!(normal.total_lines(), 40 + history);
                if alternate {
                    assert_eq!(export.active.total_lines(), 40);
                }
                assert_eq!(
                    cut.bounded_snapshot(history, usize::MAX).unwrap(),
                    emulator.wire_snapshot(history),
                    "saved cursor, modes and content must match the live export"
                );
            }
        }
    }

    #[test]
    fn bounded_exports_keep_only_requested_rows_and_their_links_at_the_cut() {
        let mut emulator = AlacrittyEmulator::new(80, 6).unwrap();
        emulator.feed(b"discarded history\r\n", FeedSource::Live);
        emulator.feed(&b"old row\r\n".repeat(2_000), FeedSource::Live);
        emulator.feed(
            b"\x1b]8;;https://example.org\x07link\x1b]8;;\x07\r\n1\r\n2\r\n3\r\n4\r\n5\r\n6",
            FeedSource::Live,
        );
        let viewport = export_bounded(&emulator, 0, 4096).unwrap();
        assert!(!viewport.snapshot_ansi.contains("link"));
        assert!(viewport.osc_links.is_empty());
        let cut = HistoryRows::default().export(&emulator, 1);
        emulator.feed(b"after-cut", FeedSource::Live);
        let snapshot = cut();
        assert!(snapshot.snapshot_ansi.contains("link"));
        assert!(!snapshot.snapshot_ansi.contains("old row"));
        assert!(!snapshot.snapshot_ansi.contains("after-cut"));
        assert_eq!(snapshot.osc_links.len(), 1);
        assert_eq!(snapshot.osc_links[0].row, 0);
        assert_eq!(snapshot.scrollback_lines, 1);
    }

    #[test]
    fn line_text_ignores_cells_beyond_visible_width() {
        // Alacritty can retain storage to the right of the visible grid.
        let mut row = Row::<Cell>::new(6);
        row[Column(0)].c = 'A';
        row[Column(5)].c = 'B';
        assert_eq!(line_text(&row, 4), "A");
    }

    #[test]
    fn plain_viewport_replays_partial_escape_and_pending_wrap_inside_margins() {
        let mut source = AlacrittyEmulator::new(6, 5).unwrap();
        source.feed(
            "top\x1b[5;1Hbottom\x1b[2;4r\x1b[?6h\x1b[3;1Habcd界\x1b[".as_bytes(),
            FeedSource::Live,
        );
        let snapshot = plain_viewport(&source);
        assert_eq!(snapshot.pending_escape_tail_ansi, "\x1b[");
        let mut restored = AlacrittyEmulator::new(6, 5).unwrap();
        let replay = snapshot.snapshot_ansi + &snapshot.pending_escape_tail_ansi;
        restored.feed(replay.as_bytes(), FeedSource::Live);
        assert!(restored.backend.term.grid().cursor.input_needs_wrap);
        assert_eq!(restored.backend.scroll_region, (2, 4));
        for emulator in [&mut source, &mut restored] {
            emulator.feed(b"31mZ", FeedSource::Live);
        }
        assert_eq!(restored.state(), source.state());
    }
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
#[test]
fn live_restore_keeps_insert_keypad_focus_hidden_cursor_and_split_csi() {
    let mut a = AlacrittyEmulator::new(80, 24).unwrap();
    a.feed(
        b"AB\r\x1b[4h\x1b=\x1b[?1004h\x1b[?25l\x1b[",
        FeedSource::Replay,
    );
    let mut b = AlacrittyEmulator::new(80, 24).unwrap();
    b.restore_live(&a.export_snapshot(), a.live_parser())
        .unwrap();
    for emu in [&mut a, &mut b] {
        emu.feed(b"31mX", FeedSource::Replay);
        assert!(emu.capture(0, false).starts_with("XAB"));
        let mode = *emu.backend.term.mode();
        assert!(mode.contains(TermMode::INSERT | TermMode::APP_KEYPAD | TermMode::FOCUS_IN_OUT));
        assert!(!mode.contains(TermMode::SHOW_CURSOR));
    }
    assert_eq!(a.backend.term.mode(), b.backend.term.mode());
    assert_eq!(
        a.export_snapshot().snapshot_ansi,
        b.export_snapshot().snapshot_ansi
    );
}

#[test]
fn attach_frames_restore_runtime_modes_after_paint_and_before_tail() {
    for prefix in ["", "\x1b[?1049h"] {
        let mut a = AlacrittyEmulator::new(80, 24).unwrap();
        a.feed(
            format!("{prefix}AB\r\x1b[4h\x1b=\x1b[?1004h\x1b[?25l\x1b[").as_bytes(),
            FeedSource::Live,
        );
        let cut = a.snapshot_capture(0);
        for frame in [
            cut.bounded_snapshot(0, usize::MAX).unwrap(),
            cut.plain_viewport(),
        ] {
            let mut b = AlacrittyEmulator::new(80, 24).unwrap();
            let text = frame.scrollback_ansi
                + &frame.rehydrate_sequences
                + &frame.snapshot_ansi
                + &frame.pending_escape_tail_ansi
                + "31mX";
            b.feed(text.as_bytes(), FeedSource::Replay);
            assert!(b.capture(0, false).starts_with("XAB"));
            assert_eq!(a.backend.term.mode(), b.backend.term.mode());
        }
    }
}
