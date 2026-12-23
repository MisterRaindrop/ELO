//! Stable, per-installation HMAC markers for persisted knowledge material.

use std::collections::HashSet;

use regex::{Captures, Regex, RegexBuilder};
use sha2::{Digest, Sha256};

use crate::re;

#[derive(Debug, Default, Clone)]
pub struct RedactorOptions {
    pub contacts: bool,
    pub redact_always: Vec<String>,
    pub redact_never: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct Redactor {
    key: [u8; 64],
    contacts: bool,
    always: Vec<Regex>,
    never: HashSet<String>,
}

impl Redactor {
    pub fn new(key: impl AsRef<[u8]>, options: RedactorOptions) -> Self {
        let input = key.as_ref();
        let mut key = [0; 64];
        if input.len() > key.len() {
            key[..32].copy_from_slice(&Sha256::digest(input));
        } else {
            key[..input.len()].copy_from_slice(input);
        }
        let mut custom: Vec<_> = options
            .redact_always
            .iter()
            .map(|word| word.trim())
            .filter(|word| !word.is_empty())
            .collect();
        custom.sort_by_key(|word| std::cmp::Reverse(word.encode_utf16().count()));
        let fragments: Vec<_> = custom.iter().map(|word| regex::escape(word)).collect();
        // Large custom dictionaries still work when the regex compiler's combined limit is reached.
        let compile = |pattern: &str| RegexBuilder::new(pattern).case_insensitive(true).build();
        let always = if fragments.is_empty() {
            Vec::new()
        } else if let Ok(pattern) = compile(&fragments.join("|")) {
            vec![pattern]
        } else {
            fragments
                .iter()
                .filter_map(|word| compile(word).ok())
                .collect()
        };
        Self {
            key,
            contacts: options.contacts,
            always,
            never: options
                .redact_never
                .into_iter()
                .map(|word| word.trim().to_owned())
                .filter(|word| !word.is_empty())
                .collect(),
        }
    }

    pub fn redact(&self, input: &str) -> String {
        let mut state = Markers {
            redactor: self,
            held: Vec::new(),
        };
        let input = input.replace('\0', "�");
        let mut text = re!(r"\[已(?:脱敏:[a-z0-9-]+:[0-9a-f]{8}|省略:\d+字符)\]")
            .replace_all(&input, |m: &Captures<'_>| state.hold(m[0].into()))
            .into_owned();
        for rule in &self.always {
            // The odd chunks contain internal marker indexes.
            text = text
                .split('\0')
                .enumerate()
                .map(|(index, chunk)| {
                    if index % 2 == 1 {
                        chunk.into()
                    } else {
                        rule.replace_all(chunk, |m: &Captures<'_>| {
                            state.mask("custom", &m[0].to_lowercase())
                        })
                        .into_owned()
                    }
                })
                .collect::<Vec<_>>()
                .join("\0");
        }
        text = replace(
            &text,
            re!(r"(?i)\bdata:([a-z]+/[\w.+-]+);base64,([A-Za-z0-9+/=]{64,})"),
            |m| {
                format!(
                    "data:{};base64,{}",
                    &m[1],
                    state.hold(format!("[已省略:{}字符]", m[2].len()))
                )
            },
        );
        text = replace(
            &text,
            re!(
                r"(?s)-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY-----(?:.*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|[A-Za-z0-9+/=\s:,.-]*)"
            ),
            |m| {
                let kind = m[1]
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join("-")
                    .to_ascii_lowercase();
                let kind = if kind.is_empty() {
                    "private-key".into()
                } else {
                    format!("{kind}-private-key")
                };
                state.mask(&kind, &m[0])
            },
        );
        for (rule, kind) in [
            (
                re!(r"(?-u:\b)(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[A-Z0-9]{16}(?-u:\b)"),
                "aws-key",
            ),
            (
                re!(r"(?-u:\b)sk-(?:ant-|proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}"),
                "api-key",
            ),
            (
                re!(r"(?-u:\b)(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}(?-u:\b)"),
                "stripe-key",
            ),
            (
                re!(r"(?-u:\b)(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})(?-u:\b)"),
                "github-token",
            ),
            (re!(r"(?-u:\b)glpat-[A-Za-z0-9_-]{16,}"), "gitlab-token"),
            (re!(r"(?-u:\b)xox[abposr]-[A-Za-z0-9-]{10,}"), "slack-token"),
            (re!(r"(?-u:\b)AIza[A-Za-z0-9_-]{30,}"), "google-key"),
            (
                re!(
                    r"(?-u:\b)(?:npm_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{30,}|pypi-[A-Za-z0-9_-]{50,})(?-u:\b)"
                ),
                "api-key",
            ),
            (
                re!(r"(?-u:\b)eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"),
                "jwt",
            ),
        ] {
            text = replace(&text, rule, |m| state.mask(kind, &m[0]));
        }
        text = replace(
            &text,
            re!(r"(?-u:\b)(Bearer|Basic|Token)(\s+)([A-Za-z0-9._~+/=-]{12,})"),
            |m| {
                let value = &m[3];
                let (digits, upper, lower) = classes(value);
                if digits > 0 || upper > 0 && lower > 0 {
                    format!("{}{}{}", &m[1], &m[2], state.mask("bearer", value))
                } else {
                    m[0].into()
                }
            },
        );
        text = replace(
            &text,
            re!(r#"(?i)((?-u:\b)[a-z][a-z0-9+.-]*://[^\s/:@"'<>\x00]+:)([^\s/@"'<>\x00]+)@"#),
            |m| format!("{}{}@", &m[1], state.mask("url-password", &m[2])),
        );
        text = replace(
            &text,
            re!(
                r#"(?-u:\b)((?:export\s+)?([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)[A-Z0-9_]*)\s*=\s*)("[^"\n]*"|'[^'\n]*'|[^\s"'`;|&\x00]+)"#
            ),
            |m| {
                if re!(r"(?:_PATH|_FILE|_DIR|_ID|_NAME|_URL|_TYPE|_LENGTH|_SIZE|_COUNT|_HEADER|_ENV)$|MONKEY|KEYBOARD|KEYCHAIN").is_match(&m[2]) {
                m[0].into()
            } else { state.assignment(m, &m[3], "env-secret") }
            },
        );
        for rule in [
            re!(
                r#"(?i)((?:(?-u:\b)|_)(?:password|passwd|passphrase|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|auth[_-]?token|api[_-]?key|apikey|access[_-]?key|private[_-]?key)["']?\s*(?:=>|=|:)\s*)("[^"\n]*"|'[^'\n]*'|[^\s"',;)}\]\x00]+)"#
            ),
            re!(
                r#"(?i)(--(?:password|passwd|token|secret|api-key|apikey|access-token)(?:=|\s+))("[^"\n]*"|'[^'\n]*'|[^\s"';|&\x00]+)"#
            ),
        ] {
            text = replace(&text, rule, |m| state.assignment(m, &m[2], "password"));
        }
        if self.contacts {
            text = replace(
                &text,
                re!(
                    r"(?-u:\b)[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?-u:\b)"
                ),
                |m| {
                    if m[0].to_ascii_lowercase().starts_with("git@") {
                        m[0].into()
                    } else {
                        state.mask("email", &m[0])
                    }
                },
            );
            text = replace(
                &text,
                re!(r"(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}"),
                |m| {
                    let found = m.get(0).expect("whole match");
                    let before =
                        text[..found.start()].ends_with(|c: char| c == '.' || c.is_ascii_digit());
                    let after = text[found.end()..]
                        .bytes()
                        .take_while(|c| *c == b'.' || c.is_ascii_digit())
                        .any(|c| c.is_ascii_digit());
                    if !before
                        && !after
                        && found
                            .as_str()
                            .split('.')
                            .all(|part| part.parse::<u8>().is_ok())
                    {
                        state.mask("private-ip", found.as_str())
                    } else {
                        found.as_str().into()
                    }
                },
            );
            text = replace(
                &text,
                re!(
                    r"(?i)(?:\b(?:phone|mobile|tel)\s*[:=]\s*|\btel:)(\+?[0-9][0-9 ()-]{5,}[0-9])|(?:\+\d{1,3}[ -])?\(\d{3}\)[ -]\d{3}-\d{4}|\b\d{3}-\d{3}-\d{4}\b|\+\d(?:[ -]?\d){8,14}\b|\b1[3-9]\d{9}\b"
                ),
                |m| {
                    let found = m.get(0).expect("whole match");
                    let value = m.get(1).unwrap_or(found);
                    let digits = value.as_str().bytes().filter(u8::is_ascii_digit).count();
                    let adjacent = text[..found.start()]
                        .ends_with(|ch: char| ch.is_ascii_alphanumeric() || ch == '-')
                        || text[found.end()..]
                            .starts_with(|ch: char| ch.is_ascii_alphanumeric() || ch == '-');
                    if (7..=15).contains(&digits) && !adjacent {
                        format!(
                            "{}{}",
                            &text[found.start()..value.start()],
                            state.mask("phone", value.as_str())
                        )
                    } else {
                        found.as_str().into()
                    }
                },
            );
        }
        text = replace(&text, re!(r"[A-Za-z0-9+/_=-]{32,}"), |m| {
            let found = m.get(0).expect("whole match");
            let before = &text[..found.start()];
            if before.ends_with('.')
                || re!(r"(?:ssh-(?:rsa|ed25519|dss)|ecdsa-sha2-nistp\d+)\s+$")
                    .is_match(&before[before.ceil_char_boundary(before.len().saturating_sub(24))..])
                || re!(r"^sha(?:1|256|384|512)-").is_match(found.as_str())
                || !is_high_entropy_secret(found.as_str())
            {
                found.as_str().into()
            } else {
                state.mask("high-entropy", found.as_str())
            }
        });
        re!(r"\x00([0-9]+)\x00")
            .replace_all(&text, |m: &Captures<'_>| {
                m[1].parse::<usize>()
                    .ok()
                    .and_then(|i| state.held.get(i))
                    .cloned()
                    .unwrap_or_default()
            })
            .into_owned()
    }
}

fn replace(text: &str, regex: &Regex, replacement: impl FnMut(&Captures<'_>) -> String) -> String {
    regex.replace_all(text, replacement).into_owned()
}

struct Markers<'a> {
    redactor: &'a Redactor,
    held: Vec<String>,
}

impl Markers<'_> {
    fn hold(&mut self, marker: String) -> String {
        self.held.push(marker);
        format!("\0{}\0", self.held.len() - 1)
    }

    fn mask(&mut self, kind: &str, value: &str) -> String {
        if self.redactor.never.contains(value) {
            return value.into();
        }
        let mut inner = Sha256::new();
        inner.update(self.redactor.key.map(|byte| byte ^ 0x36));
        inner.update(value.as_bytes());
        let mut outer = Sha256::new();
        outer.update(self.redactor.key.map(|byte| byte ^ 0x5c));
        outer.update(inner.finalize());
        let code = hex::encode(&outer.finalize()[..4]);
        self.hold(format!("[已脱敏:{kind}:{code}]"))
    }

    fn assignment(&mut self, captures: &Captures<'_>, raw: &str, kind: &str) -> String {
        let (quote, value) = if raw.starts_with(['"', '\'']) {
            (&raw[..1], &raw[1..raw.len() - 1])
        } else {
            ("", raw)
        };
        let placeholder = re!(r"(?i)^(?:\$\{?[A-Za-z_]\w*\}?|\$\(.*\)|%[A-Za-z_]\w*%|<[^>]*>|\*+|x+|\.\.\.|…|process\.env\..*|os\.environ.*|env\(.*|\{\{.*\}\})$").is_match(value);
        if value.encode_utf16().count() < 3
            || value.contains('\0')
            || placeholder
            || (quote.is_empty()
                && (code_word(value)
                    || value.contains(['(', '<', '>', '{', '}', '[', ']'])
                    || re!(r"^[A-Za-z_][A-Za-z_]*(?:\.[A-Za-z_][A-Za-z_]*)+$").is_match(value)))
        {
            return captures[0].into();
        }
        format!("{}{quote}{}{quote}", &captures[1], self.mask(kind, value))
    }
}

fn code_word(value: &str) -> bool {
    matches!(
        value.to_ascii_lowercase().as_str(),
        "true"
            | "false"
            | "null"
            | "none"
            | "nil"
            | "undefined"
            | "await"
            | "new"
            | "this"
            | "self"
            | "string"
            | "str"
            | "number"
            | "int"
            | "bool"
            | "boolean"
            | "bytes"
            | "any"
            | "unknown"
            | "object"
            | "optional"
            | "option"
            | "return"
            | "function"
            | "const"
            | "let"
            | "var"
            | "required"
            | "yes"
            | "no"
            | "on"
            | "off"
            | "empty"
            | "redacted"
            | "xxx"
            | "xxxx"
            | "changeme"
            | "placeholder"
            | "secret"
            | "password"
            | "token"
            | "env"
            | "process"
            | "os"
    )
}

fn classes(text: &str) -> (usize, usize, usize) {
    (
        text.bytes().filter(u8::is_ascii_digit).count(),
        text.bytes().filter(u8::is_ascii_uppercase).count(),
        text.bytes().filter(u8::is_ascii_lowercase).count(),
    )
}

fn entropy(text: &str) -> f64 {
    let mut counts = [0usize; 256];
    for byte in text.bytes() {
        counts[usize::from(byte)] += 1;
    }
    counts
        .into_iter()
        .filter(|&count| count > 0)
        .map(|count| {
            let p = count as f64 / text.len() as f64;
            -p * p.log2()
        })
        .sum()
}

pub fn is_high_entropy_secret(value: &str) -> bool {
    if value.len() < 32 || re!(r"^(?:[0-9a-f]+|[0-9A-F]+|[0-9_-]+)$").is_match(value)
        || uuid(value) || session_key(value)
        || re!(r"^(?:toolu|srvtoolu|msg|req|call|chatcmpl|resp|run|thread|asst|file|batch)_[A-Za-z0-9]+$").is_match(value) {
        return false;
    }
    let wordy: usize = re!(r"[A-Z]?[a-z]{3,}")
        .find_iter(value)
        .map(|m| m.len())
        .sum();
    if wordy * 10 >= value.len() * 6 {
        return false;
    }
    let parts: Vec<_> = value
        .split(['-', '_', '/', '.', '+', '='])
        .filter(|part| !part.is_empty())
        .collect();
    if (parts.len() >= 3
        && parts
            .iter()
            .all(|part| re!(r"^(?:[A-Za-z][a-z]+|[A-Z]+|\d{1,4})$").is_match(part)))
        || (value.contains('/')
            && parts.len() >= 2
            && parts
                .iter()
                .filter(|part| re!(r"^(?:[a-z][a-z0-9]*|[A-Z][a-z]+)$").is_match(part))
                .count()
                * 2
                >= parts.len())
    {
        return false;
    }
    let (digits, upper, lower) = classes(value);
    digits >= 2
        && (upper > 0 || lower > 0)
        && entropy(value)
            >= if upper == 0 && !value.contains(['+', '/']) {
                4.3
            } else {
                3.8
            }
}

fn uuid(value: &str) -> bool {
    re!(r"(?i)^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$").is_match(value)
}

fn session_key(value: &str) -> bool {
    let mut parts = value.split('/');
    let (Some(host), Some(agent), Some(id), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    if !matches!(agent, "claude" | "codex")
        || !(uuid(id) || re!(r"^[0-9a-f]{16,64}$").is_match(id))
        || !re!(r"^[A-Za-z0-9._-]{1,64}$").is_match(host)
    {
        return false;
    }
    if uuid(host) || host.len() < 20 {
        return true;
    }
    let (digits, upper, lower) = classes(host);
    !(digits >= 2 && upper > 0 && lower > 0 && entropy(host) >= 3.6
        || host.len() >= 32 && is_high_entropy_secret(host))
}
