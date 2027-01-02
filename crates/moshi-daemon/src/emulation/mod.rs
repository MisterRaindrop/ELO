mod alacritty;
mod escapes;
mod resize;
mod snapshot;
mod width;

pub use alacritty::AlacrittyEmulator;
#[cfg(unix)]
pub(crate) use alacritty::LiveParser;
pub use escapes::Utf8Stream;
pub(crate) use snapshot::{HistoryRows, SnapshotCapture};

pub(crate) const MAX_OSC7_URI_BYTES: usize = 4096;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FeedSource {
    Live,
    Replay,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedEvents {
    pub clipboard: Vec<ClipboardEvent>,
    pub shell_marks: Vec<char>,
    pub program_status: Vec<Value>,
    pub replies: Vec<String>,
    #[serde(skip)]
    pub(crate) live: Vec<LiveEvent>,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum LiveEvent {
    Mark(char),
    Reset,
    Report(usize),
}

impl FeedEvents {
    pub(crate) fn record(self, events: &mut Vec<Self>) {
        if self != Self::default() {
            events.push(self);
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ClipboardEvent {
    pub selection: String,
    pub data: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkRange {
    pub row: i32,
    pub start_col: i32,
    pub end_col: i32,
    pub uri: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MouseMode {
    #[default]
    None,
    X10,
    Vt200,
    Drag,
    Any,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Modes {
    pub bracketed_paste: bool,
    pub mouse_tracking: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mouse_tracking_mode: Option<MouseMode>,
    #[serde(default)]
    pub sgr_mouse_mode: bool,
    #[serde(default)]
    pub sgr_mouse_pixels_mode: bool,
    pub application_cursor: bool,
    pub alternate_screen: bool,
    #[serde(default, deserialize_with = "deserialize_kitty_flags")]
    pub kitty_keyboard_flags: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modify_other_keys: Option<u16>,
}

fn deserialize_kitty_flags<'de, D: serde::Deserializer<'de>>(input: D) -> Result<u16, D::Error> {
    let flags = f64::deserialize(input)?;
    if flags.fract() != 0.0 || flags.abs() > ((1u64 << 53) - 1) as f64 {
        return Err(serde::de::Error::custom(
            "kitty flags must be a safe integer",
        ));
    }
    Ok(flags.clamp(0.0, u16::MAX.into()) as u16)
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub snapshot_ansi: String,
    pub scrollback_ansi: String,
    pub rehydrate_sequences: String,
    pub cwd: Option<String>,
    pub cols: u16,
    pub rows: u16,
    pub modes: Modes,
    pub scrollback_lines: usize,
    #[serde(default)]
    pub synchronized_output_mode: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub osc_links: Vec<LinkRange>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub pending_escape_tail_ansi: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub pending_utf8_base64: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grid_metadata: Option<GridMetadata>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct GridMetadata {
    pub normal: GridRegisters,
    pub alternate: Option<GridRegisters>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GridRegisters {
    pub saved_y: usize,
    pub first_wrapped: bool,
    pub detached_spacers: Vec<[usize; 2]>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalState {
    pub cols: u16,
    pub rows: u16,
    pub normal: Screen,
    pub alternate: Option<Screen>,
    pub modes: Modes,
    pub wraparound: bool,
    pub cwd: Option<String>,
    pub last_title: Option<String>,
    pub pending_escape_tail_ansi: String,
    pub pending_utf8_base64: String,
    pub osc_links: Vec<LinkRange>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Screen {
    pub cursor: [usize; 2],
    pub saved_cursor: [usize; 2],
    pub lines: Vec<ScreenLine>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ScreenLine {
    pub wrapped: bool,
    pub cells: Vec<CellState>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct CellState {
    pub text: String,
    pub width: u8,
    pub fg: Option<CellColor>,
    pub bg: Option<CellColor>,
    pub attrs: u8,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(untagged)]
pub enum CellColor {
    Palette(u8),
    Rgb([u8; 3]),
}

/// Headless VT contract. The daemon owns PTY I/O and decides whether to forward live replies.
pub trait TerminalEmulator {
    fn feed(&mut self, bytes: &[u8], source: FeedSource) -> FeedEvents;
    fn resize(&mut self, cols: u16, rows: u16) -> std::io::Result<()>;
    fn clear_scrollback(&mut self);
    fn state(&self) -> TerminalState;
    fn export_snapshot(&self) -> Snapshot;
    fn restore_snapshot(&mut self, snapshot: &Snapshot) -> std::io::Result<()>;
}

pub(crate) const MIN_COLUMNS: u16 = 2;

pub fn valid_size(cols: u16, rows: u16) -> bool {
    (1..=1000).contains(&cols) && (1..=500).contains(&rows)
}
