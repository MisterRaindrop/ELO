use serde::Serialize;
use serde_json::Value;

use crate::config::Language;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Risk {
    Low,
    High,
    HardFloor,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ReadOnlyVerdict {
    pub allowed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl ReadOnlyVerdict {
    fn deny(language: Language, en: &str, zh: &str) -> Self {
        Self {
            allowed: false,
            reason: Some(language.text(en, zh).into()),
        }
    }

    fn allow() -> Self {
        Self {
            allowed: true,
            reason: None,
        }
    }
}

/// Conservative command allowlist for read-only runs and workers.
/// Tool sandboxes are still responsible for filesystem and network isolation.
pub fn read_only_command_verdict(command: &str, language: Language) -> ReadOnlyVerdict {
    let command = command.trim();
    if command.is_empty() || command.len() > 4_000 {
        return ReadOnlyVerdict::deny(language, "Empty or oversized command", "命令为空或过长");
    }
    let Some(segments) = read_only_pipeline(command) else {
        return ReadOnlyVerdict::deny(
            language,
            "Read-only mode blocks shell expansions, redirections, and command chains",
            "只读模式禁止 shell 展开、重定向和命令串联",
        );
    };
    if segments.iter().all(|args| allowed_segment(args, 0)) {
        ReadOnlyVerdict::allow()
    } else {
        ReadOnlyVerdict::deny(
            language,
            "This command is outside the read-only allowlist",
            "该命令不在只读允许列表中",
        )
    }
}

pub fn read_only_tool_verdict(tool: &str, input: &Value, language: Language) -> ReadOnlyVerdict {
    if tool == "Bash" && input["run_in_background"] != true {
        return read_only_command_verdict(input["command"].as_str().unwrap_or_default(), language);
    }
    if matches!(
        tool,
        "Read" | "Grep" | "Glob" | "LS" | "WebFetch" | "WebSearch"
    ) {
        ReadOnlyVerdict::allow()
    } else {
        ReadOnlyVerdict::deny(
            language,
            "This tool is outside the read-only allowlist",
            "该工具不在只读允许列表中",
        )
    }
}

fn read_only_pipeline(command: &str) -> Option<Vec<Vec<String>>> {
    let mut segments = vec![Vec::new()];
    let mut word = String::new();
    let mut quote = None;
    let mut started = false;
    let mut chars = command.char_indices().peekable();
    while let Some((index, c)) = chars.next() {
        // Apply across quoting styles to cover both POSIX and PowerShell.
        if c.is_control() && c != '\t' || matches!(c, '$' | '`' | '\\') {
            return None;
        }
        if let Some(active) = quote {
            if active == c {
                quote = None;
            } else {
                word.push(c);
            }
            continue;
        }
        if c == '>' && started && word == "2" {
            let rest = &command[index + 1..];
            let target = if rest.starts_with("&1") {
                Some("&1")
            } else if !cfg!(windows) && rest.starts_with("/dev/null") {
                Some("/dev/null")
            } else {
                None
            }?;
            let end = index + 1 + target.len();
            if command[end..].starts_with(|c: char| !(c == '|' || c.is_whitespace())) {
                return None;
            }
            while chars.peek().is_some_and(|(index, _)| *index < end) {
                chars.next();
            }
            word.clear();
            started = false;
        } else if matches!(c, '\'' | '"') {
            quote = Some(c);
            started = true;
        } else if c == '|' || c.is_whitespace() {
            if started {
                segments.last_mut()?.push(std::mem::take(&mut word));
                started = false;
            }
            if c == '|' {
                if segments.last()?.is_empty() {
                    return None;
                }
                segments.push(Vec::new());
            }
        } else {
            if matches!(
                c,
                '<' | '>' | ';' | '&' | '(' | ')' | '{' | '}' | '#' | '!' | '~'
            ) {
                return None;
            }
            word.push(c);
            started = true;
        }
    }
    if quote.is_some() {
        return None;
    }
    if started {
        segments.last_mut()?.push(word);
    }
    (!segments.last()?.is_empty()).then_some(segments)
}

fn allowed_segment(args: &[String], depth: usize) -> bool {
    if depth > 8 {
        return false;
    }
    let mut args: Vec<&str> = args.iter().map(String::as_str).collect();
    if let Some(name) = ["/usr/bin/", "/usr/local/bin/", "/opt/homebrew/bin/"]
        .iter()
        .find_map(|prefix| args[0].strip_prefix(prefix))
    {
        args[0] = name;
    }
    match args.as_slice() {
        // These commands have no write-capable options.
        [
            "pwd" | "ls" | "cat" | "wc" | "head" | "tail" | "echo" | "printf" | "cut" | "tr"
            | "uniq" | "stat" | "du" | "df" | "basename" | "dirname" | "readlink" | "realpath"
            | "whoami" | "true" | "false",
            rest @ ..,
        ] => {
            !rest.iter().any(|arg| {
                matches!(*arg, "-follow" | "-Follow")
                    || arg.starts_with("--follow")
                    || arg.starts_with("--set")
                    || arg.starts_with("-s")
            }) && !(args[0] == "tail"
                && rest
                    .iter()
                    .any(|arg| arg.starts_with('-') && arg.contains('f')))
        }
        ["date", rest @ ..] => rest.iter().all(|arg| *arg == "-u" || arg.starts_with('+')),
        ["file", rest @ ..] => !rest.iter().any(|arg| {
            arg.starts_with("--compile")
                || (arg.starts_with('-') && !arg.starts_with("--") && arg.contains('C'))
        }),
        ["grep" | "egrep" | "fgrep", ..] => true,
        ["rg", rest @ ..] => !rest
            .iter()
            .any(|arg| arg.starts_with("--pre") || arg.starts_with("--hostname-bin")),
        ["jq", ..] => true,
        ["sed", "-n", expression, ..] => {
            expression.strip_suffix('p').is_some_and(|range| {
                !range.is_empty() && range.chars().all(|c| c.is_ascii_digit() || c == ',')
            }) && args[3..]
                .iter()
                .all(|arg| !arg.starts_with('-') || *arg == "--")
        }
        ["find", rest @ ..] => rest.iter().all(|arg| {
            !arg.starts_with('-')
                || matches!(
                    *arg,
                    "-maxdepth"
                        | "-mindepth"
                        | "-type"
                        | "-name"
                        | "-iname"
                        | "-path"
                        | "-ipath"
                        | "-print"
                        | "-print0"
                        | "-empty"
                        | "-size"
                        | "-mtime"
                        | "-not"
                        | "-o"
                        | "-a"
                        | "-L"
                        | "-H"
                        | "-P"
                )
        }),
        ["sort", rest @ ..] => rest.iter().all(|arg| {
            !arg.starts_with('-')
                || matches!(
                    *arg,
                    "-r" | "-n"
                        | "-g"
                        | "-u"
                        | "-h"
                        | "-V"
                        | "-f"
                        | "-b"
                        | "--reverse"
                        | "--numeric-sort"
                        | "--unique"
                        | "--"
                )
        }),
        [
            "git",
            "status" | "log" | "show" | "diff" | "rev-parse" | "ls-files" | "ls-tree" | "cat-file"
            | "blame" | "shortlog" | "describe" | "rev-list",
            rest @ ..,
        ] => !rest.iter().any(|arg| {
            arg.starts_with("--output")
                || arg.starts_with("--ext-diff")
                || arg.starts_with("--textconv")
        }),
        ["git", "branch", rest @ ..] => {
            rest.is_empty()
                || rest.iter().all(|arg| {
                    matches!(
                        *arg,
                        "--list"
                            | "-l"
                            | "-a"
                            | "--all"
                            | "-r"
                            | "--remotes"
                            | "-v"
                            | "-vv"
                            | "--show-current"
                    )
                })
        }
        ["git", "remote"] | ["git", "remote", "-v"] | ["git", "remote", "get-url", ..] => true,
        ["git", "config", "--get" | "--get-all" | "--list", rest @ ..] => {
            rest.iter().all(|arg| !arg.starts_with('-'))
        }
        [
            "gh",
            "pr" | "issue" | "run" | "repo" | "release",
            "list" | "view" | "status" | "diff",
            rest @ ..,
        ]
        | ["gh" | "glab", "auth", "status", rest @ ..]
        | ["glab", "mr", "list" | "view" | "status" | "diff", rest @ ..]
        | ["glab", "issue", "list" | "view" | "status", rest @ ..]
        | [
            "glab",
            "ci",
            "list" | "view" | "status" | "trace" | "get",
            rest @ ..,
        ]
        | ["glab", "repo", "view", rest @ ..]
        | ["glab", "release", "list" | "view", rest @ ..] => !rest
            .iter()
            .any(|arg| matches!(*arg, "-w" | "--show-token") || arg.starts_with("--web")),
        ["gh" | "glab", "api", rest @ ..] => read_only_api(rest),
        ["moshi" | "elo", rest @ ..] => {
            let rest = &rest[rest.iter().take_while(|arg| **arg == "--json").count()..];
            match rest {
                ["status" | "ask", ..]
                | ["finding", "add", ..]
                | ["worker", "wait", ..]
                | ["browser", "open" | "inspect" | "screenshot", ..] => true,
                ["worker", "spawn", rest @ ..] => read_only_worker(rest),
                ["verify", rest @ ..] => read_only_verify(rest, depth),
                _ => false,
            }
        }
        _ => false,
    }
}

fn read_only_api(mut args: &[&str]) -> bool {
    let mut endpoint = false;
    while let Some((arg, next)) = args.split_first() {
        args = next;
        match *arg {
            "-X" | "--method" => {
                let Some((method, tail)) = args.split_first() else {
                    return false;
                };
                if !method.eq_ignore_ascii_case("GET") {
                    return false;
                }
                args = tail;
            }
            "--method=GET" | "-XGET" | "-X=GET" | "--paginate" | "--silent" => (),
            "-H" | "--header" | "--jq" => {
                let Some((value, tail)) = args.split_first() else {
                    return false;
                };
                if value.starts_with('-') {
                    return false;
                }
                args = tail;
            }
            value
                if !endpoint
                    && !value.starts_with(['-', '@'])
                    && !value
                        .split(['/', '?', '#'])
                        .any(|part| part.eq_ignore_ascii_case("graphql")) =>
            {
                endpoint = true
            }
            _ => return false,
        }
    }
    endpoint
}

fn read_only_worker(mut args: &[&str]) -> bool {
    let mut read_only = false;
    while let Some((arg, rest)) = args.split_first() {
        args = rest;
        match *arg {
            "--read-only" | "--read-only=true" => read_only = true,
            "--prompt" | "--backend" | "-p" | "-b" | "--model" | "-m" | "--effort" | "--cwd" => {
                let Some((_, tail)) = args.split_first() else {
                    return false;
                };
                args = tail;
            }
            "--json" | "--worktree" => (),
            flag if flag.starts_with("--prompt=") || flag.starts_with("--backend=") => (),
            _ => return false,
        }
    }
    read_only
}

fn read_only_verify(mut args: &[&str], depth: usize) -> bool {
    while let Some((arg, tail)) = args.split_first() {
        args = tail;
        let command = match *arg {
            "--json" => continue,
            "--command" | "-c" => {
                let Some((command, rest)) = args.split_first() else {
                    return false;
                };
                args = rest;
                *command
            }
            flag => match flag.strip_prefix("--command=") {
                Some(command) => command,
                None => return false,
            },
        };
        if !read_only_pipeline(command)
            .is_some_and(|segments| segments.iter().all(|args| allowed_segment(args, depth + 1)))
        {
            return false;
        }
    }
    true
}

pub fn classify_risk(command: &str) -> Risk {
    // Include tokens within quoted wrapper arguments for hard-floor matching
    // (e.g. env, sudo, shell -c, or git -C wrappers).
    let lower = command.to_ascii_lowercase();
    let mut high = false;
    for segment in lower.split(['|', ';', '&', '\n', '\r']) {
        let words: Vec<_> = segment
            .split(|c: char| !c.is_ascii_alphanumeric() && !"-_".contains(c))
            .filter(|word| !word.is_empty())
            .collect();
        let has = |value| words.contains(&value);
        if ((has("deploy") || has("release")) && (has("prod") || has("production")))
            || (has("git") && (has("push") || has("merge")))
            || (has("gh") && (has("release") || (has("pr") && has("merge"))))
            || (has("glab")
                && ((has("mr") && has("merge"))
                    || (has("release") && (has("create") || has("delete")))))
            || (has("rm")
                && (has("-rf") || has("-fr") || has("--recursive"))
                && segment
                    .split_whitespace()
                    .any(|word| matches!(word.trim_matches(['\'', '"']), "/" | "~" | "$home")))
            || has("mkfs")
            || has("shutdown")
            || has("reboot")
        {
            return Risk::HardFloor;
        }
        high |= has("sudo")
            || has("curl")
            || has("wget")
            || has("rm")
            || has("chmod")
            || (has("glab") && has("api"))
            || segment.contains('>');
    }
    if high { Risk::High } else { Risk::Low }
}
