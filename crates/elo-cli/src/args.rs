use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use serde_json::{Map, Value, json};

use crate::{
    control_client::{Action, Request},
    desktop_commands,
};

pub const HELP: &str = concat!(
    include_str!("help.txt"),
    "\nHeadless gateway\n  elo serve [--supervise]\n  elo serve service <install|status|uninstall>\n"
);

#[derive(Debug)]
pub struct Invocation {
    pub json: bool,
    pub command: Command,
}

#[derive(Debug)]
pub enum Command {
    Help,
    Version,
    Init { force: bool },
    Validate(Option<PathBuf>),
    Doctor,
    Diagnose(Option<PathBuf>),
    Headless(Option<PathBuf>),
    Control(Request),
    Desktop(desktop_commands::DesktopRequest),
    Skill,
    Serve(crate::serve_service::ServeCommand),
}

const VALUE_FLAGS: &[&str] = &[
    "--prompt",
    "--backend",
    "--timeout",
    "--title",
    "--question",
    "--option",
    "--command",
    "--severity",
    "--evidence",
    "--file",
    "--line",
    "--out",
    "--host",
    "--repo",
    "--branch",
    "--base",
    "--target",
    "--path",
    "--cwd",
    "--agent",
    "--name",
    "--model",
    "--task",
    "--lines",
    "--text",
    "--id",
    "--bucket",
    "--event",
    "--limit",
    "--message",
];

/// Detect the output mode even if usage validation fails partway through parsing.
pub fn wants_json(argv: &[String]) -> bool {
    let mut tokens = argv.iter().map(String::as_str);
    let mut serve = false;
    while let Some(token) = tokens.next() {
        match token {
            "--" => break,
            "--json" => return true,
            "serve" => serve = true,
            flag if VALUE_FLAGS.contains(&flag)
                || serve && crate::serve_service::value_flag(flag) =>
            {
                tokens.next();
            }
            _ => {}
        }
    }
    false
}

#[derive(Default)]
pub(crate) struct Spec {
    switches: &'static [&'static str],
    options: &'static [&'static str],
    repeatable: &'static [&'static str],
    explicit_values: bool,
}

impl Spec {
    pub(crate) fn desktop(
        options: &'static [&'static str],
        switches: &'static [&'static str],
    ) -> Self {
        Self {
            options,
            switches,
            ..Self::default()
        }
    }
}

#[derive(Default)]
pub(crate) struct Flags<'a> {
    switches: HashSet<&'a str>,
    pub(crate) options: HashMap<&'a str, &'a str>,
    repeated: HashMap<&'a str, Vec<&'a str>>,
    pub(crate) positionals: Vec<&'a str>,
}

impl<'a> Flags<'a> {
    fn parse(tokens: &'a [String], spec: Spec) -> Result<Self, String> {
        let mut parsed = Self::default();
        let mut tokens = tokens.iter().map(String::as_str);
        while let Some(token) = tokens.next() {
            if token == "--" {
                parsed.positionals.extend(tokens);
                break;
            }
            if token == "-h" {
                parsed.switches.insert("help");
                continue;
            }
            let Some(flag) = token.strip_prefix("--") else {
                if token.starts_with('-') && token.len() > 1 {
                    return Err(format!("Unknown option: {token}"));
                }
                parsed.positionals.push(token);
                continue;
            };
            let (name, inline) = match flag.split_once('=') {
                Some((name, value)) => (name, Some(value)),
                None => (flag, None),
            };
            if matches!(name, "json" | "help" | "version") || spec.switches.contains(&name) {
                if inline.is_some() {
                    return Err(format!("Flag --{name} does not take a value."));
                }
                parsed.switches.insert(name);
            } else if spec.options.contains(&name) || spec.repeatable.contains(&name) {
                let value = inline
                    .or_else(|| {
                        tokens
                            .next()
                            .filter(|value| !spec.explicit_values || !value.starts_with('-'))
                    })
                    .ok_or_else(|| format!("Missing value for option --{name}."))?;
                if spec.repeatable.contains(&name) {
                    parsed.repeated.entry(name).or_default().push(value);
                } else {
                    parsed.options.insert(name, value);
                }
            } else {
                return Err(format!("Unknown option: --{name}"));
            }
        }
        Ok(parsed)
    }

    pub(crate) fn has(&self, name: &str) -> bool {
        self.switches.contains(name)
    }

    pub(crate) fn option(&self, name: &str) -> Option<&'a str> {
        self.options
            .get(name)
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
    }

    pub(crate) fn require(&self, name: &str) -> Result<&'a str, String> {
        self.option(name)
            .ok_or_else(|| format!("Missing required option: --{name} <value>"))
    }

    fn repeated(&self, name: &str) -> Vec<&'a str> {
        self.repeated
            .get(name)
            .into_iter()
            .flatten()
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
            .collect()
    }

    pub(crate) fn extra(&self, count: usize) -> Result<(), String> {
        match self.positionals.get(count) {
            Some(value) => Err(format!("Unexpected argument: {value}")),
            None => Ok(()),
        }
    }

    pub(crate) fn positional(&self, message: &str) -> Result<&'a str, String> {
        let value = self
            .positionals
            .first()
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
            .ok_or_else(|| message.to_owned())?;
        self.extra(1)?;
        Ok(value)
    }
}

pub fn parse(argv: &[String]) -> Result<Invocation, String> {
    let mut rest = argv;
    let mut global_json = false;
    let mut help = false;
    let mut version = false;
    while let Some((flag, tail)) = rest.split_first() {
        match flag.as_str() {
            "--json" => global_json = true,
            "-h" | "--help" => help = true,
            "--version" => version = true,
            _ => break,
        }
        rest = tail;
    }
    let invocation = |command| {
        Ok(Invocation {
            json: global_json,
            command,
        })
    };
    if help {
        return invocation(Command::Help);
    }
    if version {
        return invocation(Command::Version);
    }
    let Some((name, mut rest)) = rest.split_first() else {
        return invocation(Command::Help);
    };
    if name == "help" {
        return invocation(Command::Help);
    }

    if name == "serve" {
        return crate::serve_service::parse(rest, global_json);
    }

    let group = match name.as_str() {
        "worker" => &["spawn", "wait"][..],
        "finding" => &["add"],
        "skills" => &["get"],
        _ => desktop_commands::subcommands(name),
    };
    let action = if group.is_empty() {
        name.as_str()
    } else {
        while let Some((flag, tail)) = rest.split_first() {
            if flag != "--json" {
                break;
            }
            global_json = true;
            rest = tail;
        }
        let Some((subcommand, tail)) = rest.split_first() else {
            return Ok(Invocation {
                json: global_json,
                command: Command::Help,
            });
        };
        let command = match subcommand.as_str() {
            "-h" | "--help" => Some(Command::Help),
            "--version" => Some(Command::Version),
            _ => None,
        };
        if let Some(command) = command {
            return Ok(Invocation {
                json: global_json,
                command,
            });
        }
        if !group.contains(&subcommand.as_str()) {
            let expected = match name.as_str() {
                "worker" => "\"spawn\" or \"wait\"",
                "finding" => "\"add\"",
                "skills" => "\"get\"",
                _ => desktop_commands::expected_subcommands(name),
            };
            return Err(format!(
                "Unknown {name} subcommand: {subcommand}. Expected {expected}."
            ));
        }
        rest = tail;
        subcommand.as_str()
    };

    let spec = match (name.as_str(), action) {
        ("init", _) => Spec {
            switches: &["force"],
            ..Spec::default()
        },
        ("run", _) => Spec {
            switches: &["headless"],
            ..Spec::default()
        },
        ("diagnose", _) => Spec {
            options: &["out"],
            explicit_values: true,
            ..Spec::default()
        },
        ("worker", "spawn") => Spec {
            options: &["prompt", "backend"],
            switches: &["read-only", "worktree"],
            ..Spec::default()
        },
        ("worker", "wait") => Spec {
            options: &["timeout"],
            ..Spec::default()
        },
        ("ask", _) => Spec {
            options: &["title", "question"],
            repeatable: &["option"],
            switches: &["no-custom"],
            ..Spec::default()
        },
        ("verify", _) => Spec {
            repeatable: &["command"],
            ..Spec::default()
        },
        ("finding", _) => Spec {
            options: &["title", "severity", "evidence", "file", "line"],
            switches: &["reproduced"],
            ..Spec::default()
        },
        ("status" | "validate" | "doctor" | "skills", _) => Spec::default(),
        (name, action) if !desktop_commands::subcommands(name).is_empty() => {
            desktop_commands::spec(name, action)
        }
        _ => {
            return Err(format!(
                "Unknown command: {name}. Run `moshi --help` for usage."
            ));
        }
    };
    let flags = Flags::parse(rest, spec)?;
    let json = global_json || flags.has("json");
    let command = if flags.has("help") {
        Command::Help
    } else if flags.has("version") {
        Command::Version
    } else if !desktop_commands::subcommands(name).is_empty()
        && !(name == "browser"
            && matches!(action, "open" | "inspect" | "screenshot")
            && flags.option("id").is_none())
    {
        Command::Desktop(desktop_commands::build(name, action, &flags)?)
    } else {
        build_command(name, action, &flags)?
    };
    Ok(Invocation { json, command })
}

fn build_command(name: &str, action: &str, flags: &Flags<'_>) -> Result<Command, String> {
    match (name, action) {
        ("validate" | "run", _) => {
            flags.extra(1)?;
            let path = flags.positionals.first().map(PathBuf::from);
            if name == "validate" {
                return Ok(Command::Validate(path));
            }
            if !flags.has("headless") {
                return Err(
                    "Use 'elo run --headless' to run the project verification commands.".into(),
                );
            }
            return Ok(Command::Headless(path));
        }
        ("worker", "wait") => {
            let worker_id = flags
                .positional("Missing required <workerId> argument for `moshi worker wait`.")?;
            let mut body = Map::from_iter([("workerId".into(), json!(worker_id))]);
            if let Some(raw) = flags.options.get("timeout") {
                let timeout = parse_seconds(raw)
                    .map(|seconds| (seconds * 1000.0).round())
                    .filter(|ms| ms.is_finite())
                    .ok_or("--timeout must be a positive number of seconds.")?;
                let value = if timeout < u64::MAX as f64 {
                    json!(timeout as u64)
                } else {
                    json!(timeout)
                };
                body.insert("timeoutMs".into(), value);
            }
            return Ok(post(Action::WorkerWait, body.into()));
        }
        ("browser", "open") => {
            let url =
                flags.positional("Missing required <url> argument for `moshi browser open`.")?;
            return Ok(post(Action::Browser, json!({"action": "open", "url": url})));
        }
        ("skills", _) => {
            let skill =
                flags.positional("Missing skill name. Example: `moshi skills get moshi-cli`.")?;
            return if skill == "moshi-cli" {
                Ok(Command::Skill)
            } else {
                Err(format!(
                    "Unknown skill \"{skill}\". Available skills: moshi-cli"
                ))
            };
        }
        _ => flags.extra(0)?,
    }
    Ok(match (name, action) {
        ("init", _) => Command::Init {
            force: flags.has("force"),
        },
        ("doctor", _) => Command::Doctor,
        ("diagnose", _) => Command::Diagnose(
            flags
                .options
                .contains_key("out")
                .then(|| flags.require("out").map(PathBuf::from))
                .transpose()?,
        ),
        ("status", _) => Command::Control(Request {
            action: Action::Status,
            body: None,
        }),
        ("worker", "spawn") => {
            let mut body = Map::from_iter([("prompt".into(), json!(flags.require("prompt")?))]);
            insert_text(&mut body, "backend", flags.option("backend"));
            for (flag, field) in [("read-only", "readOnly"), ("worktree", "worktree")] {
                if flags.has(flag) {
                    body.insert(field.into(), Value::Bool(true));
                }
            }
            post(Action::WorkerSpawn, body.into())
        }
        ("ask", _) => {
            let mut body = Map::from_iter([
                ("title".into(), json!(flags.require("title")?)),
                ("question".into(), json!(flags.require("question")?)),
                ("allowCustom".into(), json!(!flags.has("no-custom"))),
            ]);
            let options = flags.repeated("option");
            if !options.is_empty() {
                body.insert("options".into(), json!(options));
            }
            post(Action::Ask, body.into())
        }
        ("verify", _) => {
            let commands = flags.repeated("command");
            post(
                Action::Verify,
                if commands.is_empty() {
                    json!({})
                } else {
                    json!({"commands": commands})
                },
            )
        }
        ("finding", _) => {
            let title = flags.require("title")?;
            let severity = flags.require("severity")?.to_ascii_lowercase();
            if !matches!(severity.as_str(), "high" | "medium" | "low") {
                return Err("--severity must be one of \"high\", \"medium\", or \"low\".".into());
            }
            let mut body = Map::from_iter([
                ("title".into(), json!(title)),
                ("severity".into(), json!(severity)),
                ("evidence".into(), json!(flags.require("evidence")?)),
                ("reproduced".into(), json!(flags.has("reproduced"))),
            ]);
            insert_text(&mut body, "file", flags.option("file"));
            if let Some(line) = flags.options.get("line") {
                let line = line.trim();
                let value = line
                    .parse::<u64>()
                    .ok()
                    .filter(|number| *number > 0 && line.bytes().all(|byte| byte.is_ascii_digit()))
                    .ok_or("--line must be a positive integer.")?;
                body.insert("line".into(), json!(value));
            }
            post(Action::FindingAdd, body.into())
        }
        ("browser", _) => post(Action::Browser, json!({"action": action})),
        _ => unreachable!("commands are checked before parsing flags"),
    })
}

fn parse_seconds(raw: &str) -> Option<f64> {
    let raw = raw.trim();
    // Number() also accepts unsigned hexadecimal, octal and binary literals.
    let value = match raw.get(..2) {
        Some("0x" | "0X") => u64::from_str_radix(&raw[2..], 16).ok()? as f64,
        Some("0o" | "0O") => u64::from_str_radix(&raw[2..], 8).ok()? as f64,
        Some("0b" | "0B") => u64::from_str_radix(&raw[2..], 2).ok()? as f64,
        _ => raw.parse::<f64>().ok()?,
    };
    (value.is_finite() && value > 0.0).then_some(value)
}

fn post(action: Action, body: Value) -> Command {
    Command::Control(Request {
        action,
        body: Some(body),
    })
}

fn insert_text(body: &mut Map<String, Value>, key: &str, value: Option<&str>) {
    if let Some(value) = value {
        body.insert(key.into(), json!(value));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn argv(args: &[&str]) -> Vec<String> {
        args.iter().map(|arg| (*arg).to_owned()).collect()
    }

    #[test]
    fn treats_json_values_and_arguments_as_literals() {
        let tokens = argv(&["worker", "spawn", "--prompt", "--json", "--backend= "]);
        assert!(!wants_json(&tokens));
        let parsed = parse(&tokens).unwrap();
        assert!(!parsed.json);
        let Command::Control(request) = parsed.command else {
            panic!("{parsed:?}")
        };
        assert_eq!(request.body, Some(json!({"prompt": "--json"})));

        let tokens = argv(&["--json", "worker", "wait", "--", "--json"]);
        let parsed = parse(&tokens).unwrap();
        assert!(parsed.json);
        let Command::Control(request) = parsed.command else {
            panic!("{parsed:?}")
        };
        assert_eq!(request.body, Some(json!({"workerId": "--json"})));

        let tokens = argv(&["status", "--", "--json"]);
        assert!(!wants_json(&tokens));
        assert_eq!(parse(&tokens).unwrap_err(), "Unexpected argument: --json");
    }

    #[test]
    fn accepts_global_flags_and_help_before_required_options() {
        for tokens in [
            &[][..],
            &["-h"],
            &["--json", "--help"],
            &["help"],
            &["worker"],
            &["worker", "spawn", "--help"],
            &["finding", "add", "-h"],
            &["browser", "open", "--help"],
            &["skills", "get", "--help"],
            &["run", "-h"],
        ] {
            assert!(
                matches!(parse(&argv(tokens)).unwrap().command, Command::Help),
                "{tokens:?}"
            );
        }
        for tokens in [
            &["--version"][..],
            &["status", "--version"],
            &["--json", "worker", "--version"],
        ] {
            assert!(matches!(
                parse(&argv(tokens)).unwrap().command,
                Command::Version
            ));
        }
        assert!(
            parse(&argv(&["worker", "--json", "wait", "w-1"]))
                .unwrap()
                .json
        );
    }

    #[test]
    fn rejects_usage_before_constructing_requests() {
        for (tokens, message) in [
            (&["bogus"][..], "Unknown command"),
            (&["status", "-x"][..], "Unknown option: -x"),
            (&["status", "--other"][..], "Unknown option: --other"),
            (
                &["status", "--help=false"][..],
                "Flag --help does not take a value",
            ),
            (
                &["status", "--json=true"][..],
                "Flag --json does not take a value",
            ),
            (
                &["worker", "spawn", "--prompt"][..],
                "Missing value for option --prompt",
            ),
            (
                &["worker", "spawn", "--prompt= "][..],
                "Missing required option: --prompt",
            ),
            (&["worker", "wait"][..], "Missing required <workerId>"),
            (
                &["worker", "wait", "id", "--timeout=-0.5"][..],
                "--timeout must",
            ),
            (
                &["worker", "wait", "id", "--timeout=Infinity"][..],
                "--timeout must",
            ),
            (
                &["worker", "wait", "id", "extra"][..],
                "Unexpected argument: extra",
            ),
            (&["worker", "cancel"][..], "Unknown worker subcommand"),
            (
                &["ask", "--question=Who?"][..],
                "Missing required option: --title",
            ),
            (&["finding", "show"][..], "Unknown finding subcommand"),
            (
                &["finding", "add", "--title=t", "--severity=major"][..],
                "--severity must",
            ),
            (
                &[
                    "finding",
                    "add",
                    "--title=t",
                    "--severity=low",
                    "--evidence=e",
                    "--line=0",
                ][..],
                "--line must",
            ),
            (
                &[
                    "finding",
                    "add",
                    "--title=t",
                    "--severity=low",
                    "--evidence=e",
                    "--line=+2",
                ][..],
                "--line must",
            ),
            (&["browser", "open"][..], "Missing required <url>"),
            (&["browser", "close"][..], "Unknown browser subcommand"),
            (&["skills", "list"][..], "Unknown skills subcommand"),
            (&["skills", "get"][..], "Missing skill name"),
            (&["skills", "get", "unknown"][..], "Unknown skill"),
            (
                &["diagnose", "--out", "--json"][..],
                "Missing value for option --out",
            ),
            (
                &["diagnose", "--out="][..],
                "Missing required option: --out",
            ),
            (&["run"][..], "Use 'elo run --headless'"),
        ] {
            let error = parse(&argv(tokens)).unwrap_err();
            assert!(error.contains(message), "{tokens:?}: {error}");
        }
        assert!(!wants_json(&argv(&["diagnose", "--out", "--json"])));
        assert!(wants_json(&argv(&[
            "diagnose",
            "--out=report.json",
            "--json"
        ])));
    }
}
