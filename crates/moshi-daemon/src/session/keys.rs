use crate::protocol::{Error, Result};

pub fn paste(text: &str, bracketed: bool) -> String {
    let mut body = text.replace("\r\n", "\n").replace('\n', "\r");
    if !bracketed {
        return body;
    }
    const END: &str = "\x1b[201~";
    while body.contains(END) {
        body = body.replace(END, "");
    }
    format!("\x1b[200~{body}{END}")
}

pub fn encode(keys: &[&str], application_cursor: bool) -> Result<String> {
    let mut out = String::new();
    for mut key in keys.iter().copied() {
        while let Some(suffix) = key.strip_prefix("M-").filter(|s| !s.is_empty()) {
            out.push('\x1b');
            key = suffix;
        }
        let cursor = match key {
            "Up" => Some('A'),
            "Down" => Some('B'),
            "Right" => Some('C'),
            "Left" => Some('D'),
            "Home" => Some('H'),
            "End" => Some('F'),
            _ => None,
        };
        if let Some(cursor) = cursor {
            out.push_str(if application_cursor { "\x1bO" } else { "\x1b[" });
            out.push(cursor);
            continue;
        }
        if let Some(target) = key.strip_prefix("C-").filter(|s| !s.is_empty()) {
            let ch = match target {
                "@" | "Space" => '\x00',
                "[" => '\x1b',
                "\\" => '\x1c',
                "]" => '\x1d',
                "^" => '\x1e',
                "_" => '\x1f',
                "?" => '\x7f',
                t if t.len() == 1 && t.as_bytes()[0].is_ascii_alphabetic() => {
                    (t.as_bytes()[0].to_ascii_lowercase() - 96).into()
                }
                _ => return Err(Error::new(format!("Unknown control key {key}"))),
            };
            out.push(ch);
            continue;
        }
        out.push_str(match key {
            "Enter" => "\r",
            "Escape" => "\x1b",
            "Tab" => "\t",
            "BTab" => "\x1b[Z",
            "BSpace" => "\x7f",
            "Space" => " ",
            "IC" | "Insert" => "\x1b[2~",
            "DC" | "Delete" => "\x1b[3~",
            "PPage" | "PageUp" | "PgUp" => "\x1b[5~",
            "NPage" | "PageDown" | "PgDn" => "\x1b[6~",
            "F1" => "\x1bOP",
            "F2" => "\x1bOQ",
            "F3" => "\x1bOR",
            "F4" => "\x1bOS",
            "F5" => "\x1b[15~",
            "F6" => "\x1b[17~",
            "F7" => "\x1b[18~",
            "F8" => "\x1b[19~",
            "F9" => "\x1b[20~",
            "F10" => "\x1b[21~",
            "F11" => "\x1b[23~",
            "F12" => "\x1b[24~",
            other => other,
        });
    }
    Ok(out)
}
