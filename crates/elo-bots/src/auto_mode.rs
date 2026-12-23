use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    read_only,
    risk::{self, Risk},
};

pub const AUTO_CONSECUTIVE_LIMIT: u32 = 3;
pub const AUTO_TOTAL_LIMIT: u32 = 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutoDecision {
    Allow,
    AskUser,
    Classify,
}

#[derive(Debug, Clone, Default)]
pub struct AutoMode {
    consecutive_refusals: u32,
    total_refusals: u32,
}

impl AutoMode {
    pub fn decide(
        &self,
        tool: &str,
        input: &Value,
        cwd: &Path,
        command: Option<&str>,
    ) -> AutoDecision {
        if self.consecutive_refusals >= AUTO_CONSECUTIVE_LIMIT
            || self.total_refusals >= AUTO_TOTAL_LIMIT
        {
            return AutoDecision::AskUser;
        }
        auto_mode_shortcut(tool, input, cwd, command)
    }

    pub fn record_classifier_result(&mut self, allowed: bool) {
        if allowed {
            self.consecutive_refusals = 0;
        } else {
            self.consecutive_refusals = self.consecutive_refusals.saturating_add(1);
            self.total_refusals = self.total_refusals.saturating_add(1);
        }
    }

    pub fn user_resumed(&mut self) {
        self.consecutive_refusals = 0;
        self.total_refusals = 0;
    }
}

pub fn auto_mode_shortcut(
    tool: &str,
    input: &Value,
    cwd: &Path,
    command: Option<&str>,
) -> AutoDecision {
    use AutoDecision::*;
    if let Some(command) = command {
        if !read_only::command_is_read_only(command) {
            return Classify;
        }
        if risk::paths_outside(command, &cwd.to_string_lossy()) {
            return AskUser;
        }
        return if risk::classify_risk(command, &cwd.to_string_lossy()) == Risk::Low {
            Allow
        } else {
            Classify
        };
    }
    let paths = ["file_path", "notebook_path", "path"]
        .into_iter()
        .filter_map(|key| input.get(key).and_then(Value::as_str))
        .chain(
            input
                .get("locations")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|value| value.get("path").and_then(Value::as_str)),
        );
    let paths: Vec<_> = paths.map(Path::new).collect();
    let root = cwd.canonicalize().ok();
    let inside = |path: &Path| root.as_deref().and_then(|root| resolved_within(path, root));
    if read_only::read_tool(tool) {
        if paths.iter().all(|path| inside(path).is_some()) {
            Allow
        } else {
            AskUser
        }
    } else if matches!(
        tool,
        "Write" | "Edit" | "MultiEdit" | "NotebookEdit" | "edit"
    ) && !paths.is_empty()
        && paths.iter().all(|path| {
            inside(path).is_some_and(|resolved| {
                !protected(path, cwd) && !protected(&resolved, root.as_deref().unwrap_or(cwd))
            })
        })
    {
        Allow
    } else {
        Classify
    }
}

fn resolved_within(path: &Path, root: &Path) -> Option<PathBuf> {
    if path.as_os_str().is_empty()
        || path.to_string_lossy().starts_with('~')
        || path.components().any(|part| part == Component::ParentDir)
    {
        return None;
    }
    let full = if path.is_absolute() {
        path.to_owned()
    } else {
        root.join(path)
    };
    for ancestor in full.ancestors() {
        match ancestor.symlink_metadata() {
            Ok(_) => {
                let actual = ancestor.canonicalize().ok()?;
                return actual
                    .starts_with(root)
                    .then(|| actual.join(full.strip_prefix(ancestor).unwrap_or(Path::new(""))));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return None,
        }
    }
    None
}

fn protected(path: &Path, cwd: &Path) -> bool {
    let path = path.strip_prefix(cwd).unwrap_or(path);
    let directories = [
        ".git",
        ".vscode",
        ".idea",
        ".husky",
        ".devcontainer",
        ".claude",
    ];
    let files = [
        ".gitconfig",
        ".gitmodules",
        ".bashrc",
        ".bash_profile",
        ".zshrc",
        ".zprofile",
        ".profile",
        ".npmrc",
        ".mcp.json",
        ".claude.json",
    ];
    path.components().any(|part| {
        let name = part.as_os_str().to_string_lossy().to_ascii_lowercase();
        directories.contains(&name.as_str()) || files.contains(&name.as_str())
    })
}
