//! The daemon v1 control and event sockets use newline-delimited JSON. Only
//! locally discovered paths may be dialed. Neither paths nor tokens go to iOS.
use std::env;
use std::io;
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::time::Duration;

use elo_mobile::auth::token_hash;
use elo_mobile::relay::verify_peer_uid;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::sync::{mpsc, watch};
use tokio::task::JoinSet;
use tokio::time::timeout;

use super::terminal::{Action, Control, Output, Request, process_input};
use super::{random_id, session};

pub(super) struct Target {
    pub session: Value,
    socket: PathBuf,
    id: String,
}

fn sockets() -> Vec<PathBuf> {
    let mut pending = Vec::new();
    if let Some(home) = env::home_dir() {
        pending.push((home.join(".moshi"), 0));
    }
    if let Some(dir) = env::var_os("XDG_RUNTIME_DIR") {
        pending.push((PathBuf::from(dir).join("moshi"), 1));
    }
    let mut paths = Vec::new();
    while let Some((dir, depth)) = pending.pop() {
        let Ok(entries) = dir.read_dir() else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if kind.is_socket()
                && name.ends_with(".sock")
                && (name.starts_with("moshi-v1-")
                    || name.starts_with("moshi-daemon")
                    || name == "daemon.sock")
            {
                paths.push(entry.path());
                if paths.len() == 32 {
                    return paths;
                }
            } else if kind.is_dir()
                && depth < 4
                && (depth != 0
                    || matches!(
                        name.as_ref(),
                        "daemon" | "daemons" | "run" | "runtime" | "profiles"
                    ))
                && !matches!(name.as_ref(), "history" | "versions" | "node_modules")
            {
                // Includes ~/.moshi/daemon/run/<profile>, used by Mac SSH.
                pending.push((entry.path(), depth + 1));
            }
        }
    }
    paths
}

pub(super) async fn discover() -> Vec<Target> {
    let mut queries = JoinSet::new();
    for socket in tokio::task::spawn_blocking(sockets)
        .await
        .unwrap_or_default()
    {
        queries.spawn(timeout(Duration::from_secs(2), list(socket)));
    }
    let mut targets = Vec::new();
    while let Some(result) = queries.join_next().await {
        if let Ok(Ok(Ok(items))) = result {
            targets.extend(items);
        }
    }
    targets.sort_by(|a, b| a.session["id"].as_str().cmp(&b.session["id"].as_str()));
    targets
}

async fn list(socket: PathBuf) -> io::Result<Vec<Target>> {
    let mut control = Channel::connect(&socket, &random_id()?, "control").await?;
    let list = control.request("list", Value::Null).await?;
    let key = u64::from_be_bytes(
        token_hash(&socket.to_string_lossy())[..8]
            .try_into()
            .unwrap(),
    );
    Ok(list
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|info| {
            let id = info["id"].as_str()?;
            let name = info["name"].as_str().unwrap_or(id);
            let dir = info["oscCwd"].as_str().unwrap_or("~");
            Some(Target {
                session: session(&format!("daemon:{key:016x}:{id}"), name, "shell", dir),
                socket: socket.clone(),
                id: id.to_owned(),
            })
        })
        .collect())
}

struct Channel(BufReader<UnixStream>);

impl Channel {
    async fn connect(path: &Path, client: &str, role: &str) -> io::Result<Self> {
        let socket = UnixStream::connect(path).await?;
        verify_peer_uid(&socket)?;
        let token_path = path.with_extension("token");
        let meta = tokio::fs::symlink_metadata(&token_path).await?;
        if !meta.is_file()
            || meta.uid() != socket.peer_cred()?.uid()
            || meta.mode() & 0o077 != 0
            || meta.len() > 4096
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let file = tokio::fs::File::open(token_path).await?;
        let opened = file.metadata().await?;
        if (opened.dev(), opened.ino()) != (meta.dev(), meta.ino()) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let mut token = String::new();
        file.take(4097).read_to_string(&mut token).await?;
        if token.len() > 4096 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Self::hello(socket, token.trim(), client, role).await
    }

    async fn hello(socket: UnixStream, token: &str, client: &str, role: &str) -> io::Result<Self> {
        let mut channel = Self(BufReader::new(socket));
        let reply = channel
            .exchange(json!({
                "type":"hello","version":1,"token":token,"clientId":client,"role":role
            }))
            .await?;
        if reply["type"] != "hello" || reply["daemon"]["protocolVersion"] != 1 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(channel)
    }

    async fn read(&mut self) -> io::Result<Value> {
        let mut buf = Vec::new();
        (&mut self.0)
            .take(16 * 1024 * 1024 + 1)
            .read_until(b'\n', &mut buf)
            .await?;
        if buf.last() != Some(&b'\n') {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        Ok(serde_json::from_slice(&buf)?)
    }

    async fn exchange(&mut self, frame: Value) -> io::Result<Value> {
        let mut bytes = serde_json::to_vec(&frame)?;
        bytes.push(b'\n');
        self.0.get_mut().write_all(&bytes).await?;
        let reply = self.read().await?;
        if reply["ok"] != true || reply["id"] != frame["id"] {
            return Err(io::Error::other("moshi-daemon rejected request"));
        }
        Ok(reply)
    }

    async fn request(&mut self, method: &str, payload: Value) -> io::Result<Value> {
        // Exactly one outstanding request per control socket.
        let mut reply = self
            .exchange(json!({"id":"1","type":method,"payload":payload}))
            .await?;
        Ok(reply["payload"].take())
    }
}

pub(super) struct Attachment {
    control: DaemonControl,
    events: Channel,
    initial: String,
}

impl Target {
    pub async fn attach(self, size: (u16, u16)) -> io::Result<Attachment> {
        timeout(Duration::from_secs(3), async {
            let client = random_id()?;
            let control = Channel::connect(&self.socket, &client, "control").await?;
            let events = Channel::connect(&self.socket, &client, "stream").await?;
            self.attach_channels(size, control, events).await
        })
        .await?
    }

    async fn attach_channels(
        self,
        size: (u16, u16),
        mut control: Channel,
        events: Channel,
    ) -> io::Result<Attachment> {
        let attached = control
            .request("attach", json!({"id": self.id,"scrollbackRows":100}))
            .await?;
        let snapshot = &attached["snapshot"];
        let initial = ["scrollbackAnsi", "snapshotAnsi", "rehydrateSequences"]
            .iter()
            .filter_map(|key| snapshot[*key].as_str())
            .collect();
        let mut control = DaemonControl {
            channel: control,
            id: self.id,
        };
        control.apply(&Action::Resize(size)).await?;
        Ok(Attachment {
            control,
            events,
            initial,
        })
    }
}

impl Attachment {
    pub async fn run(
        self,
        input: mpsc::Receiver<Request>,
        output: &watch::Sender<Output>,
    ) -> io::Result<i32> {
        output.send_modify(|out| out.push(self.initial.as_bytes()));
        let mut events = self.events;
        let id = self.control.id.clone();
        let read = async {
            loop {
                let event = events.read().await?;
                if event["sessionId"] != id {
                    continue;
                }
                match event["event"].as_str() {
                    Some("data") => {
                        if let Some(data) = event["data"].as_str() {
                            output.send_modify(|out| out.push(data.as_bytes()));
                        }
                    }
                    Some("exit") => return Ok(event["exitCode"].as_i64().unwrap_or(-1) as i32),
                    Some("closed" | "dataGap") => return Ok(-1),
                    _ => {}
                }
            }
        };
        tokio::select! {
            result = read => result,
            result = process_input(self.control, input, output) => result,
        }
    }
}

struct DaemonControl {
    channel: Channel,
    id: String,
}

impl Control for DaemonControl {
    async fn apply(&mut self, action: &Action) -> io::Result<()> {
        match action {
            Action::Resize((cols, rows)) => {
                self.channel
                    .request("resize", json!({"id":self.id,"cols":cols,"rows":rows}))
                    .await?;
            }
            Action::Write(data) => {
                let reply = self
                    .channel
                    .request("write", json!({"id":self.id,"data":data}))
                    .await?;
                if reply["written"] != true {
                    return Err(io::ErrorKind::WriteZero.into());
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::terminal::{Backend, Terminal};
    use super::*;

    async fn reply(stream: &mut Channel, frame: Value) {
        stream
            .0
            .get_mut()
            .write_all(format!("{frame}\n").as_bytes())
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn daemon_control_and_stream_share_a_client_and_replay_live_output() {
        let (control, peer) = UnixStream::pair().unwrap();
        let (events, stream) = UnixStream::pair().unwrap();
        let server = tokio::spawn(async move {
            let mut peer = Channel(BufReader::new(peer));
            let mut stream = Channel(BufReader::new(stream));
            for (role, socket) in [("control", &mut peer), ("stream", &mut stream)] {
                let hello = socket.read().await.unwrap();
                assert_eq!(hello["role"], role);
                assert_eq!(hello["clientId"], "same");
                assert_eq!(hello["token"], "private");
                reply(
                    socket,
                    json!({"type":"hello","ok":true,"daemon":{"protocolVersion":1}}),
                )
                .await;
            }
            for (method, result) in [
                ("attach", json!({"snapshot":{"snapshotAnsi":"before"}})),
                ("resize", json!({"resized":true})),
                ("write", json!({"written":true})),
            ] {
                let request = peer.read().await.unwrap();
                assert_eq!(request["type"], method);
                assert_eq!(request["payload"]["id"], "term");
                if method == "write" {
                    assert_eq!(request["payload"]["data"], "test");
                }
                reply(
                    &mut peer,
                    json!({"id":request["id"],"ok":true,"payload":result}),
                )
                .await;
            }
            reply(
                &mut stream,
                json!({"type":"event","event":"data","sessionId":"term","data":"after"}),
            )
            .await;
            // Closing an attachment must disconnect the client, never send kill.
            assert!(peer.read().await.is_err());
        });
        timeout(Duration::from_secs(3), async {
            let control = Channel::hello(control, "private", "same", "control")
                .await
                .unwrap();
            let events = Channel::hello(events, "private", "same", "stream")
                .await
                .unwrap();
            let target = Target {
                session: Value::Null,
                socket: PathBuf::new(),
                id: "term".into(),
            };
            let attach = target
                .attach_channels((80, 24), control, events)
                .await
                .unwrap();
            let term = Terminal::start(
                "id".into(),
                "device".into(),
                "source".into(),
                "moshi-daemon",
                (80, 24),
                Backend::Daemon(attach),
            )
            .unwrap();
            term.send(Action::Write("test".into())).await.unwrap();
            let mut frames = term.subscribe(0, true).unwrap().frames;
            let mut output = Vec::new();
            while output.len() < "beforeafter".len() {
                output.extend(frames.recv().await.unwrap().payload);
            }
            assert_eq!(output, b"beforeafter");
            term.close();
            server.await.unwrap();
        })
        .await
        .unwrap();
    }
}
