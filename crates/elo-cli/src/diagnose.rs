use std::collections::BTreeSet;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, SystemTime};

use elo_protocol::contract::EloProjectContract;
use regex::{Captures, Regex};
use serde::Serialize;
use tokio::process::Command;

use crate::doctor::{self, ContractStatus, Runtime, Sandbox};
use crate::fs_support::open_regular;
use crate::secret::{
    ENV_REFERENCE, KEY_BEGIN, KEY_END, URL_QUERY, line_holds_secret, named_or_standard_secret,
};
use crate::{Environment, VERSION, with_newline};

const LOG_BYTES: u64 = 1024 * 1024;
const LOG_LINES: usize = 100;
const REDACTED: &str = "[redacted]";

macro_rules! pattern {
    ($name:ident, $regex:literal) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($regex).expect("valid regex"));
    };
}

pattern!(LOG_NAME, r"^moshi-v[0-9]+-[A-Za-z0-9_.+-]+\.log$");
pattern!(
    SENSITIVE_ENV,
    r"(?i)token|password|passwd|passphrase|credential|secret|auth|cookie|(?:^|_)(?:key|pat|jwt|psk|pin)(?:_|$)|(?:api|access|private|deploy|client)[_-]?key"
);
pattern!(
    MISSING_SECRET,
    r"(?i)(?P<label>[:=：]|\bis\b|\bwas\b|是|为)\s*(?P<scalar>[|>][-+]?)?\s*$"
);
pattern!(DRIVE, r"(?i-u)^[a-z]:[\\/]?$");
// OSC, DCS, SOS, PM, APC, CSI, and single-character escape sequences.
pattern!(
    ANSI,
    r"(?s)(?:\x1b\]|\u{009d}).*?(?:\x07|\x1b\\|\u{009c})|(?:\x1b[P^_X]|[\u{0090}\u{0098}\u{009e}\u{009f}]).*?(?:\x1b\\|\u{009c})|(?:\x1b\[|\u{009b})[0-?]*[ -/]*[@-~]|\x1b[ -/]*[@-_]"
);
pattern!(V4, r"(?:[0-9]{1,3}\.){3}[0-9]{1,3}");
pattern!(
    V6,
    r"(?i)(?:[0-9a-f]{0,4}:){2,}[0-9a-f:.]*(?:%[a-z0-9_.-]+)?"
);

#[derive(Default)]
pub struct Options<'a> {
    pub data_directory: Option<&'a Path>,
    pub log_file: Option<&'a Path>,
    pub language: Option<&'a str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bundle {
    pub version: u8,
    pub environment: DiagnosticEnvironment,
    pub sandbox: Sandbox,
    pub project_contract: ContractStatus,
    pub log: Log,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticEnvironment {
    pub elo: &'static str,
    pub electron: Option<&'static str>,
    pub runtime: Runtime,
    pub os: &'static str,
    pub os_release: String,
    pub arch: &'static str,
    pub language: &'static str,
}

#[derive(Serialize)]
pub struct Log {
    pub status: &'static str,
    pub tail: Vec<String>,
}

pub async fn collect(cwd: &Path, env: &Environment, options: Options<'_>) -> Bundle {
    let home = env.home();
    let data = options
        .data_directory
        .map(Path::to_owned)
        .or_else(|| default_data_directory(env, home.as_deref()));
    let (project_contract, contract) = doctor::inspect_contract(cwd, env);
    let refs = contract
        .as_ref()
        .map(contract_references)
        .unwrap_or_default();
    let log = collect_log(
        data.as_deref(),
        options.log_file,
        env,
        home.as_deref(),
        &refs,
    );
    let (sandbox, os_release) = tokio::join!(doctor::probe_sandbox(cwd, env), os_release(env));
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        "x86" => "ia32",
        other => other,
    };
    Bundle {
        version: 1,
        environment: DiagnosticEnvironment {
            elo: VERSION,
            electron: None,
            runtime: Runtime::native(),
            os,
            os_release,
            arch,
            language: detect_language(data.as_deref(), options.language, env),
        },
        sandbox,
        project_contract,
        log,
    }
}

impl Bundle {
    pub fn markdown(&self) -> String {
        let env = &self.environment;
        let mut lines = vec![
            "# ELO diagnostics".into(),
            String::new(),
            format!("- ELO {}", env.elo),
            format!("- Electron {}", env.electron.unwrap_or("unavailable")),
            format!("- ELO {} runtime {}", env.runtime.kind, env.runtime.version),
            format!("- OS {} {} ({})", env.os, env.os_release, env.arch),
            format!("- Language {}", env.language),
            format!("- Sandbox {}", self.sandbox.label()),
            format!("- elo.yaml {}", self.project_contract.label()),
            String::new(),
            "## Recent application log".into(),
            String::new(),
            format!("Status: {}", self.log.status),
            String::new(),
        ];
        lines.extend(self.log.tail.iter().map(|line| format!("    {line}")));
        lines.push(String::new());
        lines.join("\n")
    }

    pub fn export(&self, path: &Path) -> Result<(), String> {
        let contents = if path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
        {
            with_newline(serde_json::to_string_pretty(self).map_err(|err| err.to_string())?)
        } else {
            self.markdown()
        };
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let error = |err: io::Error| {
            if err.kind() == io::ErrorKind::AlreadyExists {
                format!("EEXIST: {} already exists.", path.display())
            } else {
                format!("{}: {err}", path.display())
            }
        };
        let mut file = options.open(path).map_err(&error)?;
        file.write_all(contents.as_bytes()).map_err(error)
    }
}

fn default_data_directory(env: &Environment, home: Option<&Path>) -> Option<PathBuf> {
    let path = |key| {
        env.os(key)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
    };
    let config = match std::env::consts::OS {
        "macos" => home.map(|home| home.join("Library").join("Application Support")),
        "windows" => {
            path("APPDATA").or_else(|| home.map(|home| home.join("AppData").join("Roaming")))
        }
        _ => path("XDG_CONFIG_HOME").or_else(|| home.map(|home| home.join(".config"))),
    };
    config.map(|path| path.join("moshi-hub"))
}

fn detect_language(
    data: Option<&Path>,
    preferred: Option<&str>,
    env: &Environment,
) -> &'static str {
    let allowed = |language: &str| -> Option<&'static str> {
        match language {
            "zh-CN" => Some("zh-CN"),
            "en" => Some("en"),
            _ => None,
        }
    };
    if let Some(language) = preferred.and_then(allowed) {
        return language;
    }
    if let Some(data) = data {
        let saved = (|| {
            let mut contents = Vec::new();
            open_regular(&data.join("language.json"), false)
                .ok()?
                .take(4096)
                .read_to_end(&mut contents)
                .ok()?;
            let settings = serde_json::from_slice::<serde_json::Value>(&contents).ok()?;
            allowed(settings.get("language")?.as_str()?)
        })();
        if let Some(language) = saved {
            return language;
        }
    }

    let locale = ["LC_ALL", "LC_MESSAGES", "LANG"]
        .into_iter()
        .find_map(|key| env.text(key).filter(|value| !value.is_empty()))
        .unwrap_or_default();
    if locale.to_ascii_lowercase().starts_with("zh") {
        "zh-CN"
    } else {
        "en"
    }
}

async fn os_release(_env: &Environment) -> String {
    #[cfg(unix)]
    let mut command = {
        let path = if Path::new("/usr/bin/uname").is_file() {
            "/usr/bin/uname"
        } else {
            "/bin/uname"
        };
        let mut command = Command::new(path);
        command.arg("-r");
        command
    };
    #[cfg(windows)]
    let mut command = {
        let root = Path::new(
            _env.os("SystemRoot")
                .unwrap_or_else(|| r"C:\Windows".as_ref()),
        );
        let mut command = Command::new(root.join("System32").join("cmd.exe"));
        command
            .args(["/d", "/c", "ver"])
            .creation_flags(0x0800_0000);
        command
    };
    #[cfg(not(any(unix, windows)))]
    let mut command = Command::new("uname");
    command.kill_on_drop(true);
    match tokio::time::timeout(Duration::from_secs(2), command.output()).await {
        Ok(Ok(output)) if output.status.success() => {
            String::from_utf8_lossy(&output.stdout).trim().to_owned()
        }
        _ => "unknown".to_owned(),
    }
}

fn contract_references(contract: &EloProjectContract) -> BTreeSet<String> {
    let mcp = serde_json::to_string(&contract.mcp).expect("serializing MCP configuration");
    ENV_REFERENCE
        .captures_iter(&mcp)
        .map(|entry| entry[1].to_owned())
        .collect()
}

fn latest_log(data_directory: &Path) -> io::Result<Option<PathBuf>> {
    let mut logs = Vec::new();
    for entry in fs::read_dir(data_directory.join("daemon"))? {
        let entry = entry?;
        if entry.file_type()?.is_file()
            && entry
                .file_name()
                .to_str()
                .is_some_and(|name| LOG_NAME.is_match(name))
        {
            logs.push((
                entry
                    .metadata()
                    .and_then(|info| info.modified())
                    .unwrap_or(SystemTime::UNIX_EPOCH),
                entry.path(),
            ));
        }
    }
    Ok(logs
        .into_iter()
        .max_by(|(mtime, path), (other_mtime, other_path)| {
            mtime.cmp(other_mtime).then_with(|| other_path.cmp(path))
        })
        .map(|(_, path)| path))
}

fn collect_log(
    data: Option<&Path>,
    log_file: Option<&Path>,
    env: &Environment,
    home: Option<&Path>,
    refs: &BTreeSet<String>,
) -> Log {
    let read = || -> io::Result<Log> {
        let path = match (log_file, data) {
            (Some(path), _) => Some(path.to_owned()),
            (None, Some(data)) => latest_log(data)?,
            (None, None) => None,
        };
        let empty = |status| Log {
            status,
            tail: Vec::new(),
        };
        let Some(path) = path else {
            return Ok(empty("missing"));
        };
        let file = open_regular(&path, false)?;
        if file.metadata()?.len() > LOG_BYTES {
            return Ok(empty("too-large"));
        }

        // Start at the beginning so a PEM block's opening marker is always available to the scrubber.
        let mut bytes = Vec::new();
        file.take(LOG_BYTES + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > LOG_BYTES {
            return Ok(empty("too-large"));
        }
        let text = redact(&String::from_utf8_lossy(&bytes), env, home, refs);
        let lines: Vec<_> = text
            .trim_end()
            .lines()
            .filter(|line| !line.is_empty())
            .collect();
        let tail = lines[lines.len().saturating_sub(LOG_LINES)..]
            .iter()
            .map(|line| (*line).to_owned())
            .collect();
        Ok(Log {
            status: "included",
            tail,
        })
    };

    read().unwrap_or_else(|error| Log {
        status: if error.kind() == io::ErrorKind::NotFound {
            "missing"
        } else {
            "unreadable"
        },
        tail: Vec::new(),
    })
}

pub fn redact(
    source: &str,
    env: &Environment,
    home: Option<&Path>,
    refs: &BTreeSet<String>,
) -> String {
    let text = ANSI
        .replace_all(source, "")
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\t', " ");
    let text: String = text
        .chars()
        .filter(|&ch| ch == '\n' || !ch.is_control())
        .collect();
    let mut text = redact_lines(&text);

    let mut values = BTreeSet::new();
    for (name, value) in env.iter_os() {
        let (Some(name), Some(value)) = (name.to_str(), value.to_str()) else {
            continue;
        };
        if value.is_empty() || !(SENSITIVE_ENV.is_match(name) || refs.contains(name)) {
            continue;
        }
        values.insert(value.to_owned());
        values.insert(json_escaped(value));
        values.insert(encode_uri(value, false));
        values.extend(
            value
                .lines()
                .filter(|line| !line.trim().is_empty())
                .map(str::to_owned),
        );
    }
    // Longest first to cover each encoded or multiline value before its shorter variants.
    let mut values: Vec<_> = values.into_iter().collect();
    values.sort_by_key(|value| std::cmp::Reverse(value.len()));
    for value in values {
        text = text.replace(&value, REDACTED);
    }

    let mut home_paths = BTreeSet::new();
    for path in [
        home.and_then(Path::to_str),
        env.text("HOME"),
        env.text("USERPROFILE"),
    ]
    .into_iter()
    .flatten()
    {
        if path.len() <= 1 || DRIVE.is_match(path) {
            continue;
        }
        let slash = path.replace('\\', "/");
        let backslash = slash.replace('/', "\\");
        home_paths.extend([
            backslash.replace('\\', "\\\\"),
            backslash,
            encode_uri(&slash, false),
            encode_uri(&slash, true),
            slash,
        ]);
    }
    let mut home_paths: Vec<_> = home_paths.into_iter().collect();
    home_paths.sort_by_key(|path| std::cmp::Reverse(path.len()));
    for path in home_paths {
        let escaped = regex::escape(&path);
        // Use case-insensitive replacement for Windows paths even on Unix hosts.
        if let Ok(regex) = Regex::new(&format!("(?i){escaped}")) {
            text = regex.replace_all(&text, "~").into_owned();
        }
    }
    scrub_ips(&text)
}

fn redact_lines(text: &str) -> String {
    let lines: Vec<_> = text.split('\n').collect();
    let mut hidden: Vec<_> = lines.iter().map(|line| line_holds_secret(line)).collect();
    let single_line = hidden.clone();
    let mut skip = vec![false; lines.len()];
    let mut inside_key = false;
    for (index, line) in lines.iter().enumerate() {
        if inside_key {
            skip[index] = true;
            hidden[index] = true;
            inside_key = !KEY_END.is_match(line);
        } else if let Some(start) = KEY_BEGIN.find(line) {
            hidden[index] = true;
            inside_key = !KEY_END.is_match(&line[start.end()..]);
        }
    }
    let whole_secret = named_or_standard_secret(text);
    let mut index = 0;
    while index < lines.len() {
        let line = lines[index];
        if skip[index] || KEY_BEGIN.is_match(line) {
            index += 1;
            continue;
        }
        if let Some(missing) = MISSING_SECRET.captures(line) {
            let label = missing.name("label").expect("label group");
            if !line[..label.start()].ends_with([':', '='])
                && line_holds_secret(&format!("{} value1234", &line[..label.end()]))
            {
                hidden[index] = true;
                let scalar = missing.name("scalar").is_some();
                let mut next = index + 1;
                while next < lines.len() && lines[next].trim().is_empty() {
                    hidden[next] |= scalar;
                    next += 1;
                }
                if next < lines.len() {
                    hidden[next] = true;
                    next += 1;
                }
                if scalar {
                    let indent = indentation(line);
                    while next < lines.len()
                        && (lines[next].trim().is_empty() || indentation(lines[next]) > indent)
                    {
                        hidden[next] = true;
                        next += 1;
                    }
                    index = next;
                    continue;
                }
            }
        }
        if whole_secret
            && index + 1 < lines.len()
            && !single_line[index]
            && !single_line[index + 1]
            && named_or_standard_secret(&format!("{line}\n{}", lines[index + 1]))
        {
            hidden[index] = true;
            hidden[index + 1] = true;
        }
        index += 1;
    }
    if whole_secret {
        let remaining = lines
            .iter()
            .zip(&hidden)
            .map(|(line, &hidden)| if hidden { "" } else { line })
            .collect::<Vec<_>>()
            .join("\n");
        if named_or_standard_secret(&remaining) {
            return REDACTED.into();
        }
    }

    lines
        .into_iter()
        .enumerate()
        .filter(|(index, _)| !skip[*index])
        .map(|(index, line)| {
            if hidden[index] {
                REDACTED.into()
            } else {
                URL_QUERY.replace_all(line, "$1$2?…")
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn indentation(line: &str) -> usize {
    line.bytes().take_while(|&b| b == b' ').count()
}

fn json_escaped(value: &str) -> String {
    let json = serde_json::to_string(value).expect("serializing a string");
    json[1..json.len() - 1].to_owned()
}

fn encode_uri(value: &str, keep_separators: bool) -> String {
    use std::fmt::Write as _;
    let mut encoded = String::new();
    for b in value.bytes() {
        if b.is_ascii_alphanumeric()
            || b"-_.!~*'()".contains(&b)
            || (keep_separators && b";,/?:@&=+$#".contains(&b))
        {
            encoded.push(char::from(b));
        } else {
            write!(encoded, "%{b:02X}").expect("writing to a String");
        }
    }
    encoded
}

fn scrub_ips(text: &str) -> String {
    let text = V6.replace_all(text, |caps: &Captures<'_>| {
        let matched = caps.get(0).expect("whole match");
        let preceding = text[..matched.start()].chars().next_back();
        let trimmed = matched.as_str().trim_end_matches('.');
        let address = trimmed.split('%').next().unwrap_or_default();
        if !preceding.is_some_and(|ch| ch.is_ascii_alphanumeric() || matches!(ch, ':' | '_'))
            && address.parse::<Ipv6Addr>().is_ok()
        {
            format!("[ip]{}", &matched.as_str()[trimmed.len()..])
        } else {
            matched.as_str().to_owned()
        }
    });
    V4.replace_all(&text, |caps: &Captures<'_>| {
        let matched = caps.get(0).expect("whole match");
        let word = |ch: char| ch.is_ascii_alphanumeric() || ch == '_';
        let before = text[..matched.start()].chars().next_back();
        let after = &text[matched.end()..];
        let bounded = !before.is_some_and(|ch| word(ch) || ch == '.')
            && !after.chars().next().is_some_and(word)
            && !after
                .strip_prefix('.')
                .is_some_and(|rest| rest.starts_with(|ch: char| ch.is_ascii_digit()));
        if bounded && matched.as_str().parse::<Ipv4Addr>().is_ok() {
            "[ip]"
        } else {
            matched.as_str()
        }
        .to_owned()
    })
    .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn openssh_pem_header() -> String {
        ["-----BEGIN OPENSSH ", "PRIVATE KEY-----"].concat()
    }

    #[test]
    fn scrubs_secrets_ip_addresses_ansi_and_path_variants() {
        let home = Path::new(r"C:\Users\Jane Doe");
        let env = Environment::from_pairs([
            ("MY_TOKEN", "first-value\nsecond-value"),
            ("PARSE_KEY", "some value!"),
            ("EXPLICIT_REF", "opaque-config-value"),
        ]);
        let refs = BTreeSet::from(["EXPLICIT_REF".to_owned()]);
        let pem_header = openssh_pem_header();
        let input = [
            r"loaded C:\Users\Jane Doe\private\workspace",
            r"loaded C:\\Users\\Jane Doe\\private",
            "loaded file:///c:/users/Jane%20Doe/private",
            "server=100.64.0.1 and [fe80::cafe%wlan0]",
            "IP list ::ffff:192.168.1.2, fd12:3456:789a::1, 192.168.0.2.",
            "Authorization:",
            "  Basic YWRtaW46cGFzcw==",
            "Bearer\tvalue-without-header",
            "API token is |\n  fake token line\n  another fake line",
            "reset proof first-value",
            "reset proof second-value",
            "encoded some%20value!",
            "reference opaque-config-value",
            "url https://example.invalid/mcp?foo=bar",
            "signed https://example.invalid/?%73ig=signed-value",
            &pem_header,
            "all-key-contents",
            "-----END OPENSSH PRIVATE KEY-----",
            "\u{1b}[33mvisible\u{1b}[0m",
        ]
        .join("\n");

        let actual = redact(&input, &env, Some(home), &refs);
        for removed in [
            "Jane",
            "100.64.0.1",
            "fe80::",
            "192.168.1.2",
            "fd12:3456",
            "192.168.0.2",
            "YWRtaW46cGFzcw==",
            "value-without-header",
            "first-value",
            "second-value",
            "fake token line",
            "another fake line",
            "some%20value!",
            "opaque-config-value",
            "foo=bar",
            "signed-value",
            "all-key-contents",
            "\u{1b}",
        ] {
            assert!(!actual.contains(removed), "{removed:?} in {actual}");
        }
        assert!(actual.contains("file:///~/private"), "{actual}");
        assert!(actual.contains("visible"), "{actual}");
        assert!(actual.contains("server=[ip] and [[ip]]"), "{actual}");
    }

    #[tokio::test]
    async fn collects_only_recent_redacted_text_and_bounds_log_size() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("fixture.log");
        let env = Environment::from_pairs([("PATH", ""), ("CUSTOM_INPUT", "custom-value")]);
        let collect = || {
            collect(
                dir.path(),
                &env,
                Options {
                    data_directory: Some(dir.path()),
                    log_file: Some(&path),
                    language: Some("zh-CN"),
                },
            )
        };
        assert_eq!(collect().await.log.status, "missing");
        fs::write(&path, vec![b'x'; (LOG_BYTES + 1) as usize]).unwrap();
        assert_eq!(collect().await.log.status, "too-large");

        let contract = [
            "version: 1",
            "name: Demo",
            "mcp:",
            "  servers:",
            "    example:",
            "      transport: stdio",
            "      command: example",
            "      env:",
            "        SERVER_AUTH: ${CUSTOM_INPUT}",
            "",
        ]
        .join("\n");
        fs::write(dir.path().join("elo.yaml"), contract).unwrap();
        let mut log = format!("old event\n{}\n", openssh_pem_header());
        for _ in 0..150 {
            log.push_str("encrypted-key-body\n");
        }
        log.push_str("-----END OPENSSH PRIVATE KEY-----\n");
        for i in 0..95 {
            use std::fmt::Write as _;
            writeln!(log, "event {i}").unwrap();
        }
        log.push_str("Connecting with custom-value\n");
        fs::write(&path, log).unwrap();
        let result = collect().await;
        assert_eq!(result.project_contract.label(), "valid");
        assert_eq!(result.log.status, "included");
        assert_eq!(
            result.log.tail.last().unwrap(),
            "Connecting with [redacted]"
        );
        let markdown = result.markdown();
        assert!(!markdown.contains("encrypted-key-body"));
        assert!(!markdown.contains("custom-value"));
        assert!(!markdown.contains(path.to_str().unwrap()));

        let daemon = dir.path().join("daemon");
        fs::create_dir(&daemon).unwrap();
        let older = daemon.join("moshi-v1-0.1.0.log");
        fs::write(&older, "old daemon").unwrap();
        fs::File::open(&older)
            .unwrap()
            .set_modified(SystemTime::UNIX_EPOCH)
            .unwrap();
        fs::write(daemon.join("moshi-v1-0.1.0+rust.log"), "new daemon").unwrap();
        fs::write(daemon.join("terminal.transcript"), "transcript").unwrap();
        let bundle = super::collect(
            dir.path(),
            &env,
            Options {
                data_directory: Some(dir.path()),
                ..Options::default()
            },
        )
        .await;
        assert_eq!(bundle.log.tail, ["new daemon"]);
    }
}
