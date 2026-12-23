use std::{path::Path, sync::Arc};

use elo_protocol::error::CoreResult;

use crate::remote_mcp_bridge::AgentHubMcpBackend;

#[cfg(unix)]
pub(crate) use unix::{LocalSocket, socket_exists};

#[cfg(not(unix))]
pub(crate) struct LocalSocket;

#[cfg(not(unix))]
impl LocalSocket {
    pub(crate) fn start(_: &Path, _: &str, _: Arc<dyn AgentHubMcpBackend>) -> CoreResult<Self> {
        Err(super::module::local_shim_unavailable())
    }

    pub(crate) fn notify_tools_changed(&self) {}

    pub(crate) async fn shutdown(self) {}
}

#[cfg(not(unix))]
pub(crate) fn socket_exists(_: &Path) -> bool {
    false
}

#[cfg(unix)]
mod unix {
    use std::{
        collections::HashMap,
        fs,
        io::ErrorKind,
        os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt},
        path::PathBuf,
    };

    use elo_protocol::error::{CoreError, ErrorCode};
    use serde_json::{Value, json};
    use tokio::{
        io::BufReader,
        net::{UnixListener, UnixStream},
        sync::broadcast,
        task::{AbortHandle, JoinHandle, JoinSet},
    };

    use super::*;
    use crate::{
        files,
        remote_mcp_bridge::{FRAME_LIMIT, McpCaller, frame_reader, write_frame},
    };

    pub(crate) struct LocalSocket {
        path: PathBuf,
        identity: (u64, u64),
        task: JoinHandle<()>,
        changes: broadcast::Sender<()>,
    }

    pub(crate) fn socket_exists(path: &Path) -> bool {
        files::metadata(path)
            .is_ok_and(|entry| entry.is_some_and(|entry| entry.file_type().is_socket()))
    }

    impl LocalSocket {
        pub(crate) fn start(
            path: &Path,
            profile: &str,
            backend: Arc<dyn AgentHubMcpBackend>,
        ) -> CoreResult<Self> {
            let dir = path
                .parent()
                .ok_or_else(|| files::malformed("local MCP socket directory"))?;
            files::private_directory(dir)?;
            let info = fs::symlink_metadata(dir).map_err(files::io_error)?;
            if info.mode() & 0o077 != 0 {
                return Err(CoreError::forbidden(
                    "Local MCP socket directory must be private",
                ));
            }
            if let Some(info) = files::metadata(path)? {
                if !info.file_type().is_socket() {
                    return Err(CoreError::forbidden("Local MCP socket path is occupied"));
                }
                match std::os::unix::net::UnixStream::connect(path) {
                    Err(err) if err.kind() == ErrorKind::ConnectionRefused => {
                        fs::remove_file(path).map_err(files::io_error)?
                    }
                    Err(err) => return Err(files::io_error(err)),
                    Ok(_) => {
                        return Err(CoreError::new(
                            ErrorCode::Conflict,
                            "Local MCP socket is already listening",
                        ));
                    }
                }
            }
            let listener = UnixListener::bind(path).map_err(files::io_error)?;
            let info = fs::symlink_metadata(path).map_err(files::io_error)?;
            let identity = (info.dev(), info.ino());
            if let Err(error) = fs::set_permissions(path, fs::Permissions::from_mode(0o600)) {
                let _ = fs::remove_file(path);
                return Err(files::io_error(error));
            }
            let owner = info.uid();
            let (changes, _) = broadcast::channel(4);
            let sender = changes.clone();
            let profile = profile.to_owned();
            let task = tokio::spawn(async move {
                let mut clients = JoinSet::new();
                loop {
                    tokio::select! {
                        client = listener.accept() => {
                            let Ok((socket, _)) = client else { break; };
                            if clients.len() >= 32 || !socket.peer_cred().is_ok_and(|cred| cred.uid() == owner) { continue; }
                            let profile = profile.clone();
                            let backend = backend.clone();
                            let updates = sender.subscribe();
                            clients.spawn(async move {
                                if let Err(error) = serve(socket, profile, backend, updates).await {
                                    tracing::debug!(%error, "Local Agent Hub MCP peer disconnected");
                                }
                            });
                        }
                        _ = clients.join_next(), if !clients.is_empty() => {}
                    }
                }
            });
            Ok(Self {
                path: path.to_owned(),
                identity,
                task,
                changes,
            })
        }

        pub(crate) fn notify_tools_changed(&self) {
            let _ = self.changes.send(());
        }

        pub(crate) async fn shutdown(mut self) {
            self.task.abort();
            let _ = (&mut self.task).await;
        }
    }

    impl Drop for LocalSocket {
        fn drop(&mut self) {
            self.task.abort();
            if fs::symlink_metadata(&self.path).is_ok_and(|info| {
                info.file_type().is_socket() && (info.dev(), info.ino()) == self.identity
            }) {
                let _ = fs::remove_file(&self.path);
            }
        }
    }

    fn bridge_error(id: &str, code: &str, message: &str) -> Value {
        json!({"v":1,"kind":"rpc_error","id":id,"code":code,"message":message})
    }

    pub(super) async fn serve(
        socket: UnixStream,
        profile: String,
        backend: Arc<dyn AgentHubMcpBackend>,
        mut updates: broadcast::Receiver<()>,
    ) -> CoreResult<()> {
        let (reader, mut writer) = socket.into_split();
        let (_task, mut frames) = frame_reader(BufReader::new(reader));
        let mut subscribed = false;
        let mut work: JoinSet<(String, CoreResult<Option<Value>>)> = JoinSet::new();
        let mut in_flight: HashMap<String, AbortHandle> = HashMap::new();
        let mut by_task: HashMap<tokio::task::Id, String> = HashMap::new();
        loop {
            tokio::select! {
                event = frames.recv() => {
                    let Some(frame) = event else { return Ok(()); };
                    let frame = frame?;
                    if frame["v"] != 1 { return Err(files::malformed("local MCP protocol version")); }
                    if frame["kind"] == "subscribe" {
                        if frame.get("profile").is_some_and(|value| value.as_str() != Some(&profile)) {
                            return Err(CoreError::forbidden("The local MCP socket is registered for another profile"));
                        }
                        let tools = backend.tools(&McpCaller::Local).await?;
                        write_frame(&mut writer, &json!({"v":1,"kind":"ready","profile":profile,"tools":tools})).await?;
                        subscribed = true;
                        continue;
                    }
                    let id = frame["id"].as_str().filter(|id| !id.is_empty() && id.len() <= 128)
                        .ok_or_else(|| files::malformed("local MCP request ID"))?;
                    match frame["kind"].as_str() {
                        Some("cancel") => {
                            if let Some(task) = in_flight.remove(id) { by_task.remove(&task.id()); task.abort(); }
                        }
                        Some("rpc") => {
                            if in_flight.contains_key(id) { return Err(files::malformed("duplicate local MCP request ID")); }
                            if in_flight.len() >= 16 {
                                write_frame(&mut writer, &bridge_error(id, "bad_request", "Too many local MCP requests")).await?;
                                continue;
                            }
                            let payload = frame.get("payload").ok_or_else(|| files::malformed("local MCP payload"))?.clone();
                            let backend = backend.clone();
                            let request_id = id.to_owned();
                            let task = work.spawn(async move { (request_id, backend.handle(&McpCaller::Local, payload).await) });
                            by_task.insert(task.id(), id.to_owned());
                            in_flight.insert(id.to_owned(), task);
                        }
                        _ => return Err(files::malformed("local MCP frame kind")),
                    }
                }
                result = work.join_next_with_id(), if !work.is_empty() => {
                    match result {
                        Some(Ok((task, (id, result)))) => {
                            if by_task.remove(&task).is_none() { continue; }
                            in_flight.remove(&id);
                            let response = match result {
                                Ok(payload) => json!({"v":1,"kind":"rpc_result","id":id,"payload":payload}),
                                Err(_) => bridge_error(&id, "internal_error", "Local MCP backend request failed"),
                            };
                            if serde_json::to_vec(&response).is_ok_and(|data| data.len() > FRAME_LIMIT) {
                                write_frame(&mut writer, &bridge_error(&id, "payload_too_large", "Local MCP response exceeds the frame limit")).await?;
                            } else {
                                write_frame(&mut writer, &response).await?;
                            }
                        }
                        Some(Err(error)) => {
                            if let Some(id) = by_task.remove(&error.id()) {
                                in_flight.remove(&id);
                                write_frame(&mut writer, &bridge_error(&id, "internal_error", "Local MCP request stopped")).await?;
                            }
                        }
                        None => {}
                    }
                }
                update = updates.recv(), if subscribed => match update {
                    Ok(()) | Err(broadcast::error::RecvError::Lagged(_)) => {
                        if let Ok(tools) = backend.tools(&McpCaller::Local).await {
                            write_frame(&mut writer, &json!({"v":1,"kind":"tools_changed","tools":tools})).await?;
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => return Ok(()),
                }
            }
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::unix::serve;
    use crate::remote_mcp_bridge::{AgentHubMcpBackend, McpCaller, read_frame, write_frame};
    use async_trait::async_trait;
    use elo_protocol::error::CoreResult;
    use serde_json::{Value, json};
    use std::{sync::Arc, time::Duration};
    use tokio::{io::BufReader, net::UnixStream, sync::broadcast, time::timeout};

    struct Backend;

    #[async_trait]
    impl AgentHubMcpBackend for Backend {
        async fn tools(&self, _: &McpCaller) -> CoreResult<Vec<Value>> {
            Ok(vec![json!({"name":"tools_test"})])
        }
        async fn handle(&self, _: &McpCaller, payload: Value) -> CoreResult<Option<Value>> {
            Ok(Some(payload))
        }
    }

    #[tokio::test]
    async fn unix_mcp_subscription_requests_and_tool_updates() {
        let (client, server) = UnixStream::pair().unwrap();
        let (updates, changes) = broadcast::channel(4);
        let task = tokio::spawn(serve(server, "dev".into(), Arc::new(Backend), changes));
        let mut client = BufReader::new(client);
        timeout(Duration::from_secs(5), async {
            write_frame(
                client.get_mut(),
                &json!({"v":1,"kind":"subscribe","profile":"dev"}),
            )
            .await
            .unwrap();
            let ready = read_frame(&mut client).await.unwrap().unwrap();
            assert_eq!(ready["kind"], "ready");
            assert_eq!(ready["tools"][0]["name"], "tools_test");
            write_frame(
                client.get_mut(),
                &json!({"v":1,"kind":"rpc","id":"one","payload":{"method":"tools/list"}}),
            )
            .await
            .unwrap();
            let reply = read_frame(&mut client).await.unwrap().unwrap();
            assert_eq!(reply["kind"], "rpc_result");
            assert_eq!(reply["id"], "one");
            assert_eq!(reply["payload"], json!({"method":"tools/list"}));
            updates.send(()).unwrap();
            assert_eq!(
                read_frame(&mut client).await.unwrap().unwrap()["kind"],
                "tools_changed"
            );
        })
        .await
        .unwrap();
        drop(client);
        task.await.unwrap().unwrap();
    }
}
