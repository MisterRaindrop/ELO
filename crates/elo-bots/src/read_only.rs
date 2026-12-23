use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use serde_json::Value;

use crate::{prompt_language::Language, risk::shell_line};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ReadOnlyVerdict {
    pub allowed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
}

fn verdict(allowed: bool, language: Language) -> ReadOnlyVerdict {
    ReadOnlyVerdict {
        allowed,
        reason: (!allowed).then(|| {
            language.text(
                "This operation cannot be verified as read-only.",
                "无法确认此操作是只读的。",
            )
        }),
    }
}

pub(crate) fn read_tool(tool: &str) -> bool {
    matches!(
        tool,
        "Read" | "Glob" | "Grep" | "LS" | "NotebookRead" | "read" | "search"
    )
}

pub fn read_only_tool_verdict(tool: &str, input: &Value, language: Language) -> ReadOnlyVerdict {
    match tool {
        "Bash" if input.get("run_in_background").and_then(Value::as_bool) != Some(true) => verdict(
            input
                .get("command")
                .and_then(Value::as_str)
                .is_some_and(command_is_read_only),
            language,
        ),
        "exec_command" => verdict(
            match input.get("cmd") {
                Some(Value::String(cmd)) => command_is_read_only(cmd),
                Some(Value::Array(args)) => args
                    .iter()
                    .map(Value::as_str)
                    .collect::<Option<Vec<_>>>()
                    .is_some_and(|argv| argv_is_read_only(&argv)),
                _ => false,
            },
            language,
        ),
        _ => verdict(
            read_tool(tool)
                || matches!(
                    tool,
                    "TodoRead"
                        | "AskUserQuestion"
                        | "BashOutput"
                        | "TaskOutput"
                        | "ExitPlanMode"
                        | "EnterPlanMode"
                        | "ToolSearch"
                        | "mcp__moshi__item_list"
                        | "mcp__moshi__item_show"
                        | "mcp__moshi__schedule_list"
                ),
            language,
        ),
    }
}

pub fn read_only_command_verdict(command: &str, language: Language) -> ReadOnlyVerdict {
    verdict(command_is_read_only(command), language)
}

pub fn command_is_read_only(command: &str) -> bool {
    command.len() <= 4000
        && shell_line(command).is_some_and(|line| {
            !line.compound
                && !line.redirects
                && line.commands.iter().all(|words| {
                    let argv: Vec<_> = words.iter().map(String::as_str).collect();
                    argv_is_read_only(&argv)
                })
        })
}

static SED_PRINT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:[0-9]+(?:,[0-9]+)?|\$)?p$").unwrap());

pub fn argv_is_read_only(words: &[&str]) -> bool {
    let Some((&program, args)) = words.split_first() else {
        return false;
    };
    if words.iter().map(|word| word.len()).sum::<usize>() > 4000
        || words.iter().any(|word| word.contains(['\r', '\n', '\0']))
    {
        return false;
    }
    let shell = program
        .strip_prefix("/usr/bin/")
        .or_else(|| program.strip_prefix("/bin/"))
        .unwrap_or(program);
    if matches!(shell, "bash" | "zsh" | "sh") && args.len() == 2 && matches!(args[0], "-c" | "-lc")
    {
        return command_is_read_only(args[1]);
    }
    if program.contains(['/', '\\', ':', '=']) {
        return false;
    }
    let normalized = program.to_ascii_lowercase();
    let program = match normalized.as_str() {
        "git.exe" => "git",
        "rg.exe" => "rg",
        "gh.exe" => "gh",
        "docker.exe" => "docker",
        _ => program,
    };
    let first = args.first().copied().unwrap_or_default();
    let second = args.get(1).copied().unwrap_or_default();
    let flag = |prefix: &str| args.iter().any(|arg| arg.starts_with(prefix));
    let short = |letters: &str| {
        args.iter().any(|arg| {
            arg.strip_prefix('-').is_some_and(|arg| {
                !arg.starts_with('-') && arg.chars().any(|ch| letters.contains(ch))
            })
        })
    };
    match program {
        "pwd" | "ls" | "cat" | "head" | "tail" | "wc" | "grep" | "egrep" | "fgrep" | "echo"
        | "printf" | "true" | "false" | "stat" | "du" | "df" | "diff" | "cmp" | "cut" | "tr"
        | "jq" | "basename" | "dirname" | "realpath" | "readlink" | "whoami" | "id" | "uname"
        | "ps" | "which" | "nl" | "comm" | "sha256sum" | "cksum" | "od" | "hexdump" | "test"
        | "uptime" | "locale" | "lsof" => true,
        "rg" | "ag" => !flag("--pre") && !flag("--hostname-bin"),
        "sort" => !(short("o") || flag("--o") || flag("--compress") || flag("/o") || flag("/O")),
        "file" => !short("C") && !flag("--comp"),
        "tree" => !short("o") && !flag("--out"),
        "date" => {
            !short("s")
                && !flag("--set")
                && args
                    .iter()
                    .all(|arg| arg.starts_with('+') || *arg == "-u" || *arg == "--utc")
        }
        "hostname" | "env" => args.is_empty(),
        "command" => first == "-v" && args.len() >= 2,
        "sed" => {
            first == "-n"
                && SED_PRINT.is_match(second)
                && args[2..].iter().all(|arg| !arg.starts_with('-'))
        }
        "find" => args.iter().all(|arg| {
            !arg.starts_with('-')
                || matches!(
                    *arg,
                    "-name"
                        | "-iname"
                        | "-path"
                        | "-ipath"
                        | "-type"
                        | "-maxdepth"
                        | "-mindepth"
                        | "-newer"
                        | "-print"
                        | "-print0"
                        | "-a"
                        | "-and"
                        | "-o"
                        | "-or"
                        | "-not"
                        | "-L"
                        | "-H"
                        | "-P"
                )
        }),
        "git" => git_read_only(args),
        "gh" => gh_read_only(args),
        "docker" => match first {
            "ps" | "inspect" | "images" | "logs" | "version" | "info" | "top" | "port" | "diff"
            | "history" => true,
            "stats" => args.contains(&"--no-stream"),
            "compose" => {
                matches!(
                    second,
                    "ps" | "config" | "ls" | "images" | "logs" | "top" | "version"
                ) && !flag("--out")
                    && !short("o")
            }
            "container" | "image" | "network" | "volume" => {
                matches!(second, "ls" | "list" | "inspect" | "ps")
            }
            _ => false,
        },
        _ => false,
    }
}

fn git_read_only(mut args: &[&str]) -> bool {
    while let Some((first, tail)) = args.split_first() {
        args = match *first {
            "-C" | "--git-dir" | "--work-tree" => match tail.get(1..) {
                Some(rest) => rest,
                None => return false,
            },
            "--no-pager" | "--no-optional-locks" | "--bare" | "--literal-pathspecs" | "-P" => tail,
            flag if flag.starts_with("--git-dir=") || flag.starts_with("--work-tree=") => tail,
            _ => break,
        };
    }
    let Some((&sub, args)) = args.split_first() else {
        return false;
    };
    if args.iter().any(|arg| {
        [
            "--out",
            "--ext-diff",
            "--textconv",
            "--open-files-in-pager",
            "--paginate",
            "--filters",
        ]
        .iter()
        .any(|flag| arg.starts_with(flag))
            || sub == "grep"
                && arg
                    .strip_prefix('-')
                    .is_some_and(|flag| !flag.starts_with('-') && flag.contains('O'))
    }) {
        return false;
    }
    match sub {
        "status" | "diff" | "log" | "show" | "rev-parse" | "ls-files" | "ls-tree" | "blame"
        | "describe" | "shortlog" | "cat-file" | "grep" | "rev-list" | "merge-base"
        | "name-rev" | "show-ref" | "for-each-ref" | "count-objects" | "version" => true,
        "remote" => args.is_empty() || matches!(args[0], "-v" | "get-url"),
        "branch" => args.iter().all(|arg| {
            matches!(
                *arg,
                "-a" | "-r"
                    | "-v"
                    | "-vv"
                    | "--all"
                    | "--remotes"
                    | "--list"
                    | "--show-current"
                    | "--verbose"
                    | "--no-color"
                    | "--color"
                    | "--contains"
                    | "--merged"
                    | "--no-merged"
                    | "-l"
            )
        }),
        "tag" => {
            args.is_empty()
                || matches!(args, ["--list" | "-l", ..])
                    && args[1..].iter().all(|arg| !arg.starts_with('-'))
        }
        "stash" => matches!(args.first(), Some(&"list" | &"show")),
        "reflog" => args.is_empty() || args.first() == Some(&"show"),
        "worktree" => args.first() == Some(&"list"),
        _ => false,
    }
}

fn gh_read_only(args: &[&str]) -> bool {
    if args
        .iter()
        .any(|arg| arg.starts_with("--web") || *arg == "-w")
    {
        return false;
    }
    match args {
        ["pr", "list" | "view" | "diff" | "checks", ..]
        | ["run", "list" | "view", ..]
        | ["issue", "list" | "view", ..]
        | ["repo", "list" | "view", ..] => true,
        ["api", rest @ ..] => gh_get(rest),
        _ => false,
    }
}

fn gh_get(mut args: &[&str]) -> bool {
    let (mut endpoint, mut explicit_get, mut fields) = (false, false, false);
    while let Some((&arg, tail)) = args.split_first() {
        args = tail;
        match arg {
            "-X" | "--method"
                if args
                    .first()
                    .is_some_and(|method| method.eq_ignore_ascii_case("GET")) =>
            {
                explicit_get = true;
                args = &args[1..];
            }
            "-XGET" | "--method=GET" => explicit_get = true,
            "-f" | "-F" | "--raw-field" | "--field" => {
                let Some((&field, tail)) = args.split_first() else {
                    return false;
                };
                if !field.contains('=') || field.contains("=@") {
                    return false;
                }
                fields = true;
                args = tail;
            }
            "--paginate" | "--slurp" | "--silent" | "--include" | "-i" => {}
            "--jq" | "--template" | "--hostname" | "--preview" | "--cache" | "-q" | "-t" => {
                let Some(tail) = args.get(1..) else {
                    return false;
                };
                args = tail;
            }
            value
                if !value.starts_with('-') && !endpoint && value.trim_matches('/') != "graphql" =>
            {
                endpoint = true
            }
            _ => return false,
        }
    }
    endpoint && (!fields || explicit_get)
}
