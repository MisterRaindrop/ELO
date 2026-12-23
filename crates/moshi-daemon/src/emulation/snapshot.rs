use super::alacritty::{AlacrittyEmulator, SavedModes, WRITTEN_SPACE, saved_row};
use super::{
    CellColor, CellState, FeedEvents, FeedSource, GridMetadata, GridRegisters, LinkRange, Modes,
    MouseMode, Screen, ScreenLine, Snapshot, TerminalEmulator, TerminalState,
};
use alacritty_terminal::grid::{Dimensions, Grid, Row};
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::TermMode;
use alacritty_terminal::term::cell::{Cell, Flags, Hyperlink};
use alacritty_terminal::vte::ansi::{Color, NamedColor};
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
        osc_links: links(grid, usize::MAX, usize::MAX).unwrap(),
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

fn links(grid: &Grid<Cell>, history: usize, limit: usize) -> Option<Vec<LinkRange>> {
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
    Export::capture(emulator, |grid| grid).render(history, limit)
}

// Wire snapshots borrow the grids. A disk checkpoint owns a point-in-time
// copy, so ANSI serialization and hyperlink traversal run outside Server.state.
struct Export<G> {
    active: G,
    normal: Option<G>,
    saved: SavedModes,
    normal_saved: SavedModes,
    scroll_region: (usize, usize),
    normal_region: (usize, usize),
    origin: bool,
    wrap: bool,
    app_cursor: bool,
    snapshot: Snapshot,
}

impl<G: std::borrow::Borrow<Grid<Cell>>> Export<G> {
    fn capture<'a>(emulator: &'a AlacrittyEmulator, take: impl Fn(&'a Grid<Cell>) -> G) -> Self {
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
            snapshot,
        }
    }

    fn render(&self, history: usize, limit: usize) -> Option<Snapshot> {
        let active = self.active.borrow();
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
        let mut remaining = limit.checked_sub(snapshot.snapshot_ansi.len())?;
        if let Some(grid) = &self.normal {
            snapshot.scrollback_ansi = serialize_grid(
                grid.borrow(),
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
                normal: registers(normal.borrow(), self.normal_saved),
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
            grid: &Grid<Cell>,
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

        let active = self.active.borrow();
        let mut snapshot = self.snapshot.clone();
        snapshot.snapshot_ansi = plain_grid(active, self.scroll_region, self.origin, self.wrap);
        snapshot.scrollback_ansi = self.normal.as_ref().map_or_else(String::new, |grid| {
            plain_grid(
                grid.borrow(),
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
    export: Export<Grid<Cell>>,
    total_history: usize,
    frame_restore: Option<String>,
}

impl SnapshotCapture {
    pub(crate) fn capture(emulator: &AlacrittyEmulator) -> Self {
        Self {
            export: Export::capture(emulator, Grid::clone),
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

pub(crate) fn history_export(
    emulator: &AlacrittyEmulator,
    lines: usize,
) -> impl FnOnce() -> Snapshot + use<> {
    // A bounded checkpoint retry should not duplicate a large backing grid
    // just to render its last few lines. Keep large exports off the PTY lock.
    let grid = emulator.backend.term.grid();
    let cells =
        (grid.screen_lines() + lines.min(emulator.history_rows())).saturating_mul(grid.columns());
    let captured = if lines < emulator.history_rows() && cells <= 64 * 1024 {
        Ok(export_with_history(emulator, lines))
    } else {
        Err(Export::capture(emulator, Grid::clone))
    };
    move || captured.unwrap_or_else(|export| export.render(lines, usize::MAX).unwrap())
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
    fn plain_grid(grid: &Grid<Cell>, region: (usize, usize), origin: bool, wrap: bool) -> String {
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
    let backend = &emulator.backend;
    let mut snapshot = snapshot_with_ansi(
        emulator,
        plain_grid(
            backend.term.grid(),
            backend.scroll_region,
            backend.term.mode().contains(TermMode::ORIGIN),
            backend.wrap(),
        ),
        backend.normal.as_ref().map_or_else(String::new, |grid| {
            plain_grid(
                grid,
                backend.normal_region,
                backend.normal_saved.origin,
                backend.normal_saved.wrap,
            )
        }),
    );
    snapshot.cwd = None;
    snapshot.last_title = None;
    snapshot.pending_escape_tail_ansi.clone_from(&emulator.tail);
    snapshot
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
    for (flag, sequence) in [
        (TermMode::APP_KEYPAD, "\x1b[?66h"),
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

fn registers(grid: &Grid<Cell>, saved: SavedModes) -> GridRegisters {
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
    grid: &Grid<Cell>,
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
    let saved_y = saved_row(grid, saved);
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
    grid: &Grid<Cell>,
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

fn pending_wrap_cell(grid: &Grid<Cell>) -> (usize, &Cell) {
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
        let cut = history_export(&emulator, 1);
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
