use super::{
    PeerStream, PidFile,
    files::{random_hex, read_private},
    trust_socket_path,
};
use crate::protocol::{self, VERSION};
use serde_json::{Value, json};
use std::io::{self, BufReader};
use std::path::Path;
use std::time::{Duration, Instant};

pub struct Control {
    reader: BufReader<PeerStream>,
    writer: PeerStream,
    deadline: Instant,
    id: u64,
}

impl Control {
    pub fn connect(
        socket: &Path,
        token: &Path,
        deadline: Instant,
        expected: Option<&PidFile>,
    ) -> io::Result<Self> {
        trust_socket_path(socket)?;
        let secret = String::from_utf8(read_private(token, 4096)?).map_err(io::Error::other)?;
        let writer = super::connect(socket, deadline)?;
        #[cfg(unix)]
        if !super::same_user(&writer) {
            return Err(io::Error::other("unexpected daemon socket owner"));
        }
        let mut client = Self {
            reader: BufReader::new(writer.try_clone()?),
            writer,
            deadline,
            id: 0,
        };
        client.timeouts()?;
        protocol::send(
            &mut client.writer,
            &json!({
                "type": "hello", "version": VERSION, "token": secret.trim(),
                "clientId": format!("moshi-control-{}-{}", std::process::id(), random_hex(6)?), "role": "control",
            }),
        )?;
        let hello = client.read()?;
        let daemon = &hello["daemon"];
        if hello["type"] != "hello" || hello["ok"] != true || daemon["protocolVersion"] != VERSION {
            return Err(io::Error::other("daemon rejected hello"));
        }
        if let Some(record) = expected
            && (daemon["pid"] != record.pid
                || daemon["startedAtMs"] != record.started_at_ms
                || daemon["launchNonce"] != record.launch_nonce)
        {
            return Err(io::Error::other(
                "daemon identity changed during connection",
            ));
        }
        Ok(client)
    }

    #[cfg(unix)]
    pub(crate) fn set_deadline(&mut self, deadline: Instant) {
        self.deadline = deadline;
    }

    fn read(&mut self) -> io::Result<Value> {
        self.timeouts()?;
        protocol::read_frame(&mut self.reader)?
            .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "daemon closed"))
    }

    fn timeouts(&self) -> io::Result<()> {
        let timeout = self
            .deadline
            .checked_duration_since(Instant::now())
            .unwrap_or(Duration::ZERO);
        if timeout.is_zero() {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "daemon request timed out",
            ));
        }
        self.reader.get_ref().set_read_timeout(Some(timeout))?;
        self.writer.set_write_timeout(Some(timeout))
    }

    pub fn request(&mut self, method: &str, payload: Value) -> io::Result<Value> {
        self.id += 1;
        let id = self.id.to_string();
        self.timeouts()?;
        let mut frame = json!({"id": id, "type": method});
        if !payload.is_null() {
            frame["payload"] = payload;
        }
        protocol::send(&mut self.writer, &frame)?;
        let reply = self.read()?;
        if reply["id"] == id && reply["ok"] == true {
            Ok(reply["payload"].clone())
        } else {
            Err(io::Error::new(
                if reply["code"] == "ENOTERMINAL" {
                    io::ErrorKind::NotFound
                } else {
                    io::ErrorKind::Other
                },
                reply["error"]
                    .as_str()
                    .unwrap_or("invalid daemon reply")
                    .to_owned(),
            ))
        }
    }
}
