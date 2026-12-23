use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Seek, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use elo_mobile::auth::now_ms;
use elo_mobile::server::gateway_timestamp;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde_json::{Value, json};
use tokio::sync::oneshot;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_PENDING: usize = 5;
const MAX_SECRET_BYTES: usize = 64 * 1024;

pub(crate) struct SecretBroker {
    path: PathBuf,
    instance: String,
    next: AtomicU64,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    closed: bool,
    requests: BTreeMap<String, Request>,
    files: BTreeMap<String, SecretFile>,
}

struct Request {
    view: Value,
    ttl: Duration,
    reply: oneshot::Sender<Value>,
}

struct Pending<'a>(&'a SecretBroker, String);

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        self.0.state.lock().unwrap().requests.remove(&self.1);
    }
}

struct SecretFile {
    path: PathBuf,
    file: Option<File>,
}

impl SecretFile {
    fn create(path: PathBuf, secret: &[u8]) -> io::Result<Self> {
        let mut options = OpenOptions::new();
        options.read(true).write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = Self {
            file: Some(options.open(&path)?),
            path,
        };
        file.file.as_mut().unwrap().write_all(secret)?;
        Ok(file)
    }
}

impl Drop for SecretFile {
    fn drop(&mut self) {
        if let Some(mut file) = self.file.take() {
            let _ = wipe(&mut file);
        }
        let _ = fs::remove_file(&self.path);
    }
}

fn wipe(file: &mut File) -> io::Result<()> {
    let len = file.metadata()?.len().min(MAX_SECRET_BYTES as u64);
    file.rewind()?;
    let zeros = [0; 4096];
    for offset in (0..len).step_by(zeros.len()) {
        file.write_all(&zeros[..(len - offset).min(zeros.len() as u64) as usize])?;
    }
    file.sync_all()
}

struct SecretBytes(Vec<u8>);

impl Drop for SecretBytes {
    fn drop(&mut self) {
        self.0.fill(0);
        std::hint::black_box(&self.0);
    }
}

impl SecretBroker {
    pub(crate) fn new(runtime: &Path, instance: &str) -> CoreResult<Self> {
        let path = runtime.join("ephemeral-secrets");
        let mut dir = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            dir.mode(0o700);
        }
        if let Err(error) = dir.create(&path)
            && error.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(crate::io_error(error));
        }
        let meta = fs::symlink_metadata(&path).map_err(crate::io_error)?;
        if !meta.is_dir() {
            return Err(CoreError::forbidden("Invalid ephemeral secrets directory"));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700))
                .map_err(crate::io_error)?;
        }
        // The profile instance lock excludes another broker during crash recovery.
        for entry in fs::read_dir(&path).map_err(crate::io_error)? {
            let entry = entry.map_err(crate::io_error)?;
            if entry.path().extension().is_none_or(|ext| ext != "secret") {
                continue;
            }
            let meta = fs::symlink_metadata(entry.path()).map_err(crate::io_error)?;
            #[cfg(unix)]
            let linked = {
                use std::os::unix::fs::MetadataExt;
                meta.nlink() != 1
            };
            #[cfg(not(unix))]
            let linked = false;
            if meta.is_file() && !linked {
                wipe(
                    &mut OpenOptions::new()
                        .write(true)
                        .open(entry.path())
                        .map_err(crate::io_error)?,
                )
                .map_err(crate::io_error)?;
            }
            if !meta.is_dir() {
                fs::remove_file(entry.path()).map_err(crate::io_error)?;
            }
        }
        Ok(Self {
            path,
            instance: instance.to_owned(),
            next: AtomicU64::new(0),
            state: Mutex::default(),
        })
    }

    pub(crate) async fn request(&self, input: &Value) -> CoreResult<Value> {
        let name = input["name"]
            .as_str()
            .map(str::trim)
            .filter(|name| {
                !name.is_empty()
                    && name.chars().count() <= 128
                    && !name.contains(['\0', '\r', '\n'])
            })
            .ok_or_else(|| CoreError::invalid_argument("Invalid secret name"))?;
        let env = optional_text(input, "envVar", usize::MAX)?;
        if env.as_deref().is_some_and(|env| {
            env.len() > 128
                || !env.as_bytes()[0].is_ascii_alphabetic() && !env.starts_with('_')
                || !env
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        }) {
            return Err(CoreError::invalid_argument(
                "Invalid secret environment variable",
            ));
        }
        let ttl = match &input["ttlSeconds"] {
            Value::Null => 300,
            value => value
                .as_f64()
                .ok_or_else(|| CoreError::invalid_argument("Invalid secret TTL"))?
                .round()
                .clamp(15.0, 3600.0) as u64,
        };
        let id = format!(
            "{}-{}",
            self.instance,
            self.next.fetch_add(1, Ordering::Relaxed)
        );
        let now = now_ms();
        let mut view = json!({
            "id": id, "name": name,
            "label": optional_text(input, "label", 120)?.unwrap_or_else(|| name.to_owned()),
            "callerLabel": optional_text(input, "callerLabel", 120)?.unwrap_or_else(|| "Agent".to_owned()),
            "delivery": "file", "ttlSeconds": ttl, "createdAt": gateway_timestamp(now),
            "expiresAt": gateway_timestamp(now + REQUEST_TIMEOUT.as_millis() as i64),
            "savedKeychainAvailable": false,
        });
        if let Some(reason) = optional_text(input, "reason", 500)? {
            view["reason"] = json!(reason);
        }
        if let Some(env) = env {
            view["envVar"] = json!(env);
        }
        let (reply, receive) = oneshot::channel();
        {
            let mut state = self.state.lock().unwrap();
            if state.closed {
                return Ok(json!({"status":"cancelled", "reason":"Application shutting down."}));
            }
            if state.requests.len() >= MAX_PENDING {
                return Err(CoreError::new(
                    ErrorCode::Unavailable,
                    "Too many pending secret requests",
                ));
            }
            state.requests.insert(
                id.clone(),
                Request {
                    view,
                    ttl: Duration::from_secs(ttl),
                    reply,
                },
            );
        }
        let _pending = Pending(self, id);
        Ok(match tokio::time::timeout(REQUEST_TIMEOUT, receive).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => json!({"status":"cancelled", "reason":"Application shutting down."}),
            Err(_) => {
                json!({"status":"timeout", "reason":"Secret request timed out waiting for user approval."})
            }
        })
    }

    pub(crate) fn list(&self) -> Value {
        json!(
            self.state
                .lock()
                .unwrap()
                .requests
                .values()
                .map(|request| &request.view)
                .collect::<Vec<_>>()
        )
    }

    pub(crate) fn submit(self: &Arc<Self>, mut input: Value) -> CoreResult<Value> {
        let secret = match input
            .as_object_mut()
            .and_then(|object| object.remove("value"))
        {
            Some(Value::String(value)) => SecretBytes(value.into_bytes()),
            _ => SecretBytes(Vec::new()),
        };
        let id = request_id(&input)?;
        if input["useSavedKeychain"] == true {
            return Err(CoreError::invalid_argument(
                "Saved Keychain reuse is unavailable",
            ));
        }
        if secret.0.is_empty() || secret.0.len() > MAX_SECRET_BYTES || secret.0.contains(&0) {
            return Err(CoreError::invalid_argument("Invalid secret value"));
        }
        let mut state = self.state.lock().unwrap();
        let entry = state.requests.get(id).ok_or_else(unknown_request)?;
        let ttl = entry.ttl;
        let path = self.path.join(format!("{id}.secret"));
        let mut result = json!({"status": "granted", "delivery": "file", "path": path,
            "handle": id, "expiresAt": gateway_timestamp(now_ms() + ttl.as_millis() as i64)});
        if let Some(env) = entry.view.get("envVar") {
            result["envVar"] = env.clone();
        }
        let file = SecretFile::create(path, &secret.0).map_err(|_| {
            CoreError::new(ErrorCode::IoError, "Could not deliver ephemeral secret")
        })?;
        let entry = state.requests.remove(id).expect("locked pending request");
        if entry.reply.send(result).is_err() {
            return Err(unknown_request());
        }
        state.files.insert(id.to_owned(), file);
        let broker = Arc::downgrade(self);
        let id = id.to_owned();
        let expires = tokio::time::Instant::now() + ttl;
        tokio::spawn(async move {
            tokio::time::sleep_until(expires).await;
            if let Some(broker) = broker.upgrade() {
                broker.state.lock().unwrap().files.remove(&id);
            }
        });
        Ok(json!({"resolved": true}))
    }

    pub(crate) fn cancel(&self, input: &Value) -> CoreResult<Value> {
        let id = request_id(input)?;
        let reason =
            optional_text(input, "reason", 200)?.unwrap_or_else(|| "Denied by user.".into());
        let entry = self
            .state
            .lock()
            .unwrap()
            .requests
            .remove(id)
            .ok_or_else(unknown_request)?;
        let _ = entry
            .reply
            .send(json!({"status":"denied", "reason": reason}));
        Ok(json!({"resolved": true}))
    }

    pub(crate) fn close(&self) {
        let mut state = self.state.lock().unwrap();
        state.closed = true;
        state.requests.clear();
        state.files.clear();
    }
}

fn request_id(input: &Value) -> CoreResult<&str> {
    input["id"]
        .as_str()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| CoreError::invalid_argument("Missing secret request id"))
}

fn unknown_request() -> CoreError {
    CoreError::not_found("Secret request not found or already resolved")
}

fn optional_text(input: &Value, key: &str, max: usize) -> CoreResult<Option<String>> {
    match &input[key] {
        Value::Null => Ok(None),
        Value::String(text) => Ok(Some(text.trim())
            .filter(|text| !text.is_empty())
            .map(|text| text.chars().take(max).collect())),
        _ => Err(CoreError::invalid_argument(format!("Invalid {key}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn overwrites_secret_bytes_before_expiry_unlinks_the_file() {
        use std::io::Read;
        let temp = tempfile::tempdir().unwrap();
        let broker = Arc::new(SecretBroker::new(temp.path(), "expiry-test").unwrap());
        let caller = broker.clone();
        let request =
            tokio::spawn(async move { caller.request(&json!({"name":"expiry"})).await.unwrap() });
        let id = tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                let mut state = broker.state.lock().unwrap();
                if let Some(mut first) = state.requests.first_entry() {
                    let id = first.key().clone();
                    let entry = first.get_mut();
                    entry.ttl = Duration::from_millis(50);
                    break id;
                }
                drop(state);
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let secret = b"expiry test secret";
        broker
            .submit(json!({"id":id, "value": std::str::from_utf8(secret).unwrap()}))
            .unwrap();
        let grant = request.await.unwrap();
        let path = PathBuf::from(grant["path"].as_str().unwrap());
        let mut file = File::open(&path).unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while path.exists() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        let mut contents = Vec::new();
        file.read_to_end(&mut contents).unwrap();
        assert_eq!(contents, vec![0; secret.len()]);
    }
}
