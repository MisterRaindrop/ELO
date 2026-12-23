use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Risk {
    Low,
    High,
    HardFloor,
}

#[derive(Debug)]
pub(crate) struct ShellLine {
    pub commands: Vec<Vec<String>>,
    pub compound: bool,
    pub redirects: bool,
}

const MAX_SCRIPT_BYTES: usize = 16 * 1024;

pub(crate) fn shell_line(script: &str) -> Option<ShellLine> {
    if script.len() > MAX_SCRIPT_BYTES
        || script
            .chars()
            .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\t'))
    {
        return None;
    }
    let mut line = ShellLine {
        commands: Vec::new(),
        compound: false,
        redirects: false,
    };
    let mut words = Vec::new();
    let mut word = String::new();
    let mut started = false;
    let mut quote = None;
    let mut chars = script.trim_matches([' ', '\t']).chars().peekable();
    while let Some(ch) = chars.next() {
        match (quote, ch) {
            (Some(delimiter), ch) if delimiter == ch => quote = None,
            (Some('\''), ch) => word.push(ch),
            (_, '$' | '`') => return None,
            (_, '\\') => {
                let next = chars.next()?;
                if quote == Some('"') && !matches!(next, '"' | '\\' | '\n') {
                    return None;
                }
                if next != '\n' {
                    word.push(next);
                    started = true;
                }
            }
            (Some(_), ch) => word.push(ch),
            (None, '\'' | '"') => {
                quote = Some(ch);
                started = true;
            }
            (None, '(' | ')' | '{' | '}' | '*' | '?' | '[' | ']' | '~') => return None,
            (None, '#') if !started => return None,
            (None, ch) if matches!(ch, ' ' | '\t' | '\n' | '|' | '&' | ';' | '<' | '>') => {
                if started {
                    words.push(std::mem::take(&mut word));
                    started = false;
                }
                match ch {
                    '<' | '>' => line.redirects = true,
                    '|' | '&' | ';' | '\n' => {
                        if ch != '|' || matches!(chars.peek(), Some('|' | '&')) {
                            line.compound = true;
                        }
                        if words.is_empty() && !line.compound {
                            return None;
                        }
                        if !words.is_empty() {
                            line.commands.push(std::mem::take(&mut words));
                        }
                    }
                    _ => {}
                }
            }
            (None, ch) => {
                word.push(ch);
                started = true;
            }
        }
    }
    if quote.is_some() {
        return None;
    }
    if started {
        words.push(word);
    }
    if words.is_empty() && !line.compound {
        return None;
    }
    if !words.is_empty() {
        line.commands.push(words);
    }
    Some(line)
}

pub fn paths_outside(script: &str, cwd: &str) -> bool {
    let Some(parsed) = shell_line(script) else {
        return true;
    };
    parsed.commands.iter().flatten().any(|word| {
        path_outside(
            word.split_once('=')
                .map_or(word.as_str(), |(_, value)| value),
            cwd,
        )
    })
}

pub(crate) fn path_outside(path: &str, cwd: &str) -> bool {
    let path = path.replace('\\', "/");
    let cwd = cwd.replace('\\', "/");
    let cwd = cwd.trim_end_matches('/');
    let absolute = path.starts_with('/') || path.as_bytes().get(1) == Some(&b':');
    path.starts_with('~')
        || path.split('/').any(|part| part == "..")
        || (absolute
            && path != "/dev/null"
            && !path.starts_with("/tmp/")
            && !path.starts_with("/private/tmp/")
            && (cwd.is_empty()
                || !(path == cwd
                    || path
                        .strip_prefix(cwd)
                        .is_some_and(|tail| tail.starts_with('/')))))
}

pub fn classify_risk(script: &str, cwd: &str) -> Risk {
    command_risk(script, cwd, 0)
}

pub fn classify_argv(args: &[String], cwd: &str) -> Risk {
    if args.is_empty()
        || args.iter().map(String::len).sum::<usize>() > MAX_SCRIPT_BYTES
        || args.iter().any(|arg| arg.contains('\0'))
    {
        return Risk::HardFloor;
    }
    let risk = argv_risk(args, cwd, 0);
    if args.iter().skip(1).any(|arg| path_outside(arg, cwd)) {
        risk.max(Risk::High)
    } else {
        risk
    }
}

fn command_risk(script: &str, cwd: &str, depth: usize) -> Risk {
    if depth >= 12 {
        return Risk::HardFloor;
    }
    let Some(line) = shell_line(script) else {
        return Risk::HardFloor;
    };
    let risk = line
        .commands
        .iter()
        .map(|words| argv_risk(words, cwd, depth))
        .max()
        .unwrap_or(Risk::High);
    if line.redirects || paths_outside(script, cwd) {
        risk.max(Risk::High)
    } else {
        risk
    }
}

static ASSIGNMENT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z_0-9]*=").unwrap());

fn argv_risk(words: &[String], cwd: &str, depth: usize) -> Risk {
    use Risk::*;
    if depth >= 12 {
        return HardFloor;
    }
    let words = &words[words
        .iter()
        .take_while(|word| ASSIGNMENT.is_match(word))
        .count()..];
    let Some((program, args)) = words.split_first() else {
        return High;
    };
    let program = program.rsplit(['/', '\\']).next().unwrap_or(program);
    let program = program
        .strip_suffix(".exe")
        .unwrap_or(program)
        .to_ascii_lowercase();
    let arg = |index: usize| args.get(index).map(String::as_str).unwrap_or_default();
    let has = |option: &str| args.iter().any(|value| value == option);
    match program.as_str() {
        "bash" | "sh" | "zsh" | "dash" | "ksh" | "fish" => {
            if args.len() == 2 && matches!(arg(0), "-c" | "-lc") {
                return command_risk(arg(1), cwd, depth + 1);
            }
            return HardFloor;
        }
        "env" | "command" | "exec" | "sudo" | "doas" | "nohup" | "time" | "nice" | "timeout"
        | "xargs" => {
            if arg(0).starts_with('-') || matches!(program.as_str(), "nice" | "timeout" | "xargs") {
                return HardFloor;
            }
            return argv_risk(args, cwd, depth + 1).max(High);
        }
        "if" | "then" | "elif" | "else" | "while" | "until" | "do" | "!" => {
            return argv_risk(args, cwd, depth + 1);
        }
        "for" | "case" | "function" | "source" | "." | "trap" | "builtin" | "setsid" | "stdbuf"
        | "gtimeout" | "parallel" | "eval" | "kubectl" | "powershell" | "pwsh" | "cmd" => {
            return HardFloor;
        }
        "git" => {
            let mut at = 0;
            while arg(at).starts_with('-') {
                match arg(at) {
                    "-C" | "--git-dir" | "--work-tree" => at += 2,
                    "--no-pager" | "--no-optional-locks" | "-P" => at += 1,
                    flag if flag.starts_with("--git-dir=") || flag.starts_with("--work-tree=") => {
                        at += 1
                    }
                    _ => return HardFloor,
                }
            }
            return match arg(at) {
                "push" | "merge" => HardFloor,
                "branch" | "tag"
                    if args[at + 1..]
                        .iter()
                        .take_while(|arg| *arg != "--")
                        .any(|arg| {
                            arg == "--delete"
                                || arg.strip_prefix('-').is_some_and(|flag| {
                                    !flag.starts_with('-') && flag.contains(['d', 'D'])
                                })
                        }) =>
                {
                    HardFloor
                }
                "pull" | "fetch" | "clone" | "submodule" | "restore" | "rebase" | "reset"
                | "clean" | "checkout" | "stash" => High,
                "remote" if !matches!(arg(at + 1), "" | "-v" | "get-url") => High,
                _ => Low,
            };
        }
        "gh" => {
            if has("merge") && has("pr")
                || has("release")
                || args
                    .iter()
                    .any(|value| value.contains("/merge") && value.contains("pulls/"))
            {
                return HardFloor;
            }
            return High;
        }
        "docker" if has("push") => return HardFloor,
        "terraform" if has("apply") || has("destroy") => return HardFloor,
        "npm" | "pnpm" | "yarn" | "cargo" | "twine" | "gem"
            if has("publish") || has("upload") || has("push") =>
        {
            return HardFloor;
        }
        "find"
            if args
                .iter()
                .any(|word| matches!(word.as_str(), "-exec" | "-execdir" | "-ok" | "-okdir")) =>
        {
            return HardFloor;
        }
        "find" if has("-delete") => return High,
        "curl" | "wget" | "ssh" | "scp" | "rsync" | "nc" | "telnet" | "ftp" | "sftp" | "http"
        | "httpie" | "rm" | "unlink" | "rmdir" | "shred" | "truncate" | "dd" | "mkfs" | "mv"
        | "chown" | "npx" | "pnpx" | "bunx" | "uvx" | "pipx" | "docker" => return High,
        "npm" | "pnpm" | "yarn" | "pip" | "pip3" | "uv" | "brew" | "cargo" | "go" | "apt"
        | "apt-get" | "gem"
            if args.iter().any(|word| {
                matches!(
                    word.as_str(),
                    "install" | "i" | "add" | "get" | "update" | "upgrade"
                )
            }) =>
        {
            return High;
        }
        _ => {}
    }
    if args.iter().any(|arg| arg.contains("://"))
        || matches!(
            program.as_str(),
            "deploy" | "release" | "python" | "python3" | "node"
        )
    {
        High
    } else {
        Low
    }
}
