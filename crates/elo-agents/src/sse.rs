//! Incremental SSE parsing. Single-line events borrow the current input chunk.
//! Lines spanning chunks and multi-line data are copied only when assembly requires it.

use std::borrow::Cow;

use elo_protocol::error::CoreResult;

use crate::model::protocol;

const MAX_EVENT: usize = 16 * 1024 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub struct SseEvent<'a> {
    pub event: Option<Cow<'a, str>>,
    pub data: Cow<'a, str>,
}

impl SseEvent<'_> {
    pub fn is_done(&self) -> bool {
        self.data.trim() == "[DONE]"
    }
}

#[derive(Default)]
pub struct SseParser {
    line: Vec<u8>,
    event: Option<String>,
    data: Option<String>,
    skip_lf: bool,
    first_line_read: bool,
}

impl SseParser {
    pub fn push(
        &mut self,
        mut chunk: &[u8],
        mut emit: impl FnMut(SseEvent<'_>) -> CoreResult<()>,
    ) -> CoreResult<()> {
        let mut event = self.event.take().map(Cow::Owned);
        let mut data = self.data.take().map(Cow::Owned);
        while !chunk.is_empty() {
            if std::mem::take(&mut self.skip_lf) && chunk[0] == b'\n' {
                chunk = &chunk[1..];
                continue;
            }
            let Some(end) = chunk.iter().position(|byte| matches!(byte, b'\r' | b'\n')) else {
                self.extend_line(chunk)?;
                break;
            };
            self.skip_lf = chunk[end] == b'\r';
            let bytes = &chunk[..end];
            chunk = &chunk[end + 1..];
            if self.line.is_empty() {
                parse_line(
                    bytes,
                    &mut self.first_line_read,
                    &mut event,
                    &mut data,
                    &mut emit,
                )?;
            } else {
                self.extend_line(bytes)?;
                let mut assembled_event = event.take().map(|value| Cow::Owned(value.into_owned()));
                let mut assembled_data = data.take().map(|value| Cow::Owned(value.into_owned()));
                parse_line(
                    &self.line,
                    &mut self.first_line_read,
                    &mut assembled_event,
                    &mut assembled_data,
                    &mut emit,
                )?;
                event = assembled_event.map(|value| Cow::Owned(value.into_owned()));
                data = assembled_data.map(|value| Cow::Owned(value.into_owned()));
                self.line.clear();
            }
        }
        self.event = event.map(Cow::into_owned);
        self.data = data.map(Cow::into_owned);
        Ok(())
    }

    /// SSE dispatches only at a blank line. A partial event at EOF is never delivered.
    pub fn has_partial_event(&self) -> bool {
        !self.line.is_empty() || self.data.is_some() || self.event.is_some()
    }

    fn extend_line(&mut self, bytes: &[u8]) -> CoreResult<()> {
        if self.line.len() + bytes.len() > MAX_EVENT {
            return Err(protocol("SSE line exceeds 16 MiB"));
        }
        self.line.extend_from_slice(bytes);
        Ok(())
    }
}

fn parse_line<'a>(
    bytes: &'a [u8],
    first_line_read: &mut bool,
    event: &mut Option<Cow<'a, str>>,
    data: &mut Option<Cow<'a, str>>,
    emit: &mut impl FnMut(SseEvent<'_>) -> CoreResult<()>,
) -> CoreResult<()> {
    if bytes.len() > MAX_EVENT {
        return Err(protocol("SSE line exceeds 16 MiB"));
    }
    let bytes = if std::mem::replace(first_line_read, true) {
        bytes
    } else {
        bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes)
    };
    if bytes.is_empty() {
        let name = event.take();
        if let Some(data) = data.take() {
            emit(SseEvent {
                event: name.filter(|name| !name.is_empty()),
                data,
            })?;
        }
        return Ok(());
    }
    if bytes.starts_with(b":") {
        return Ok(());
    }
    let line = std::str::from_utf8(bytes).map_err(|_| protocol("SSE line has invalid UTF-8"))?;
    let (field, value) = line.split_once(':').unwrap_or((line, ""));
    let value = value.strip_prefix(' ').unwrap_or(value);
    match field {
        "event" => *event = Some(Cow::Borrowed(value)),
        "data" => {
            if let Some(current) = data {
                if current.len() + 1 + value.len() > MAX_EVENT {
                    return Err(protocol("SSE data exceeds 16 MiB"));
                }
                let current = current.to_mut();
                current.push('\n');
                current.push_str(value);
            } else {
                *data = Some(Cow::Borrowed(value));
            }
        }
        _ => {}
    }
    Ok(())
}
