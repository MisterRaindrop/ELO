//! Launch recipes are argv, never remote command strings.
use std::fs::{self, DirBuilder, OpenOptions, Permissions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::LazyLock;
use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use regex::Regex;
use serde_json::{Value, json};
use tokio::time::timeout;

use super::{
    HostHandlers, OpenedEntry, daemon, effective_uid, io_error, random_id, terminal_command,
};
use crate::serve::tier_a::session_id;

const MAX_PROMPT_BYTES: usize = 32768;
const MAX_IMAGE_BYTES: usize = 2 * 1024 * 1024;

fn invalid() -> CoreError {
    CoreError::invalid_argument("invalid session launch parameters")
}

fn field<'a>(input: &'a Value, key: &str) -> CoreResult<&'a str> {
    match &input[key] {
        Value::Null => Ok(""),
        Value::String(s) if s.len() <= 4096 && !s.chars().any(char::is_control) => Ok(s.trim()),
        _ => Err(invalid()),
    }
}

fn prompt<'a>(input: &'a Value, key: &str) -> CoreResult<&'a str> {
    match &input[key] {
        Value::Null => Ok(""),
        Value::String(s)
            if s.len() <= MAX_PROMPT_BYTES
                && !s
                    .chars()
                    .any(|c| c.is_control() && !matches!(c, '\n' | '\t')) =>
        {
            Ok(if s.trim().is_empty() { "" } else { s })
        }
        _ => Err(invalid()),
    }
}

struct LaunchImage {
    path: PathBuf,
    bytes: Vec<u8>,
}

fn decode_image(value: &Value) -> CoreResult<(&'static str, Vec<u8>)> {
    let data = value["data"].as_str().ok_or_else(invalid)?;
    if data.is_empty() || data.len() > MAX_IMAGE_BYTES.div_ceil(3) * 4 {
        return Err(invalid());
    }
    let bytes = STANDARD.decode(data).map_err(|_| invalid())?;
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(invalid());
    }
    let ext = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "png"
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        "jpg"
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        "gif"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        "webp"
    } else {
        return Err(invalid());
    };
    Ok((ext, bytes))
}

// Prepare the entire batch and prompt before creating a worktree or writing any files.
fn prepare_images(
    home: &Path,
    value: &Value,
    argv: &[String],
    text: &mut String,
) -> CoreResult<Vec<LaunchImage>> {
    let items = match value {
        Value::Null => return Ok(Vec::new()),
        Value::Array(items) if items.is_empty() => return Ok(Vec::new()),
        Value::Array(items) if items.len() <= 8 && !argv.is_empty() => items,
        _ => return Err(invalid()),
    };
    // Match shellEscapePath in src/shared/attachments.ts, including combining marks.
    static ESCAPE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[^\p{L}\p{N}\p{M}_./:@%+,=-]").unwrap());
    text.truncate(text.trim_end().len());
    let dir = home.join(".moshi/uploads");
    let mut images = Vec::with_capacity(items.len());
    for item in items {
        let (ext, bytes) = decode_image(item)?;
        let path = dir.join(format!("image-{}.{ext}", random_id().map_err(io_error)?));
        let raw = path.to_str().ok_or_else(invalid)?;
        if !path.is_absolute() || raw.chars().any(char::is_control) {
            return Err(invalid());
        }
        if !images.is_empty() {
            text.push(' ');
        } else if !text.is_empty() {
            text.push_str("\n\n");
        }
        text.push_str(&ESCAPE.replace_all(raw, r"\$0"));
        if text.len() > MAX_PROMPT_BYTES {
            return Err(invalid());
        }
        images.push(LaunchImage { path, bytes });
    }
    Ok(images)
}

fn stage_images(images: &[LaunchImage]) -> CoreResult<()> {
    let Some(first) = images.first() else {
        return Ok(());
    };
    let dir = first.path.parent().unwrap();
    for path in [dir.parent().unwrap(), dir] {
        if let Err(e) = DirBuilder::new().mode(0o700).create(path)
            && e.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(io_error(e));
        }
        let entry = OpenedEntry::walk(path, Path::new(""), true)?;
        if entry.metadata.uid() != effective_uid() {
            return Err(CoreError::forbidden("unsafe upload directory"));
        }
        if path == dir {
            entry
                .file
                .set_permissions(Permissions::from_mode(0o700))
                .map_err(io_error)?;
        }
    }
    // Match the SSH upload lifetime, leaving unrelated files in this directory alone.
    static UPLOAD: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^image-[0-9a-f]{32}\.(png|jpg|gif|webp)$").unwrap());
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            if UPLOAD.is_match(&entry.file_name().to_string_lossy())
                && let Ok(meta) = entry.metadata()
                && meta.is_file()
                && let Ok(modified) = meta.modified()
                && modified
                    .elapsed()
                    .is_ok_and(|age| age > Duration::from_hours(24))
            {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    let mut created = Vec::with_capacity(images.len());
    for image in images {
        let result = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&image.path)
            .and_then(|mut file| {
                created.push(&image.path);
                file.write_all(&image.bytes)
            });
        if let Err(e) = result {
            for path in created {
                let _ = fs::remove_file(path);
            }
            return Err(io_error(e));
        }
    }
    Ok(())
}

fn session_name(input: &Value) -> CoreResult<String> {
    let name = field(input, "name")?;
    if name.is_empty() {
        return Ok(format!("elo-{}", &random_id().map_err(io_error)?[..12]));
    }
    if name.len() > 128
        || name.starts_with('-')
        || !name
            .chars()
            .all(|c| c.is_alphanumeric() || "-_ ".contains(c))
    {
        return Err(invalid());
    }
    Ok(name.to_owned())
}

fn branch_name(input: &Value) -> CoreResult<String> {
    let explicit = field(input, "worktreeBranch")?;
    let raw = if explicit.is_empty() {
        field(input, "worktreeTask")?
    } else {
        explicit
    };
    if raw.starts_with(['-', '/']) || raw.contains("..") || raw.contains("//") {
        return Err(invalid());
    }
    let mut branch = String::new();
    for c in raw.chars() {
        if c.is_alphanumeric() || "-_/".contains(c) {
            branch.push(c);
        } else if !branch.is_empty() && !branch.ends_with(['-', '/']) {
            branch.push('-');
        }
        if branch.len() > 160 {
            if !explicit.is_empty() {
                return Err(invalid());
            }
            break;
        }
    }
    let branch = branch.trim_end_matches(['-', '/']);
    if branch.is_empty() {
        return Ok(format!("elo-{}", &random_id().map_err(io_error)?[..12]));
    }
    if branch.starts_with(['-', '/']) || branch.contains("//") {
        return Err(invalid());
    }
    Ok(branch.to_owned())
}

fn flags(argv: &mut Vec<String>, args: &[&str]) {
    argv.extend(args.iter().map(|arg| arg.to_string()));
}

fn agent_argv(input: &Value) -> CoreResult<Vec<String>> {
    let agent = match field(input, "agent")? {
        "" | "shell" => return Ok(Vec::new()),
        agent @ ("claude" | "codex") => agent,
        "antigravity" | "agy" => "agy",
        _ => return Err(invalid()),
    };
    let mut argv = vec![agent.to_owned()];
    let model = field(input, "model")?;
    if !model.is_empty() {
        if model.starts_with('-')
            || model.len() > 256
            || !model
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "-_/.:+[]".contains(c))
        {
            return Err(invalid());
        }
        flags(&mut argv, &["--model", model]);
    }
    let effort = field(input, "effort")?;
    if !effort.is_empty() && effort != "default" {
        if !matches!(
            effort,
            "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
        ) {
            return Err(invalid());
        }
        match agent {
            "agy" if effort == "minimal" => flags(&mut argv, &["--effort", "none"]),
            "claude" | "agy" => flags(&mut argv, &["--effort", effort]),
            _ => flags(
                &mut argv,
                &["-c", &format!("model_reasoning_effort={effort}")],
            ),
        }
    }
    let permission = field(input, "permission")?;
    let args: &[&str] = match (agent, permission) {
        (_, "" | "default") => &[],
        ("claude", "read-only" | "plan") => &["--permission-mode", "plan"],
        ("claude", "auto" | "acceptEdits") => &["--permission-mode", permission],
        ("claude", "full") => &["--dangerously-skip-permissions"],
        ("agy", "read-only" | "plan") => &["--mode", "plan"],
        ("agy", "auto") => &["--mode", "auto"],
        ("agy", "acceptEdits") => &["--mode", "accept-edits"],
        ("agy", "full") => &["--dangerously-skip-permissions"],
        ("codex", "read-only") => &["--sandbox", "read-only", "--ask-for-approval", "on-request"],
        ("codex", "auto" | "workspace-write") => &[
            "--sandbox",
            "workspace-write",
            "--ask-for-approval",
            "on-request",
        ],
        ("codex", "full") => &[
            "--sandbox",
            "danger-full-access",
            "--ask-for-approval",
            "never",
        ],
        _ => return Err(invalid()),
    };
    flags(&mut argv, args);
    Ok(argv)
}

fn resume_argv(agent: &str, native: &str) -> CoreResult<Vec<String>> {
    if native.is_empty()
        || native.starts_with('-')
        || native.len() > 200
        || !native
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
    {
        return Err(invalid());
    }
    let (program, command) = match agent {
        "claude" => ("claude", "--resume"),
        "codex" => ("codex", "resume"),
        "antigravity" | "agy" => ("agy", "--resume"),
        _ => return Err(invalid()),
    };
    Ok(vec![program.into(), command.into(), native.into()])
}

async fn tmux(name: &str, cwd: &Path, argv: &[String]) -> CoreResult<String> {
    // tmux expands formats in -c. Double '#' and quote its special trailing
    // semicolon in argv. With multiple command arguments tmux uses execvp.
    let cwd = cwd.to_str().ok_or_else(invalid)?.replace('#', "##");
    let literal = |s: &str| match s.strip_suffix(';') {
        Some(s) => format!("{s}\\;"),
        None => s.to_owned(),
    };
    let mut cmd = terminal_command("tmux");
    cmd.kill_on_drop(true)
        .stdin(Stdio::null())
        .env_remove("TMUX")
        .args(["new-session", "-d", "-s", name, "-c"])
        .arg(literal(&cwd));
    if !argv.is_empty() {
        cmd.args(["--", "/usr/bin/env"])
            .args(argv.iter().map(|s| literal(s)));
    }
    let result = timeout(Duration::from_secs(5), cmd.output())
        .await
        .map_err(|_| CoreError::new(ErrorCode::Timeout, "tmux launch timed out"))?
        .map_err(io_error)?;
    if !result.status.success() {
        return Err(CoreError::new(
            ErrorCode::Unavailable,
            "tmux could not start the session",
        ));
    }
    Ok(format!("tmux:{name}"))
}

impl HostHandlers {
    async fn launch(
        &self,
        name: &str,
        dir: &Path,
        mut argv: Vec<String>,
        text: &str,
    ) -> CoreResult<Value> {
        let launch = if argv.is_empty() {
            // A shell gets no initial command, even if an agent prompt was left in the form.
            "none"
        } else if text.is_empty() {
            "started"
        } else {
            let flag = if argv[0] == "agy" {
                "--prompt-interactive"
            } else {
                "--"
            };
            flags(&mut argv, &[flag, text]);
            "sent"
        };
        let id = match daemon::create(&self.home, name, dir, &argv)
            .await
            .map_err(io_error)?
        {
            Some(id) => id,
            None => tmux(name, dir, &argv).await?,
        };
        *self.discovery.lock().await = None;
        Ok(json!({"sessionId":id,"hostId":self.host_id,"directory":dir,
                  "launch":launch,"launchError":null}))
    }

    pub(super) async fn start(&self, input: &Value) -> CoreResult<Value> {
        if !input.is_object() || !input["cloud"].is_null() {
            return Err(invalid());
        }
        let name = session_name(input)?;
        let argv = agent_argv(input)?;
        let mut text = prompt(input, "prompt")?.to_owned();
        let path = self.files.directory(field(input, "directory")?)?;
        let images = prepare_images(&self.home, &input["images"], &argv, &mut text)?;
        let (dir, worktree) = match field(input, "checkout")? {
            "" | "current" => (path, Value::Null),
            "worktree" => {
                let branch = branch_name(input)?;
                let base = field(input, "worktreeBase")?;
                let base = if base.is_empty() { "HEAD" } else { base };
                if base.starts_with('-')
                    || base.contains("..")
                    || !base
                        .chars()
                        .all(|c| c.is_alphanumeric() || "-_/.".contains(c))
                {
                    return Err(invalid());
                }
                self.files.worktree(&path, &branch, base).await?
            }
            _ => return Err(invalid()),
        };
        if !images.is_empty() {
            tokio::task::spawn_blocking(move || stage_images(&images))
                .await
                .map_err(|_| CoreError::internal("image staging task failed"))??;
        }
        let mut result = self.launch(&name, &dir, argv, &text).await?;
        result["worktree"] = worktree;
        Ok(result)
    }

    pub(super) async fn resume(&self, input: &Value) -> CoreResult<Value> {
        let (agent, native, cwd) = self.agents.resume(session_id(input)?).await?;
        let argv = resume_argv(agent, &native)?;
        let dir = self.files.directory(&cwd)?;
        let mut text = prompt(input, "prompt")?;
        if text.is_empty() {
            text = prompt(input, "message")?;
        }
        let mut result = self.launch(&session_name(input)?, &dir, argv, text).await?;
        result["resumed"] = json!(true);
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn image(bytes: &[u8]) -> Value {
        json!({"data": STANDARD.encode(bytes), "mimeType":"text/plain", "name":"not-used.txt"})
    }

    #[test]
    fn stages_private_images_and_escapes_paths_in_launch_order() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().canonicalize().unwrap().join("相 册$1");
        fs::create_dir(&home).unwrap();
        let dir = home.join(".moshi/uploads");
        let formats: [(&str, &[u8]); 4] = [
            ("png", b"\x89PNG\r\n\x1a\n"),
            ("jpg", b"\xff\xd8\xff"),
            ("gif", b"GIF89a"),
            ("webp", b"RIFF1234WEBP"),
        ];
        let input = Value::Array(formats.iter().map(|(_, bytes)| image(bytes)).collect());
        let argv = agent_argv(&json!({"agent":"codex"})).unwrap();
        for initial in ["look", ""] {
            let mut text = initial.to_owned();
            let images = prepare_images(&home, &input, &argv, &mut text).unwrap();
            let paths = images
                .iter()
                .map(|img| img.path.to_str().unwrap().replace("相 册$1", r"相\ 册\$1"))
                .collect::<Vec<_>>()
                .join(" ");
            assert_eq!(
                text,
                if initial.is_empty() {
                    paths
                } else {
                    format!("look\n\n{paths}")
                }
            );
            stage_images(&images).unwrap();
            assert_eq!(fs::metadata(&dir).unwrap().mode() & 0o777, 0o700);
            assert_eq!(images.len(), formats.len());
            for (image, (ext, bytes)) in images.iter().zip(formats) {
                assert_eq!(image.path.parent(), Some(dir.as_path()));
                assert_eq!(image.path.extension().unwrap(), ext);
                assert_eq!(fs::read(&image.path).unwrap(), bytes);
                assert_eq!(fs::metadata(&image.path).unwrap().mode() & 0o777, 0o600);
            }
        }
    }

    #[test]
    fn rejects_invalid_launch_images_and_long_prompts_before_staging() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().canonicalize().unwrap();
        let valid = image(b"GIF87a");
        let argv = ["claude".to_string()];
        let mut large = vec![0; MAX_IMAGE_BYTES];
        large[..3].copy_from_slice(b"\xff\xd8\xff");
        assert!(decode_image(&image(&large)).is_ok());
        large.push(0);
        for value in [
            json!("bad"),
            json!([null]),
            json!([{}]),
            json!([{"data":""}]),
            json!([{"data":"R0lGODlh!"}]),
            json!([valid, image(b"not a photo")]),
            json!([image(&large)]),
            Value::Array(vec![valid.clone(); 9]),
        ] {
            assert!(prepare_images(&home, &value, &argv, &mut String::new()).is_err());
        }
        let images = json!([valid]);
        assert!(prepare_images(&home, &images, &[], &mut String::new()).is_err());
        assert!(prepare_images(&home, &images, &argv, &mut "a".repeat(MAX_PROMPT_BYTES)).is_err());
        for empty in [Value::Null, json!([])] {
            let mut text = "unchanged".to_string();
            assert!(
                prepare_images(&home, &empty, &[], &mut text)
                    .unwrap()
                    .is_empty()
            );
            assert_eq!(text, "unchanged");
        }
        assert!(!home.join(".moshi").exists());
    }

    #[test]
    fn staging_refuses_symlinks_and_never_overwrites_existing_files() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().canonicalize().unwrap();
        let dir = home.join(".moshi/uploads");
        let images = prepare_images(
            &home,
            &json!([image(b"GIF89a")]),
            &["agy".into()],
            &mut String::new(),
        )
        .unwrap();
        fs::create_dir(home.join(".moshi")).unwrap();
        std::os::unix::fs::symlink(&home, &dir).unwrap();
        assert!(stage_images(&images).is_err());
        fs::remove_file(&dir).unwrap();
        fs::create_dir(&dir).unwrap();
        let expired = dir.join("image-0123456789abcdef0123456789abcdef.jpg");
        let other = dir.join("image-not-an-upload.jpg");
        for path in [&expired, &other] {
            fs::File::create(path)
                .unwrap()
                .set_modified(std::time::UNIX_EPOCH)
                .unwrap();
        }
        fs::write(&images[0].path, b"existing").unwrap();
        assert!(stage_images(&images).is_err());
        assert!(!expired.exists());
        assert!(other.exists());
        assert_eq!(fs::read(&images[0].path).unwrap(), b"existing");
    }

    #[test]
    fn agy_start_and_resume_are_literal_argv() {
        for agent in ["agy", "antigravity"] {
            assert_eq!(agent_argv(&json!({"agent":agent})).unwrap(), ["agy"]);
            assert_eq!(agent_argv(&json!({"agent":agent,"model":"gemini","effort":"high","permission":"read-only"})).unwrap(),
                ["agy","--model","gemini","--effort","high","--mode","plan"]);
            assert_eq!(
                resume_argv(agent, "a-123").unwrap(),
                ["agy", "--resume", "a-123"]
            );
            for bad in ["", "-p", "a b", "x;echo", "../other"] {
                assert!(resume_argv(agent, bad).is_err());
            }
        }
        assert_eq!(
            resume_argv("claude", "s").unwrap(),
            ["claude", "--resume", "s"]
        );
        assert_eq!(resume_argv("codex", "s").unwrap(), ["codex", "resume", "s"]);
    }
}
