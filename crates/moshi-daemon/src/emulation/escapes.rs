use super::LiveEvent;
use super::{ClipboardEvent, FeedEvents, FeedSource, MAX_OSC7_URI_BYTES};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use percent_encoding::percent_decode_str;
use serde_json::{Map, Value, json};
use std::borrow::Cow;

const ESC: u8 = 0x1b;
const TAIL_LIMIT: usize = 4096;
const CLIPBOARD_PAYLOAD_LIMIT: usize = 1024 * 1024;
const QUERY_REPLY: &str =
    "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\";

/// Decode complete UTF-8 scalars while carrying at most three bytes into the next write.
#[derive(Default)]
pub struct Utf8Stream {
    pending: Vec<u8>,
}

impl Utf8Stream {
    pub fn push(&mut self, chunk: &[u8]) -> String {
        if self.pending.is_empty() {
            if let Ok(text) = std::str::from_utf8(chunk) {
                return text.to_owned();
            }
        }
        let mut bytes = std::mem::take(&mut self.pending);
        bytes.extend_from_slice(chunk);
        let mut remaining = bytes.as_slice();
        while let Err(error) = std::str::from_utf8(remaining) {
            let Some(length) = error.error_len() else {
                let start = bytes.len() - remaining.len() + error.valid_up_to();
                self.pending.extend_from_slice(&bytes[start..]);
                bytes.truncate(start);
                break;
            };
            remaining = &remaining[error.valid_up_to() + length..];
        }
        String::from_utf8_lossy(&bytes).into_owned()
    }

    pub fn pending_base64(&self) -> String {
        STANDARD.encode(&self.pending)
    }

    pub fn restore_pending(&mut self, encoded: &str) -> std::io::Result<()> {
        let bytes = STANDARD.decode(encoded).map_err(std::io::Error::other)?;
        if !bytes.is_empty()
            && !std::str::from_utf8(&bytes)
                .is_err_and(|error| error.valid_up_to() == 0 && error.error_len().is_none())
        {
            return Err(std::io::Error::other("invalid pending UTF-8 prefix"));
        }
        self.pending = bytes;
        Ok(())
    }
}

#[derive(Default)]
#[cfg_attr(unix, derive(Clone, serde::Serialize, serde::Deserialize))]
pub(super) struct OscStream {
    pending: String,
    pending_is_live: bool,
    clipboard: OscClipboard,
    pub cwd: Option<String>,
    pub title: Option<String>,
}

impl OscStream {
    pub fn scan<'a>(&mut self, chunk: &'a str, source: FeedSource) -> (FeedEvents, Cow<'a, str>) {
        let mut events = FeedEvents::default();
        let live = source == FeedSource::Live;
        let parser_input = self.clipboard.scan(chunk, live, &mut events.clipboard);
        if self.pending.is_empty() && !chunk.as_bytes().contains(&ESC) {
            return (events, parser_input);
        }
        let mut input = std::mem::take(&mut self.pending);
        let carried = input.len();
        let previous_live = self.pending_is_live;
        input.push_str(chunk);

        let mut cursor = 0;
        while let Some(offset) = input[cursor..].find('\x1b') {
            let start = cursor + offset;
            let frame = &input[start..];
            let frame_is_live = if start < carried {
                previous_live && live
            } else {
                live
            };
            if frame == "\x1b" {
                self.retain(frame, frame_is_live);
                break;
            }
            if !frame.starts_with("\x1b]") {
                if frame_is_live && frame.starts_with("\x1bc") {
                    events.live.push(LiveEvent::Reset);
                }
                cursor = start + 1;
                continue;
            }
            if frame.starts_with("\x1b]52;") {
                cursor = start + 5;
                continue;
            }
            let body = &frame[2..];
            let Some(end) = body
                .bytes()
                .position(|b| matches!(b, ESC | 7 | 0x18 | 0x1a))
            else {
                self.retain(frame, frame_is_live);
                break;
            };
            let terminator = &body.as_bytes()[end..];
            if terminator == [ESC] {
                self.retain(frame, frame_is_live);
                break;
            }

            let (advance, complete) = match terminator {
                [7, ..] => (1, true),
                [ESC, b'\\', ..] => (2, true),
                [ESC, ..] => (0, false),
                _ => (1, false),
            };
            // xterm and the program-status scanner commit OSC on a non-ST ESC.
            if complete || terminator[0] == ESC {
                self.observe(&body[..end], complete, frame_is_live, &mut events);
            }
            cursor = start + 2 + end + advance;
        }
        (events, parser_input)
    }

    fn retain(&mut self, frame: &str, live: bool) {
        if frame.encode_utf16().count() <= TAIL_LIMIT + 1 {
            self.pending.push_str(frame);
            self.pending_is_live = live;
        } else if frame.ends_with('\x1b') {
            self.pending.push('\x1b');
            self.pending_is_live = live;
        }
    }

    fn observe(&mut self, frame: &str, complete: bool, live: bool, events: &mut FeedEvents) {
        let Some((code, body)) = frame.split_once(';') else {
            return;
        };
        match code {
            "0" | "2" if complete => self.title = Some(body.into()),
            "7" if complete && body.len() <= MAX_OSC7_URI_BYTES => {
                if let Some(path) = file_uri_path(body) {
                    self.cwd = Some(path);
                }
            }
            "133" if complete && live => {
                if let "A" | "B" | "C" | "D" = body.split(';').next().unwrap_or_default() {
                    let mark = body.as_bytes()[0] as char;
                    events.live.push(LiveEvent::Mark(mark));
                    if mark != 'B' {
                        events.shell_marks.push(mark);
                    }
                }
            }
            "7501" if live && body.len() <= 4087 => {
                if body.trim() == "?" {
                    events.replies.push(QUERY_REPLY.into());
                } else if let Some(report) = program_report(body) {
                    events
                        .live
                        .push(LiveEvent::Report(events.program_status.len()));
                    events.program_status.push(report);
                }
            }
            _ => {}
        }
    }
}

#[derive(Default)]
#[cfg_attr(unix, derive(Clone, serde::Serialize, serde::Deserialize))]
struct OscClipboard {
    state: ClipboardState,
    live: bool,
    payload: String,
}

#[derive(Clone, Copy, Default)]
#[cfg_attr(unix, derive(serde::Serialize, serde::Deserialize))]
enum ClipboardState {
    #[default]
    Ground,
    Prefix(usize),
    Payload,
    Discard,
}

impl OscClipboard {
    fn scan<'a>(
        &mut self,
        input: &'a str,
        live: bool,
        events: &mut Vec<ClipboardEvent>,
    ) -> Cow<'a, str> {
        const PREFIX: &[u8] = b"\x1b]52;";
        let mut chunk = input;
        let mut parser_input = String::new();
        let mut copied = 0;
        if !live {
            self.live = false;
        }
        while !chunk.is_empty() {
            match self.state {
                ClipboardState::Ground => {
                    let Some(esc) = chunk.find('\x1b') else { break };
                    chunk = &chunk[esc + 1..];
                    self.state = ClipboardState::Prefix(1);
                    self.live = live;
                }
                ClipboardState::Prefix(offset) => {
                    let ch = chunk.chars().next().unwrap();
                    if PREFIX.get(offset).copied().map(u32::from) != Some(u32::from(ch)) {
                        self.state = ClipboardState::Ground;
                        continue;
                    }
                    chunk = &chunk[1..];
                    self.state = if offset + 1 == PREFIX.len() {
                        ClipboardState::Payload
                    } else {
                        ClipboardState::Prefix(offset + 1)
                    };
                }
                ClipboardState::Payload | ClipboardState::Discard => {
                    let end = chunk.find(|ch: char| ch < '\x20').unwrap_or(chunk.len());
                    if matches!(self.state, ClipboardState::Payload) && self.live {
                        if self.payload.len() + end <= CLIPBOARD_PAYLOAD_LIMIT {
                            self.payload.push_str(&chunk[..end]);
                        } else {
                            self.payload = String::new();
                            self.state = ClipboardState::Discard;
                        }
                    }
                    if end > 0 {
                        // The OSC observer owns the clipboard payload. Keep it out of VTE's
                        // raw OSC buffer as well, so an unterminated transfer has one byte cap.
                        let offset = input.len() - chunk.len();
                        parser_input.push_str(&input[copied..offset]);
                        copied = offset + end;
                    }
                    chunk = &chunk[end..];
                    let Some(&control) = chunk.as_bytes().first() else {
                        break;
                    };
                    if matches!(control, ESC | 7 | 0x18 | 0x1a) {
                        // The xterm OSC handler dispatches on BEL or ESC, even when the final
                        // backslash of ST arrives in a later write.
                        if self.live && matches!(control, ESC | 7) {
                            if let Some((selection, data)) = self.payload.split_once(';') {
                                events.push(ClipboardEvent {
                                    selection: selection.into(),
                                    data: data.into(),
                                });
                            }
                        }
                        self.payload = String::new();
                        self.state = ClipboardState::Ground;
                        if control == ESC {
                            continue;
                        }
                    }
                    chunk = &chunk[1..];
                }
            }
        }
        if copied == 0 {
            Cow::Borrowed(input)
        } else {
            parser_input.push_str(&input[copied..]);
            Cow::Owned(parser_input)
        }
    }
}

fn file_uri_path(input: &str) -> Option<String> {
    // Shells may send these characters unescaped. Encode them in the path before URL parsing.
    let mut encoded = input.to_owned();
    if input
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("file://"))
    {
        if let Some(offset) = input[7..].find('/') {
            let path_start = 7 + offset;
            encoded.truncate(path_start);
            let path = &input[path_start..];
            for (index, ch) in path.char_indices() {
                match ch {
                    '%' if !path
                        .as_bytes()
                        .get(index + 1..index + 3)
                        .is_some_and(|digits| digits.iter().all(u8::is_ascii_hexdigit)) =>
                    {
                        encoded.push_str("%25");
                    }
                    '#' | '?' | '\0'..=' ' => {
                        use std::fmt::Write;
                        write!(encoded, "%{:02X}", ch as u32).unwrap();
                    }
                    _ => encoded.push(ch),
                }
            }
        }
    }
    let url = url::Url::parse(&encoded).ok()?;
    if url.scheme() != "file" {
        return None;
    }
    let path = percent_decode_str(url.path())
        .decode_utf8()
        .ok()?
        .into_owned();
    if path.contains('\0') {
        return None;
    }
    #[cfg(windows)]
    {
        let bytes = path.as_bytes();
        if bytes.len() >= 3 && bytes[1].is_ascii_alphabetic() && bytes[2] == b':' {
            let drive = path[1..].replace('/', "\\");
            return Some(if drive.len() == 2 {
                drive + "\\"
            } else {
                drive
            });
        }
        if let Some(host) = url.host_str().filter(|host| *host != "localhost") {
            return Some(format!("\\\\{host}{}", path.replace('/', "\\")));
        }
    }
    Some(path)
}

fn program_report(body: &str) -> Option<Value> {
    let mut pairs = std::collections::HashMap::new();
    let mut texts = Map::new();
    for pair in body.split(':') {
        let Some((key, value)) = pair.split_once('=') else {
            continue;
        };
        let (key, value) = (key.trim(), value.trim());
        let allowed_id_byte = |b: u8| b.is_ascii_alphanumeric() || b"_.+-".contains(&b);
        if key.len() > 16
            || matches!(key, "app" if value.len() > 32)
            || matches!(key, "msg" if value.len() > 2732)
            || matches!(key, "title" if value.len() > 256)
        {
            return None;
        }
        if key == "id"
            && (value.len() > 128
                || value.split('/').count() > 8
                || !value.split('/').all(|part| {
                    (1..=32).contains(&part.len()) && part.bytes().all(allowed_id_byte)
                }))
        {
            return None;
        }
        if key.is_empty()
            || !key.bytes().all(|b| b.is_ascii_lowercase())
            || !value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.,+/=-".contains(&b))
        {
            continue;
        }
        if matches!(key, "msg" | "title") {
            let clean = value.trim_end_matches('=');
            if value.len() - clean.len() > 2
                || !clean
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"+/".contains(&b))
            {
                return None;
            }
            let padded = format!("{clean}{}", "=".repeat((4 - clean.len() % 4) % 4));
            let decoder = base64::engine::GeneralPurpose::new(
                &base64::alphabet::STANDARD,
                base64::engine::GeneralPurposeConfig::new().with_decode_allow_trailing_bits(true),
            );
            let bytes = decoder.decode(padded).ok()?;
            let limit = if key == "msg" { 2048 } else { 192 };
            if bytes.len() > limit {
                return None;
            }
            let text = std::str::from_utf8(&bytes)
                .ok()?
                .trim_start_matches('\u{feff}');
            if text
                .chars()
                .any(|ch| ch <= '\x1f' || ('\x7f'..='\u{9f}').contains(&ch))
            {
                return None;
            }
            if text.is_empty() {
                texts.remove(key);
            } else {
                texts.insert(key.into(), json!(text));
            }
        } else {
            pairs.insert(key, value);
        }
    }
    let state = *pairs.get("state")?;
    if !matches!(
        state,
        "idle" | "working" | "done" | "blocked" | "error" | "clear"
    ) {
        return None;
    }
    texts.insert("state".into(), json!(state));
    texts.insert("id".into(), json!(pairs.get("id")));
    if let Some(&app) = pairs.get("app") {
        if !app.is_empty()
            && app
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.+-".contains(&b))
        {
            texts.insert("app".into(), json!(app));
        }
    }
    if state == "blocked" {
        if let Some(kind @ ("permission" | "question" | "auth")) = pairs.get("kind").copied() {
            texts.insert("kind".into(), json!(kind));
        }
    }
    if matches!(state, "working" | "blocked") {
        if let Some(&digits) = pairs.get("progress") {
            if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
                if let Ok(value) = digits
                    .trim_start_matches('0')
                    .parse::<u8>()
                    .or_else(|error| {
                        if digits.bytes().all(|b| b == b'0') {
                            Ok(0)
                        } else {
                            Err(error)
                        }
                    })
                {
                    if value <= 100 {
                        texts.insert("progress".into(), json!(value));
                    }
                }
            }
        }
    }
    Some(Value::Object(texts))
}

#[derive(Clone, Copy)]
enum State {
    Ground,
    Esc,
    Intermediate,
    Csi,
    Osc,
    String,
    StringEsc,
}

fn introducer(byte: u8) -> State {
    match byte {
        b'[' => State::Csi,
        b']' => State::Osc,
        b'P' | b'X' | b'^' | b'_' => State::String,
        0x20..=0x2f => State::Intermediate,
        0..=0x1f | 0x7f => State::Esc,
        _ => State::Ground,
    }
}

// Follow terminal-partial-escape-tail.ts, including its UTF-16 cap and split ST rule.
pub(super) fn update_tail(tail: &mut String, chunk: &str) {
    if tail.is_empty() && !chunk.as_bytes().contains(&ESC) {
        return;
    }
    let mut input = std::mem::take(tail);
    input.push_str(chunk);
    let mut state = State::Ground;
    let mut start = 0;

    for (index, byte) in input.bytes().enumerate() {
        if matches!(byte, 0x18 | 0x1a) {
            state = State::Ground;
            continue;
        }
        state = match state {
            State::Osc if byte == 7 => State::Ground,
            State::Osc | State::String if byte == ESC => State::StringEsc,
            State::Osc | State::String => state,
            State::StringEsc if byte == b'\\' => State::Ground,
            _ if byte == ESC => {
                start = index;
                State::Esc
            }
            State::StringEsc => {
                start = index - 1;
                introducer(byte)
            }
            State::Esc => introducer(byte),
            State::Intermediate if (0x30..=0x7e).contains(&byte) => State::Ground,
            State::Csi if (0x40..=0x7e).contains(&byte) => State::Ground,
            _ => state,
        };
    }
    match state {
        State::Ground => {}
        State::StringEsc => tail.push('\x1b'),
        _ if input[start..].encode_utf16().count() <= TAIL_LIMIT => tail.push_str(&input[start..]),
        _ => {}
    }
}
