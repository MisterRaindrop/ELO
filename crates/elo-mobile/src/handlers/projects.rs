use std::path::Path;

use axum::body::Bytes;
use elo_protocol::error::{CoreError, CoreResult};
use serde_json::{Value, json};
use tokio::{io::AsyncReadExt, sync::mpsc};

use super::{Download, MobileHandlers, files::OpenedEntry, folder};
use crate::auth::project_path;

#[derive(Debug, Clone)]
pub struct ProjectRoot {
    pub host_id: String,
    pub path: String,
}

pub(super) struct Scope {
    roots: Vec<ProjectRoot>,
    hosts: Vec<Value>,
    sessions: Vec<Value>,
    tasks: Vec<Value>,
    stages: Vec<Value>,
}

fn entries<'a>(value: &'a Value, name: &str) -> impl Iterator<Item = &'a Value> {
    value[name].as_array().into_iter().flatten()
}

fn posix_parts(path: &str) -> impl Iterator<Item = &str> {
    path.split('/')
        .filter(|part| !part.is_empty() && *part != ".")
}

fn within(root: &str, path: &str) -> bool {
    if !project_path(root) || !project_path(path) {
        return false;
    }
    #[cfg(windows)]
    if !root.starts_with('/') || !path.starts_with('/') {
        return Path::new(path).starts_with(Path::new(root));
    }
    let mut path = posix_parts(path);
    posix_parts(root).all(|part| path.next() == Some(part))
}

fn denied() -> CoreError {
    CoreError::forbidden("resource is outside the device project scope")
}

impl Scope {
    pub(super) async fn new(
        handlers: &dyn MobileHandlers,
        value: &Value,
        ids: &[String],
    ) -> CoreResult<Self> {
        let known_hosts: Vec<_> = entries(value, "hosts")
            .filter(|host| host["id"].is_string())
            .collect();
        let mut roots = Vec::new();
        for id in ids {
            if project_path(id) {
                roots.extend(
                    known_hosts
                        .iter()
                        .filter(|host| host["isLocal"] == true)
                        .map(|host| ProjectRoot {
                            host_id: host["id"].as_str().unwrap().to_owned(),
                            path: id.clone(),
                        }),
                );
                continue;
            }
            let root = if let Some((host, path)) = id.split_once("::") {
                Some(ProjectRoot {
                    host_id: host.to_owned(),
                    path: path.to_owned(),
                })
            } else {
                handlers.resolve_project(id).await?
            };
            if let Some(root) = root.filter(|root| {
                project_path(&root.path)
                    && known_hosts.iter().any(|host| host["id"] == root.host_id)
            }) {
                roots.push(root);
            }
        }
        let sessions: Vec<_> = entries(value, "sessions")
            .filter(|session| {
                session["id"].is_string()
                    && roots.iter().any(|root| {
                        session["hostID"] == root.host_id
                            && session["directory"]
                                .as_str()
                                .is_some_and(|path| within(&root.path, path))
                    })
            })
            .cloned()
            .collect();
        let tasks: Vec<_> = entries(value, "tasks")
            .filter(|task| {
                task["id"].is_string()
                    && sessions
                        .iter()
                        .any(|session| session["id"] == task["sessionID"])
            })
            .cloned()
            .collect();
        let stages = entries(value, "stages")
            .filter(|stage| {
                stage["id"].is_string() && tasks.iter().any(|task| task["stageID"] == stage["id"])
            })
            .cloned()
            .collect();
        let hosts = known_hosts
            .into_iter()
            .filter(|host| roots.iter().any(|root| host["id"] == root.host_id))
            .cloned()
            .collect();
        Ok(Self {
            roots,
            hosts,
            sessions,
            tasks,
            stages,
        })
    }

    pub(super) fn workspace(&self) -> Value {
        json!({"hosts":self.hosts,"sessions":self.sessions,"tasks":self.tasks,"stages":self.stages,"bots":[],"messages":[]})
    }

    pub(super) async fn command_input(&self, name: &str, input: &mut Value) -> CoreResult<()> {
        let has_session = |id: &Value| self.sessions.iter().any(|session| session["id"] == *id);
        match name {
            "mobile:artifacts-list"
            | "mobile:session-chat"
            | "mobile:session-chat-prompt"
            | "mobile:session-approval"
            | "tmux:capture-history" => {
                if !self.sessions.iter().any(|session| {
                    session["id"] == input["sessionId"]
                        && (session["hostID"] == input["hostId"]
                            || (name == "mobile:artifacts-list" && input.get("hostId").is_none()))
                }) {
                    return Err(denied());
                }
            }
            "remote-file:read" | "remote-directory:list" => {
                input["path"] = self.file(&input["hostId"], &input["path"]).await?.into();
            }
            "mobile:task-read" | "mobile:task-edit" | "mobile:task-create" => {
                if (name != "mobile:task-create"
                    && !self.tasks.iter().any(|task| task["id"] == input["taskId"]))
                    || (name != "mobile:task-read" && !has_session(&input["task"]["sessionId"]))
                {
                    return Err(denied());
                }
            }
            _ => return Err(denied()),
        }
        Ok(())
    }

    fn local_paths<'a>(
        &'a self,
        host: &'a Value,
        path: &'a Value,
    ) -> CoreResult<(&'a str, impl Iterator<Item = &'a ProjectRoot>)> {
        let path = path
            .as_str()
            .filter(|path| path.len() <= 4096 && path.trim() == *path)
            .ok_or_else(denied)?;
        if !self
            .hosts
            .iter()
            .any(|item| item["id"] == *host && item["isLocal"] == true)
        {
            return Err(denied());
        }
        Ok((
            path,
            self.roots
                .iter()
                .filter(move |root| *host == root.host_id && within(&root.path, path)),
        ))
    }

    pub(super) async fn file(&self, host: &Value, path: &Value) -> CoreResult<String> {
        let (path, mut roots) = self.local_paths(host, path)?;
        let first = roots.next().ok_or_else(denied)?;
        let canonical = tokio::fs::canonicalize(path).await.map_err(|_| denied())?;
        for root in std::iter::once(first).chain(roots) {
            if let Ok(root) = tokio::fs::canonicalize(Path::new(&root.path)).await
                && canonical.starts_with(root)
            {
                return canonical.to_str().map(str::to_owned).ok_or_else(denied);
            }
        }
        Err(denied())
    }

    pub(super) async fn download(
        &self,
        host: &Value,
        path: &Value,
        directory: bool,
    ) -> CoreResult<Download> {
        let (path, roots) = self.local_paths(host, path)?;
        let path = Path::new(path);
        for root in roots {
            let root = Path::new(&root.path);
            let Ok(relative) = path.strip_prefix(root) else {
                continue;
            };
            // Canonicalize the trusted project path. Never canonicalize the
            // requested suffix: its components must be opened without symlinks.
            let canonical = if let (Some(parent), Some(name)) = (root.parent(), root.file_name()) {
                let Ok(parent) = tokio::fs::canonicalize(parent).await else {
                    continue;
                };
                parent.join(name)
            } else {
                let Ok(root) = tokio::fs::canonicalize(root).await else {
                    continue;
                };
                root
            };
            let name = path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            let entry = OpenedEntry::open(canonical, relative.to_owned(), directory).await?;
            return Download::from_entry(name, entry).await;
        }
        Err(denied())
    }
}

impl Download {
    pub async fn from_entry(name: String, entry: OpenedEntry) -> CoreResult<Self> {
        let directory = entry.metadata.is_dir();
        let (send, chunks) = mpsc::channel(2);
        let (size, content_type) = if directory {
            let wire = tokio::task::spawn_blocking(move || folder::pack_scoped(entry))
                .await
                .map_err(|_| CoreError::internal("folder download task failed"))??;
            let size = wire.len() as u64;
            let mut wire = Bytes::from(wire);
            tokio::spawn(async move {
                while !wire.is_empty() {
                    let chunk = wire.split_to(wire.len().min(64 * 1024));
                    if send.send(chunk).await.is_err() {
                        break;
                    }
                }
            });
            (size, folder::CONTENT_TYPE)
        } else {
            let size = entry.metadata.len();
            if size <= folder::MAX_CONTENT_BYTES as u64 {
                tokio::spawn(async move {
                    let mut file = tokio::fs::File::from_std(entry.file).take(size);
                    let mut buffer = vec![0; 64 * 1024];
                    while let Ok(count) = file.read(&mut buffer).await {
                        if count == 0
                            || send
                                .send(Bytes::copy_from_slice(&buffer[..count]))
                                .await
                                .is_err()
                        {
                            break;
                        }
                    }
                });
            }
            (size, "application/octet-stream")
        };
        Ok(Download {
            name,
            content_type,
            size,
            chunks,
        })
    }
}
