use super::alacritty::{SCROLLBACK_ROWS, SavedModes, WRITTEN_SPACE};
use alacritty_terminal::grid::{Dimensions, Grid, Row};
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::cell::{Cell, Flags};
use alacritty_terminal::vte::ansi::Color;
use std::mem;

struct BufferRow {
    cells: Row<Cell>,
    wrapped: bool,
}

impl BufferRow {
    fn blank(cols: usize) -> Self {
        Self {
            cells: Row::new(cols),
            wrapped: false,
        }
    }
}

struct Reflow {
    start: usize,
    source_widths: Vec<usize>,
    widths: Vec<usize>,
}

pub(super) fn resize(
    grid: &mut Grid<Cell>,
    saved: &mut SavedModes,
    cols: usize,
    rows: usize,
    normal: bool,
) -> usize {
    let old_cols = grid.columns();
    let old_rows = grid.screen_lines();
    let history_limit = if normal { SCROLLBACK_ROWS } else { 0 };
    let capacity = rows + history_limit;
    let mut base = grid.history_size();
    let mut y = grid.cursor.point.line.0 as usize;
    // xterm represents the pending wrap as a column just beyond the old edge.
    let x = grid.cursor.point.column.0 + usize::from(grid.cursor.input_needs_wrap);
    grid.cursor.point.column = Column(x.min(cols - 1));
    grid.cursor.input_needs_wrap = false;
    grid.saved_cursor.point.column.0 = grid.saved_cursor.point.column.0.min(cols - 1);

    let mut wrapped = saved.first_wrapped;
    let mut buffer: Vec<_> = (grid.topmost_line().0..old_rows as i32)
        .map(|y| {
            let mut cells = mem::take(&mut grid[Line(y)]);
            let last = &mut cells[Column(old_cols - 1)];
            let next_wrapped = last.flags.contains(Flags::WRAPLINE);
            last.flags.remove(Flags::WRAPLINE);
            BufferRow {
                cells,
                wrapped: mem::replace(&mut wrapped, next_wrapped),
            }
        })
        .collect();

    // xterm pulls rows from history on growth only when the cursor is on the last row.
    // When shrinking it discards rows below the cursor before growing the history.
    for _ in old_rows..rows {
        if base > 0 && base + y + 1 == buffer.len() {
            base -= 1;
            y += 1;
        } else {
            buffer.push(BufferRow::blank(old_cols));
        }
    }
    for _ in rows..old_rows {
        if base + y + 1 < buffer.len() {
            buffer.pop();
        } else {
            base += 1;
        }
    }
    let trim = buffer.len().saturating_sub(capacity);
    buffer.drain(..trim);
    base = base.saturating_sub(trim);
    saved.absolute_y = saved.absolute_y.saturating_sub(trim);
    y = y.min(rows - 1);

    let mut layout = Vec::new();
    let mut inserted = 0;
    let mut removed = 0;
    let mut len = buffer.len();
    if normal && old_cols != cols {
        if cols < old_cols {
            let mut end = buffer.len();
            while end > 0 {
                let start = group_start(&buffer, end);
                if !(start..end).contains(&(base + y))
                    && (end - start > 1 || trimmed_width(&buffer[start], old_cols) > cols)
                {
                    let group = reflow(&mut buffer[start..end], start, old_cols, cols);
                    let added = group.widths.len().saturating_sub(end - start);
                    inserted += added;
                    let trimmed = if base == 0 && y + 1 != len {
                        (y + added).saturating_sub(capacity)
                    } else {
                        (len + added).saturating_sub(capacity)
                    };
                    for _ in trimmed..added {
                        if base == 0 && y < rows - 1 {
                            y += 1;
                            len -= 1;
                        } else if base < (len + inserted).min(capacity).saturating_sub(rows) {
                            base += 1;
                        }
                    }
                    saved.absolute_y = (saved.absolute_y + added).min(base + rows - 1);
                    // xterm keeps the original rows of a group when its reflow adds no rows.
                    layout.push(group);
                }
                // Viewport adjustment trims the physical tail after the scan. Rows
                // still in this pass can contribute newly wrapped continuations.
                end = start;
            }
            layout.reverse();
        } else {
            let cursor = base + y;
            let mut start = 0;
            while start < buffer.len() {
                let end = start
                    + 1
                    + buffer[start + 1..]
                        .iter()
                        .take_while(|line| line.wrapped)
                        .count();
                if end - start > 1 && !(start..end).contains(&cursor) {
                    let group = reflow(&mut buffer[start..end], start, old_cols, cols);
                    removed += (end - start) - group.widths.len();
                    layout.push(group);
                }
                start = end;
            }
            y = y.saturating_sub(removed.saturating_sub(base));
            saved.absolute_y = saved.absolute_y.saturating_sub(removed);
        }
    }

    // Build the layout before moving cells. Even when narrowing a full scrollback to two
    // columns, only the rows that fit in xterm's history limit enter the grid.
    let total = len + inserted - removed;
    let reflow_trim = total.saturating_sub(capacity);
    let mut skip = reflow_trim;
    let retained = total.min(capacity).max(rows);
    let mut resized = Grid::<Cell>::new(rows, cols, history_limit);
    if retained > rows {
        resized.scroll_up::<Color>(&(Line(0)..Line(rows as i32)), retained - rows);
    }
    let mut line = resized.topmost_line();
    let mut push = |mut row: BufferRow| {
        if skip > 0 {
            skip -= 1;
            return;
        }
        if line == resized.topmost_line() {
            saved.first_wrapped = row.wrapped;
        } else if row.wrapped {
            resized[line - 1i32][Column(cols - 1)]
                .flags
                .insert(Flags::WRAPLINE);
        }
        row.cells.grow(cols);
        resized[line] = row.cells;
        line += 1;
    };

    let mut source = buffer.into_iter().peekable();
    let mut index = 0;
    for group in layout {
        while index < group.start {
            if let Some(row) = source.next() {
                if index < len {
                    push(resize_row(row, old_cols, cols, normal));
                }
            }
            index += 1;
        }
        let mut incoming = source.peek().is_some_and(|row| row.wrapped);
        let old_group_len = group.source_widths.len();
        let remaining = len.saturating_sub(group.start);
        index += old_group_len;
        let mut cells = source
            .by_ref()
            .take(old_group_len)
            .zip(group.source_widths)
            .flat_map(|(mut row, width)| {
                if width == 0 {
                    Vec::new()
                } else {
                    row.cells.front_split_off(width)
                }
            });
        for (offset, &width) in group.widths.iter().enumerate() {
            let mut cells: Vec<_> = cells.by_ref().take(width).collect();
            if offset < remaining || offset >= old_group_len {
                // A short segment before another nonempty segment wraps a wide glyph.
                if width + 1 == cols && group.widths.get(offset + 1).is_some_and(|&next| next > 0) {
                    cells.push(Cell {
                        flags: Flags::LEADING_WIDE_CHAR_SPACER,
                        ..Cell::default()
                    });
                }
                let occupied = cells.len();
                push(BufferRow {
                    cells: Row::from_vec(cells, occupied),
                    wrapped: incoming,
                });
            }
            incoming = true;
        }
        // Zero-width rows (including a trailing empty continuation) may leave the
        // source iterator short of advancing to the next group.
        cells.for_each(drop);
    }
    for row in source.take(len.saturating_sub(index)) {
        push(resize_row(row, old_cols, cols, normal));
    }

    resized.cursor = mem::take(&mut grid.cursor);
    resized.cursor.point.line = Line(y.min(rows - 1) as i32);
    resized.saved_cursor = mem::take(&mut grid.saved_cursor);
    *grid = resized;
    trim + reflow_trim
}

fn group_start(buffer: &[BufferRow], end: usize) -> usize {
    let mut start = end - 1;
    while start > 0 && buffer[start].wrapped {
        start -= 1;
    }
    start
}

fn trimmed_width(row: &BufferRow, cols: usize) -> usize {
    row.cells[..Column(cols)]
        .iter()
        .rposition(has_text)
        .map_or(0, |col| {
            col + 1 + usize::from(row.cells[Column(col)].flags.contains(Flags::WIDE_CHAR))
        })
        .min(cols)
}

fn has_text(cell: &Cell) -> bool {
    cell.c != ' '
        || cell.flags.contains(WRITTEN_SPACE)
        || cell.zerowidth().is_some_and(|chars| !chars.is_empty())
}

fn reflow(group: &mut [BufferRow], start: usize, old_cols: usize, cols: usize) -> Reflow {
    let mut source_widths = Vec::with_capacity(group.len());
    let last = Column(old_cols - 1);
    for index in 1..group.len() {
        let wide_follows = group[index].cells[Column(0)]
            .flags
            .contains(Flags::WIDE_CHAR);
        let cell = &mut group[index - 1].cells[last];
        // Rows skipped by earlier reflow can acquire null padding on growth.
        // xterm treats a null cell before a wide continuation as wrap padding.
        if wide_follows && !has_text(cell) && !cell.flags.contains(Flags::WIDE_CHAR_SPACER) {
            cell.flags.insert(Flags::LEADING_WIDE_CHAR_SPACER);
        }
        let padding = wide_follows && cell.flags.contains(Flags::LEADING_WIDE_CHAR_SPACER);
        source_widths.push(old_cols - usize::from(padding));
    }
    source_widths.push(trimmed_width(&group[group.len() - 1], old_cols));
    let mut widths = Vec::new();
    let mut width = 0;
    for cell in group
        .iter()
        .zip(&source_widths)
        .flat_map(|(line, &len)| &line.cells[..Column(len)])
    {
        if width == cols || (width + 1 == cols && cell.flags.contains(Flags::WIDE_CHAR)) {
            widths.push(width);
            width = 0;
        }
        width += 1;
    }
    widths.push(width);
    if cols < old_cols {
        widths.resize(widths.len().max(group.len()), 0);
    }
    Reflow {
        start,
        source_widths,
        widths,
    }
}

fn resize_row(mut row: BufferRow, old_cols: usize, cols: usize, normal: bool) -> BufferRow {
    // xterm crops the visible alt screen on shrink, retaining its backing row until growth.
    if cols < row.cells.len() && (normal || cols > old_cols) {
        row.cells.shrink(cols);
        if row.cells[Column(cols - 1)].flags.contains(Flags::WIDE_CHAR) {
            row.cells[Column(cols - 1)] = Cell::default();
        }
    }
    row
}
