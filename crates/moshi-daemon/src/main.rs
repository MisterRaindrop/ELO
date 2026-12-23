use std::io;
use std::process::ExitCode;

fn main() -> ExitCode {
    let mut args = std::env::args();
    let program = args.next().unwrap_or_default();
    if std::path::Path::new(&program)
        .file_name()
        .and_then(|name| name.to_str())
        == Some(moshi_daemon::askpass::HELPER_NAME)
    {
        return askpass();
    }
    match (args.next().as_deref(), args.next()) {
        (Some("ephemeral-askpass"), _) => return askpass(),
        (Some("version"), None) => println!("{}", env!("CARGO_PKG_VERSION")),
        (Some("vt-diff"), None) => {
            if let Err(error) = moshi_daemon::diff::run(io::stdin().lock(), io::stdout().lock()) {
                eprintln!("vt-diff: {error}");
                return ExitCode::FAILURE;
            }
        }
        (Some(command), first)
            if matches!(command, "daemon" | "pane" | "bridge" | "mcp-stdio")
                || command.ends_with("moshi-pane.shim") =>
        {
            let command = if command.ends_with("moshi-pane.shim") {
                "pane"
            } else {
                command
            };
            let rest: Vec<String> = first.into_iter().chain(args).collect();
            return match moshi_daemon::daemon::run(command, &rest) {
                Ok(status) => ExitCode::from(status),
                Err(error) => {
                    eprintln!("moshi-daemon {command}: {error}");
                    ExitCode::FAILURE
                }
            };
        }
        _ => {
            eprintln!("usage: moshi-daemon <daemon|pane|bridge|mcp-stdio|version|vt-diff>");
            return ExitCode::from(2);
        }
    }
    ExitCode::SUCCESS
}

fn askpass() -> ExitCode {
    match moshi_daemon::askpass::print_secret() {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::FAILURE,
    }
}
