use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use rand::TryRngCore;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use subtle::ConstantTimeEq;
use uuid::Uuid;

use crate::auth::{now_ms, token_hash, valid_text};

pub const GUEST_LINK_TTL_MS: i64 = 24 * 60 * 60 * 1_000;
const VIEWER_LEASE_MS: i64 = 30_000;
const MAX_TEXT_CHARS: usize = 8_000;
const MAX_ATTACHMENTS: usize = 4;
const MAX_MESSAGE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_PENDING_BYTES: u64 = 20 * 1024 * 1024;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuestLinkRecord {
    pub id: String,
    pub thread_id: String,
    pub token_hash: [u8; 32],
    pub created_at: i64,
    pub expires_at: i64,
    pub revoked: bool,
    #[serde(skip_deserializing)]
    pub viewer_connected: bool,
    pub pending_messages: Vec<PendingGuestMessage>,
    #[serde(skip)]
    last_viewed_at: Option<i64>,
}

impl GuestLinkRecord {
    fn purge(&mut self) {
        self.last_viewed_at = None;
        self.viewer_connected = false;
        self.pending_messages.clear();
    }

    fn active_at(&self, now: i64) -> bool {
        !self.revoked && self.expires_at > now
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingGuestMessage {
    pub id: String,
    pub link_id: String,
    pub thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author_name: Option<String>,
    pub text: String,
    pub attachments: Vec<GuestAttachmentMeta>,
    pub received_at: i64,
    pub status: GuestMessageStatus,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuestAttachmentMeta {
    #[serde(alias = "fileName")]
    pub name: String,
    #[serde(alias = "size")]
    pub size_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none", alias = "contentType")]
    pub mime_type: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GuestMessageStatus {
    Pending,
    Approved,
    Dismissed,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuestMessageInput {
    pub author_name: Option<String>,
    pub text: String,
    #[serde(default)]
    pub attachments: Vec<GuestAttachmentMeta>,
}

impl GuestMessageInput {
    fn attachment_bytes(&self) -> Result<u64, GuestLinkError> {
        if self.text.chars().count() > MAX_TEXT_CHARS || self.text.contains('\0') {
            return Err(GuestLinkError::Invalid(
                "Guest message text is invalid or exceeds 8,000 characters",
            ));
        }
        if self.text.trim().is_empty() && self.attachments.is_empty() {
            return Err(GuestLinkError::Invalid(
                "Guest message needs text or an attachment",
            ));
        }
        if self
            .author_name
            .as_ref()
            .is_some_and(|name| !valid_text(name, 200))
        {
            return Err(GuestLinkError::Invalid("Invalid guest author name"));
        }
        if self.attachments.len() > MAX_ATTACHMENTS {
            return Err(GuestLinkError::Invalid(
                "Guest messages accept up to 4 attachments",
            ));
        }
        let mut total: u64 = 0;
        for attachment in &self.attachments {
            if !valid_text(&attachment.name, 255)
                || attachment.name.contains(['/', '\\'])
                || matches!(attachment.name.as_str(), "." | "..")
                || attachment.name.chars().any(char::is_control)
                || attachment.mime_type.as_ref().is_some_and(|mime| {
                    !valid_text(mime, 255) || mime.chars().any(char::is_control)
                })
            {
                return Err(GuestLinkError::Invalid("Invalid guest attachment metadata"));
            }
            total = total.saturating_add(attachment.size_bytes);
        }
        if total > MAX_MESSAGE_BYTES {
            return Err(GuestLinkError::Invalid(
                "Guest message attachments exceed 10 MiB",
            ));
        }
        Ok(total)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedGuestLink {
    pub id: String,
    pub token: String,
    pub share_path: String,
    pub expires_at: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveGuestLink {
    pub id: String,
    pub thread_id: String,
    pub created_at: i64,
    pub expires_at: i64,
    pub revoked: bool,
    pub viewer_connected: bool,
    pub pending_messages: Vec<PendingGuestMessage>,
}

#[derive(Debug, thiserror::Error)]
pub enum GuestLinkError {
    #[error("Guest link or message not found")]
    NotFound,
    #[error("Guest link expired")]
    Expired,
    #[error("Guest message has already been reviewed")]
    AlreadyReviewed,
    #[error("Device authorization expired or invalid")]
    Unauthorized,
    #[error("Guest link management requires full control")]
    Forbidden,
    #[error("{0}")]
    Invalid(&'static str),
    #[error("Guest link storage unavailable")]
    Unavailable,
}

/// Timestamps use Unix milliseconds. Persistence is opt-in and a JSON file is
/// owned by one store instance. Raw tokens never enter the store.
pub struct GuestLinkStore {
    records: Mutex<Vec<GuestLinkRecord>>,
    path: Option<PathBuf>,
    clock: Box<dyn Fn() -> i64 + Send + Sync>,
}

impl Default for GuestLinkStore {
    fn default() -> Self {
        Self::with_clock(now_ms)
    }
}

impl GuestLinkStore {
    pub fn with_clock(clock: impl Fn() -> i64 + Send + Sync + 'static) -> Self {
        Self {
            records: Mutex::new(Vec::new()),
            path: None,
            clock: Box::new(clock),
        }
    }

    pub fn open(path: impl AsRef<Path>) -> io::Result<Self> {
        Self::open_with_clock(path.as_ref(), now_ms)
    }

    fn open_with_clock(
        path: &Path,
        clock: impl Fn() -> i64 + Send + Sync + 'static,
    ) -> io::Result<Self> {
        let mut records: Vec<GuestLinkRecord> = match fs::File::open(path) {
            Ok(file) => serde_json::from_reader(io::BufReader::new(file))?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => Vec::new(),
            Err(error) => return Err(error),
        };
        if cleanup(&mut records, clock()) {
            save(path, &records)?;
        }
        Ok(Self {
            records: Mutex::new(records),
            path: Some(path.to_owned()),
            clock: Box::new(clock),
        })
    }

    pub fn create(&self, thread_id: &str) -> Result<CreatedGuestLink, GuestLinkError> {
        validate_thread_id(thread_id)?;
        let mut bytes = [0u8; 32];
        rand::rngs::OsRng
            .try_fill_bytes(&mut bytes)
            .map_err(|_| GuestLinkError::Unavailable)?;
        let token = URL_SAFE_NO_PAD.encode(bytes);
        self.with_links(|records, now| {
            let id = Uuid::new_v4().to_string();
            let expires_at = now + GUEST_LINK_TTL_MS;
            self.change(records, |records| {
                for previous in records
                    .iter_mut()
                    .filter(|link| link.active_at(now) && link.thread_id == thread_id)
                {
                    previous.revoked = true;
                    previous.purge();
                }
                records.push(GuestLinkRecord {
                    id: id.clone(),
                    thread_id: thread_id.to_owned(),
                    token_hash: token_hash(&token),
                    created_at: now,
                    expires_at,
                    revoked: false,
                    viewer_connected: false,
                    pending_messages: Vec::new(),
                    last_viewed_at: None,
                });
            })?;
            Ok(CreatedGuestLink {
                id,
                share_path: format!("/guest/{token}"),
                token,
                expires_at,
            })
        })
    }

    pub fn list(&self) -> Result<Vec<ActiveGuestLink>, GuestLinkError> {
        self.with_links(|records, now| {
            Ok(records
                .iter_mut()
                .filter(|link| link.active_at(now))
                .map(|link| {
                    link.viewer_connected = link
                        .last_viewed_at
                        .is_some_and(|viewed| now.saturating_sub(viewed) < VIEWER_LEASE_MS);
                    ActiveGuestLink {
                        id: link.id.clone(),
                        thread_id: link.thread_id.clone(),
                        created_at: link.created_at,
                        expires_at: link.expires_at,
                        revoked: link.revoked,
                        viewer_connected: link.viewer_connected,
                        pending_messages: link
                            .pending_messages
                            .iter()
                            .filter(|message| message.status == GuestMessageStatus::Pending)
                            .cloned()
                            .collect(),
                    }
                })
                .collect())
        })
    }

    pub fn revoke(&self, id: &str) -> Result<(), GuestLinkError> {
        self.with_links(|records, _| {
            let index = records
                .iter()
                .position(|link| link.id == id)
                .ok_or(GuestLinkError::NotFound)?;
            if !records[index].revoked {
                self.change(records, |records| {
                    records[index].revoked = true;
                    records[index].purge();
                })?;
            }
            Ok(())
        })
    }

    pub fn thread_id(&self, token: &str) -> Result<String, GuestLinkError> {
        self.with_links(|records, now| {
            Ok(records[token_index(records, token, now)?].thread_id.clone())
        })
    }

    pub(crate) fn view(
        &self,
        token: &str,
        thread: GuestThread,
    ) -> Result<GuestThreadView, GuestLinkError> {
        self.with_links(|records, now| {
            let index = token_index(records, token, now)?;
            let link = &mut records[index];
            link.last_viewed_at = Some(now);
            link.viewer_connected = true;
            Ok(GuestThreadView {
                thread_id: link.thread_id.clone(),
                title: thread.title,
                messages: thread.messages,
                expires_at: link.expires_at,
                pending_count: link
                    .pending_messages
                    .iter()
                    .filter(|message| message.status == GuestMessageStatus::Pending)
                    .count(),
            })
        })
    }

    pub fn submit(
        &self,
        token: &str,
        input: GuestMessageInput,
    ) -> Result<PendingGuestMessage, GuestLinkError> {
        self.with_links(|records, now| {
            let index = token_index(records, token, now)?;
            let link = &records[index];
            let bytes = input.attachment_bytes()?;
            let pending_bytes = link
                .pending_messages
                .iter()
                .filter(|message| message.status == GuestMessageStatus::Pending)
                .flat_map(|message| &message.attachments)
                .fold(0u64, |total, attachment| {
                    total.saturating_add(attachment.size_bytes)
                });
            if pending_bytes.saturating_add(bytes) > MAX_PENDING_BYTES {
                return Err(GuestLinkError::Invalid(
                    "Pending guest attachments exceed 20 MiB",
                ));
            }
            let message = PendingGuestMessage {
                id: Uuid::new_v4().to_string(),
                link_id: link.id.clone(),
                thread_id: link.thread_id.clone(),
                author_name: input.author_name,
                text: input.text,
                attachments: input.attachments,
                received_at: now,
                status: GuestMessageStatus::Pending,
            };
            self.change(records, |records| {
                records[index].pending_messages.push(message.clone())
            })?;
            Ok(message)
        })
    }

    pub fn approve(&self, id: &str) -> Result<PendingGuestMessage, GuestLinkError> {
        self.review(id, GuestMessageStatus::Approved)
    }

    pub fn dismiss(&self, id: &str) -> Result<PendingGuestMessage, GuestLinkError> {
        self.review(id, GuestMessageStatus::Dismissed)
    }

    fn review(
        &self,
        id: &str,
        status: GuestMessageStatus,
    ) -> Result<PendingGuestMessage, GuestLinkError> {
        self.with_links(|records, now| {
            let (link, message) = records
                .iter()
                .enumerate()
                .filter(|(_, link)| link.active_at(now))
                .find_map(|(link_index, link)| {
                    link.pending_messages
                        .iter()
                        .position(|message| message.id == id)
                        .map(|message_index| (link_index, message_index))
                })
                .ok_or(GuestLinkError::NotFound)?;
            if records[link].pending_messages[message].status != GuestMessageStatus::Pending {
                return Err(GuestLinkError::AlreadyReviewed);
            }
            self.change(records, |records| {
                let message = &mut records[link].pending_messages[message];
                message.status = status;
                if status == GuestMessageStatus::Dismissed {
                    message.attachments.clear();
                }
                message.clone()
            })
        })
    }

    fn with_links<T>(
        &self,
        operation: impl FnOnce(&mut Vec<GuestLinkRecord>, i64) -> Result<T, GuestLinkError>,
    ) -> Result<T, GuestLinkError> {
        let mut records = self
            .records
            .lock()
            .map_err(|_| GuestLinkError::Unavailable)?;
        let now = (self.clock)();
        if records
            .iter()
            .any(|link| !link.active_at(now) && !link.pending_messages.is_empty())
        {
            self.change(&mut records, |records| cleanup(records, now))?;
        }
        operation(&mut records, now)
    }

    fn change<T>(
        &self,
        records: &mut Vec<GuestLinkRecord>,
        change: impl FnOnce(&mut Vec<GuestLinkRecord>) -> T,
    ) -> Result<T, GuestLinkError> {
        let Some(path) = &self.path else {
            return Ok(change(records));
        };
        let mut next = records.clone();
        let result = change(&mut next);
        save(path, &next).map_err(|_| GuestLinkError::Unavailable)?;
        *records = next;
        Ok(result)
    }
}

pub(crate) fn validate_thread_id(thread_id: &str) -> Result<(), GuestLinkError> {
    if !valid_text(thread_id, 255)
        || thread_id.trim() != thread_id
        || thread_id.chars().any(char::is_control)
    {
        return Err(GuestLinkError::Invalid("Invalid guest thread ID"));
    }
    Ok(())
}

fn cleanup(records: &mut [GuestLinkRecord], now: i64) -> bool {
    let mut changed = false;
    for record in records.iter_mut().filter(|link| !link.active_at(now)) {
        changed |= !record.pending_messages.is_empty();
        record.purge();
    }
    changed
}

fn token_index(
    records: &[GuestLinkRecord],
    token: &str,
    now: i64,
) -> Result<usize, GuestLinkError> {
    if token.len() != 43
        || !token
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    {
        return Err(GuestLinkError::NotFound);
    }
    let digest = token_hash(token);
    let index = records
        .iter()
        .position(|link| bool::from(link.token_hash.ct_eq(&digest)))
        .ok_or(GuestLinkError::NotFound)?;
    let link = &records[index];
    if link.revoked {
        return Err(GuestLinkError::NotFound);
    }
    if link.expires_at <= now {
        return Err(GuestLinkError::Expired);
    }
    Ok(index)
}

fn save(path: &Path, records: &[GuestLinkRecord]) -> io::Result<()> {
    let temporary = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(&temporary)?;
    let result = (|| {
        let mut file = io::BufWriter::new(file);
        serde_json::to_writer(&mut file, records)?;
        file.flush()?;
        file.get_ref().sync_all()?;
        drop(file);
        fs::rename(&temporary, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GuestThreadView {
    thread_id: String,
    title: String,
    messages: Vec<GuestThreadMessage>,
    expires_at: i64,
    pending_count: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GuestThreadMessage {
    id: String,
    author: String,
    text: String,
    created_at: Option<f64>,
}

pub(crate) struct GuestThread {
    title: String,
    messages: Vec<GuestThreadMessage>,
}

impl GuestThread {
    /// The mobile workspace supplies flat conversation messages. Build the
    /// guest DTO field by field and exclude all non-chat events and metadata.
    pub(crate) fn from_workspace(workspace: &Value, thread_id: &str) -> Option<Self> {
        let thread = workspace["conversations"]
            .as_array()?
            .iter()
            .find(|thread| thread["id"].as_str() == Some(thread_id))?;
        let title = thread["name"].as_str().unwrap_or("Conversation").to_owned();
        let messages = workspace["messages"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|message| message["conversationId"].as_str() == Some(thread_id))
            .filter_map(|message| {
                let author = message["author"].as_str()?;
                if !matches!(author, "user" | "assistant" | "bot")
                    || ["kind", "type"].into_iter().any(|key| {
                        message
                            .get(key)
                            .is_some_and(|kind| !matches!(kind.as_str(), Some("text" | "message")))
                    })
                {
                    return None;
                }
                Some(GuestThreadMessage {
                    id: message["id"].as_str()?.to_owned(),
                    author: author.to_owned(),
                    text: message["text"].as_str()?.to_owned(),
                    created_at: message["createdAt"].as_f64(),
                })
            })
            .collect();
        Some(Self { title, messages })
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicI64, Ordering};

    use super::*;

    fn input() -> GuestMessageInput {
        GuestMessageInput {
            author_name: None,
            text: "Needs review".into(),
            attachments: vec![GuestAttachmentMeta {
                name: "note.txt".into(),
                size_bytes: 10,
                mime_type: None,
            }],
        }
    }

    #[test]
    fn json_persistence_keeps_hashes_and_purges_expired_attachments_on_reopen() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("guest-links.json");
        let now = Arc::new(AtomicI64::new(1_800_000_000_000));
        let open = || {
            let now = now.clone();
            GuestLinkStore::open_with_clock(&path, move || now.load(Ordering::SeqCst)).unwrap()
        };

        let store = open();
        let link = store.create("one").unwrap();
        let pending = store.submit(&link.token, input()).unwrap();
        let contents = fs::read_to_string(&path).unwrap();
        assert!(!contents.contains(&link.token));
        let records: Vec<GuestLinkRecord> = serde_json::from_str(&contents).unwrap();
        assert_eq!(records[0].token_hash, token_hash(&link.token));
        drop(store);

        let store = open();
        assert_eq!(store.thread_id(&link.token).unwrap(), "one");
        assert_eq!(store.list().unwrap()[0].pending_messages[0].id, pending.id);
        let approved = store.approve(&pending.id).unwrap();
        assert_eq!(approved.attachments[0].size_bytes, 10);
        store.submit(&link.token, input()).unwrap();
        drop(store);

        let store = open();
        assert!(matches!(
            store.approve(&pending.id),
            Err(GuestLinkError::AlreadyReviewed)
        ));
        assert_eq!(store.list().unwrap()[0].pending_messages.len(), 1);
        drop(store);

        now.store(link.expires_at, Ordering::SeqCst);
        let store = open();
        assert!(matches!(
            store.thread_id(&link.token),
            Err(GuestLinkError::Expired)
        ));
        let records: Vec<GuestLinkRecord> =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert!(records[0].pending_messages.is_empty());
    }

    #[test]
    fn a_failed_persistence_write_leaves_the_review_pending() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("guest-links.json");
        let saved = folder.path().join("saved.json");
        let store = GuestLinkStore::open(&path).unwrap();
        let link = store.create("one").unwrap();
        let pending = store.submit(&link.token, input()).unwrap();

        fs::rename(&path, &saved).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(matches!(
            store.approve(&pending.id),
            Err(GuestLinkError::Unavailable)
        ));
        assert_eq!(store.list().unwrap()[0].pending_messages[0].id, pending.id);
        fs::remove_dir(&path).unwrap();
        fs::rename(&saved, &path).unwrap();

        assert!(store.approve(&pending.id).is_ok());
        assert!(store.list().unwrap()[0].pending_messages.is_empty());
    }
}
