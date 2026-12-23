use std::fmt::Write;

use alacritty_terminal::grid::{Dimensions, Grid};
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::TermMode;
use alacritty_terminal::term::cell::{Cell, Flags, Hyperlink};
use alacritty_terminal::vte::ansi::{
    CharsetIndex, Color, CursorShape, NamedColor, StandardCharset,
};

use super::{EscapeTail, ScreenState};

pub(super) fn serialize(
    state: &ScreenState,
    cwd: Option<&str>,
    tail: &EscapeTail,
    history: usize,
) -> String {
    let mut out = String::new();
    if state.synchronized {
        out.push_str("\x1b[?2026h");
    }
    let mode = *state.term.mode();
    let grid = state.term.grid();
    let mut pen = Pen::default();
    if let Some(normal) = &state.normal {
        draw_grid(&mut out, &mut pen, normal, history);
        restore_cursor(
            &mut out,
            &mut pen,
            normal,
            false,
            (1, normal.screen_lines()),
            true,
        );
        out.push_str("\x1b[?1049h");
    }
    draw_grid(&mut out, &mut pen, grid, history);
    restore_cursor(
        &mut out,
        &mut pen,
        grid,
        mode.contains(TermMode::ORIGIN),
        state.region,
        mode.contains(TermMode::LINE_WRAP),
    );
    for (flag, number) in [
        (TermMode::APP_CURSOR, 1),
        (TermMode::SHOW_CURSOR, 25),
        (TermMode::FOCUS_IN_OUT, 1004),
        (TermMode::ALTERNATE_SCROLL, 1007),
        (TermMode::BRACKETED_PASTE, 2004),
    ] {
        private_mode(&mut out, number, mode.contains(flag));
    }
    if state.x10_mouse {
        out.push_str("\x1b[?9h");
    } else {
        for (flag, number) in [
            (TermMode::MOUSE_REPORT_CLICK, 1000),
            (TermMode::MOUSE_DRAG, 1002),
            (TermMode::MOUSE_MOTION, 1003),
        ] {
            if mode.contains(flag) {
                private_mode(&mut out, number, true);
            }
        }
    }
    if state.pixel_mouse {
        out.push_str("\x1b[?1016h");
    } else if mode.contains(TermMode::SGR_MOUSE) {
        out.push_str("\x1b[?1006h");
    } else if mode.contains(TermMode::UTF8_MOUSE) {
        out.push_str("\x1b[?1005h");
    }
    if mode.contains(TermMode::APP_KEYPAD) {
        out.push_str("\x1b=");
    }
    if mode.contains(TermMode::INSERT) {
        out.push_str("\x1b[4h");
    }
    if mode.contains(TermMode::LINE_FEED_NEW_LINE) {
        out.push_str("\x1b[20h");
    }
    if let Some(modify) = state.modify_other_keys {
        write!(out, "\x1b[>4;{}m", modify as u8).unwrap();
    }
    let kitty = (mode & TermMode::KITTY_KEYBOARD_PROTOCOL).bits() >> 18;
    if kitty != 0 {
        write!(out, "\x1b[={kitty};1u").unwrap();
    }
    let style = state.term.cursor_style();
    let shape = match style.shape {
        CursorShape::Underline => 4,
        CursorShape::Beam => 6,
        _ => 2,
    };
    write!(out, "\x1b[{} q", shape - u8::from(style.blinking)).unwrap();

    for (index, prefix) in [
        (CharsetIndex::G0, '('),
        (CharsetIndex::G1, ')'),
        (CharsetIndex::G2, '*'),
        (CharsetIndex::G3, '+'),
    ] {
        if grid.cursor.charsets[index] == StandardCharset::SpecialCharacterAndLineDrawing {
            write!(out, "\x1b{prefix}0").unwrap();
        }
    }
    match state.charset {
        CharsetIndex::G0 => (),
        CharsetIndex::G1 => out.push('\x0e'),
        CharsetIndex::G2 => out.push_str("\x1bn"),
        CharsetIndex::G3 => out.push_str("\x1bo"),
    }

    for index in 0..=258 {
        if let Some(rgb) = state.term.colors()[index] {
            let value = format!("#{:02x}{:02x}{:02x}", rgb.r, rgb.g, rgb.b);
            if index < 256 {
                write!(out, "\x1b]4;{index};{value}\x1b\\").unwrap();
            } else {
                write!(out, "\x1b]{};{value}\x1b\\", index - 246).unwrap();
            }
        }
    }
    if let Some(path) = cwd {
        write_cwd(&mut out, path);
    }
    out.push_str(&tail.pending);
    out
}

fn write_cwd(out: &mut String, path: &str) {
    out.push_str("\x1b]7;file://");
    match path.as_bytes() {
        [b'a'..=b'z' | b'A'..=b'Z', b':', b'/', ..] => out.push('/'),
        [b'/', b'a'..=b'z' | b'A'..=b'Z', b':', b'/', ..] => out.push_str("remote"),
        _ => (),
    }
    for byte in path.bytes() {
        if byte.is_ascii_alphanumeric() || b"/:-_.".contains(&byte) {
            out.push(byte as char);
        } else {
            write!(out, "%{byte:02X}").unwrap();
        }
    }
    out.push('\x07');
}

fn private_mode(out: &mut String, mode: u16, enabled: bool) {
    write!(out, "\x1b[?{mode}{}", if enabled { 'h' } else { 'l' }).unwrap();
}

fn cup(out: &mut String, col: usize, line: usize) {
    write!(out, "\x1b[{};{}H", line + 1, col + 1).unwrap();
}

fn draw_grid(out: &mut String, pen: &mut Pen, grid: &Grid<Cell>, history: usize) {
    out.push_str("\x1b[?6l\x1b[?7h\x1b[H");
    let cols = grid.columns();
    let first = -(history.min(grid.history_size()) as i32);
    let mut continuation = false;
    for line in first..grid.screen_lines() as i32 {
        let row = &grid[Line(line)];
        let last = row[Column(cols - 1)].flags;
        let wrap = last.contains(Flags::WRAPLINE);
        let end = if wrap {
            cols - usize::from(last.contains(Flags::LEADING_WIDE_CHAR_SPACER))
        } else {
            (0..cols)
                .rfind(|&col| has_content(&row[Column(col)]))
                .map_or(usize::from(continuation), |col| col + 1)
        };
        if line != first && !continuation {
            // CR/LF inherits the current background when scrolling.
            pen.set(out, Pen::default());
            out.push_str("\r\n");
        }
        for col in 0..end {
            let cell = &row[Column(col)];
            if cell.flags.contains(Flags::WIDE_CHAR_SPACER)
                && col > 0
                && row[Column(col - 1)].flags.contains(Flags::WIDE_CHAR)
            {
                continue;
            }
            print_cell(out, pen, cell);
        }
        continuation = wrap;
    }
}

fn has_content(cell: &Cell) -> bool {
    cell.c != ' '
        || cell.bg != Color::Named(NamedColor::Background)
        || cell.zerowidth().is_some()
        || cell.hyperlink().is_some()
        || cell.flags.intersects(
            Flags::WIDE_CHAR_SPACER | Flags::INVERSE | Flags::ALL_UNDERLINES | Flags::STRIKEOUT,
        )
}

fn print_cell(out: &mut String, pen: &mut Pen, cell: &Cell) {
    pen.set(out, Pen::from_cell(cell));
    out.push(if cell.c.is_control() { ' ' } else { cell.c });
    if let Some(extra) = cell.zerowidth() {
        out.extend(extra);
    }
}

fn restore_cursor(
    out: &mut String,
    pen: &mut Pen,
    grid: &Grid<Cell>,
    origin: bool,
    region: (usize, usize),
    wrap: bool,
) {
    let saved = &grid.saved_cursor;
    if saved != &Default::default() {
        cup(
            out,
            saved.point.column.0,
            saved.point.line.0.max(0) as usize,
        );
        pen.set(out, Pen::from_cell(&saved.template));
        out.push_str("\x1b7");
    }
    if region != (1, grid.screen_lines()) {
        write!(out, "\x1b[{};{}r", region.0, region.1).unwrap();
    }
    private_mode(out, 6, origin);
    private_mode(out, 7, wrap);
    let point = grid.cursor.point;
    let y = (point.line.0.max(0) as usize).saturating_sub(if origin { region.0 - 1 } else { 0 });
    let x = point.column.0;
    if wrap && grid.cursor.input_needs_wrap {
        let row = &grid[point.line];
        let base = if x > 0
            && row[Column(x)].flags.contains(Flags::WIDE_CHAR_SPACER)
            && row[Column(x - 1)].flags.contains(Flags::WIDE_CHAR)
        {
            x - 1
        } else {
            x
        };
        cup(out, base, y);
        print_cell(out, pen, &row[Column(base)]);
    } else {
        cup(out, x, y);
    }
    pen.set(out, Pen::from_cell(&grid.cursor.template));
}

#[derive(PartialEq, Eq)]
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
                    | Flags::WRAPLINE),
            underline: cell.underline_color(),
            link: cell.hyperlink(),
        }
    }

    fn set(&mut self, out: &mut String, next: Self) {
        if self.link != next.link {
            if let Some(link) = &next.link {
                write!(out, "\x1b]8;id={};{}\x1b\\", link.id(), link.uri()).unwrap();
            } else {
                out.push_str("\x1b]8;;\x1b\\");
            }
        }
        if (self.fg, self.bg, self.flags, self.underline)
            != (next.fg, next.bg, next.flags, next.underline)
        {
            out.push_str("\x1b[0");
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
                    write!(out, ";{sgr}").unwrap();
                }
            }
            sgr_color(out, 38, next.fg);
            sgr_color(out, 48, next.bg);
            if let Some(color) = next.underline {
                sgr_color(out, 58, color);
            }
            out.push('m');
        }
        *self = next;
    }
}

fn sgr_color(out: &mut String, code: u8, color: Color) {
    match color {
        Color::Named(name) if (name as usize) < 16 => {
            let index = name as u8;
            if code == 58 {
                write!(out, ";58;5;{index}").unwrap();
            } else {
                let sgr = if index < 8 {
                    code - 8 + index
                } else {
                    code + 52 + index - 8
                };
                write!(out, ";{sgr}").unwrap();
            }
        }
        Color::Indexed(index) => write!(out, ";{code};5;{index}").unwrap(),
        Color::Spec(rgb) => write!(out, ";{code};2;{};{};{}", rgb.r, rgb.g, rgb.b).unwrap(),
        _ => (),
    }
}
