use crate::{
    action_broker::AuditStore,
    db_error,
    discussion_runner::{
        DiscussionDispatcher, DiscussionQueueRunner, DiscussionReply, RunKind, RunLease,
        RunRegistry,
    },
    now_ms, valid_id,
};
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct VoiceFeatureSettings {
    pub realtime_voice_enabled: bool,
    pub codex_voice_enabled: bool,
    pub local_voice_enabled: bool,
    pub native_tools_write_enabled: bool,
    pub gemini_live_enabled: bool,
    pub cross_session_read_enabled: bool,
    pub write_actions_enabled: bool,
    pub local_runtime_auto_start: bool,
    pub provider_cross_session_consent: BTreeMap<String, bool>,
    pub language: String,
}

impl Default for VoiceFeatureSettings {
    fn default() -> Self {
        Self {
            realtime_voice_enabled: true,
            codex_voice_enabled: true,
            local_voice_enabled: true,
            native_tools_write_enabled: false,
            gemini_live_enabled: false,
            cross_session_read_enabled: false,
            write_actions_enabled: false,
            local_runtime_auto_start: false,
            provider_cross_session_consent: BTreeMap::new(),
            language: "en".to_owned(),
        }
    }
}

impl VoiceFeatureSettings {
    pub fn can_use_gemini_live(&self) -> bool {
        self.realtime_voice_enabled && self.gemini_live_enabled
    }
    pub fn should_initialize_local_stack(&self) -> bool {
        self.realtime_voice_enabled && self.local_voice_enabled && self.local_runtime_auto_start
    }
    pub fn can_read_across_sessions(&self, provider: &str) -> bool {
        self.cross_session_read_enabled
            && self.provider_cross_session_consent.get(provider) == Some(&true)
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceSettingsPatch {
    pub realtime_voice_enabled: Option<bool>,
    pub codex_voice_enabled: Option<bool>,
    pub local_voice_enabled: Option<bool>,
    pub native_tools_write_enabled: Option<bool>,
    pub gemini_live_enabled: Option<bool>,
    pub cross_session_read_enabled: Option<bool>,
    pub write_actions_enabled: Option<bool>,
    pub local_runtime_auto_start: Option<bool>,
    pub provider_cross_session_consent: Option<BTreeMap<String, bool>>,
    pub language: Option<String>,
}

impl VoiceSettingsPatch {
    fn apply(self, state: &mut StoredSettings) -> CoreResult<()> {
        let settings = &mut state.settings;
        if let Some(language) = self.language {
            if !valid_language(&language) {
                return Err(CoreError::invalid_argument("Invalid voice language"));
            }
            settings.language = language;
        }
        if let Some(consent) = self.provider_cross_session_consent {
            if consent.len() > 128
                || consent.keys().any(|key| {
                    !valid_id(key)
                        || matches!(key.as_str(), "__proto__" | "constructor" | "prototype")
                })
            {
                return Err(CoreError::invalid_argument("Invalid provider consent"));
            }
            settings.provider_cross_session_consent.extend(consent);
            if settings.provider_cross_session_consent.len() > 128 {
                return Err(CoreError::invalid_argument(
                    "Too many voice provider consent entries",
                ));
            }
        }
        if let Some(value) = self.realtime_voice_enabled {
            settings.realtime_voice_enabled = value;
            state.legacy_toggle_migrated = true;
        }
        macro_rules! set {
            ($($field:ident),* $(,)?) => { $(if let Some(value) = self.$field { settings.$field = value; })* };
        }
        set!(
            codex_voice_enabled,
            local_voice_enabled,
            native_tools_write_enabled,
            gemini_live_enabled,
            cross_session_read_enabled,
            write_actions_enabled,
            local_runtime_auto_start
        );
        Ok(())
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct StoredSettings {
    settings: VoiceFeatureSettings,
    legacy_toggle_migrated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceDiscussion {
    pub id: String,
    pub title: String,
    pub project_id: Option<String>,
    pub created_at: i64,
}

// Unlike Gemini and queued jobs, an RPC-only call has no worker to drop
// its lease when cancelled. Keep those leases shared across RPC principals.
struct ActiveCall {
    module: Uuid,
    id: String,
    _lease: RunLease,
}

pub struct VoiceService {
    data_dir: PathBuf,
    store: Arc<AuditStore>,
    registry: Arc<RunRegistry>,
    calls: Mutex<BTreeMap<String, ActiveCall>>,
    queue: Arc<DiscussionQueueRunner>,
    speakers: SpeakerProfileStore,
}

impl VoiceService {
    pub fn new(
        data_dir: impl Into<PathBuf>,
        store: Arc<AuditStore>,
        dispatcher: Arc<dyn DiscussionDispatcher>,
    ) -> CoreResult<Self> {
        let data_dir = data_dir.into();
        store.with(|db| db.execute_batch(
            "CREATE TABLE IF NOT EXISTS voice_control_settings (id INTEGER PRIMARY KEY CHECK(id=1), state_json TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS voice_control_discussions (
                id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL, project_id TEXT, created_at INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS voice_control_discussions_owner ON voice_control_discussions(owner,created_at);",
        ).map_err(db_error))?;
        import_legacy_settings(&data_dir, &store)?;
        let registry = Arc::new(RunRegistry::default());
        let queue = DiscussionQueueRunner::new(registry.clone(), dispatcher);
        let speakers = SpeakerProfileStore::new(&data_dir);
        Ok(Self {
            data_dir,
            store,
            registry,
            calls: Mutex::default(),
            queue,
            speakers,
        })
    }

    pub(crate) async fn database<T: Send + 'static>(
        self: &Arc<Self>,
        work: impl FnOnce(&Self) -> CoreResult<T> + Send + 'static,
    ) -> CoreResult<T> {
        let service = self.clone();
        self.store.offload(move || work(&service)).await
    }

    pub fn queue(&self) -> &Arc<DiscussionQueueRunner> {
        &self.queue
    }
    pub fn registry(&self) -> &Arc<RunRegistry> {
        &self.registry
    }
    pub fn speakers(&self) -> &SpeakerProfileStore {
        &self.speakers
    }

    pub fn settings(&self) -> CoreResult<VoiceFeatureSettings> {
        self.store.with(|db| Ok(read_settings(db)?.settings))
    }

    pub fn update_settings(&self, patch: VoiceSettingsPatch) -> CoreResult<VoiceFeatureSettings> {
        self.change_settings(|state| patch.apply(state))
    }

    pub fn migrate_legacy_toggle(&self, enabled: bool) -> CoreResult<VoiceFeatureSettings> {
        self.change_settings(|state| {
            if !state.legacy_toggle_migrated {
                state.settings.realtime_voice_enabled = enabled;
                state.legacy_toggle_migrated = true;
            }
            Ok(())
        })
    }

    fn change_settings(
        &self,
        change: impl FnOnce(&mut StoredSettings) -> CoreResult<()>,
    ) -> CoreResult<VoiceFeatureSettings> {
        self.store.with(|db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db_error)?;
            let mut state = read_settings(&tx)?;
            change(&mut state)?;
            tx.execute(
                "INSERT INTO voice_control_settings VALUES (1,?) ON CONFLICT(id) DO UPDATE SET state_json=excluded.state_json",
                [encode_settings(&state)?],
            ).map_err(db_error)?;
            tx.commit().map_err(db_error)?;
            Ok(state.settings)
        })
    }

    pub fn create_discussion(
        &self,
        owner: &str,
        title: &str,
        project_id: Option<String>,
    ) -> CoreResult<VoiceDiscussion> {
        if !valid_id(owner)
            || title.chars().count() > 256
            || project_id.as_deref().is_some_and(|id| !valid_id(id))
        {
            return Err(CoreError::invalid_argument("Invalid voice discussion"));
        }
        let discussion = VoiceDiscussion {
            id: Uuid::new_v4().to_string(),
            title: title.trim().to_owned(),
            project_id,
            created_at: now_ms(),
        };
        self.store.with(|db| {
            db.execute(
                "INSERT INTO voice_control_discussions VALUES (?,?,?,?,?)",
                params![
                    discussion.id,
                    owner,
                    discussion.title,
                    discussion.project_id,
                    discussion.created_at
                ],
            )
            .map_err(db_error)?;
            Ok(())
        })?;
        Ok(discussion)
    }

    pub fn discussion(&self, owner: &str, id: &str) -> CoreResult<VoiceDiscussion> {
        self.store.with(|db| db.query_row(
            "SELECT id,title,project_id,created_at FROM voice_control_discussions WHERE id=? AND owner=?",
            params![id, owner], discussion_row,
        ).optional().map_err(db_error)?.ok_or_else(|| CoreError::not_found("Voice discussion not found")))
    }

    pub fn list_discussions(&self, owner: &str) -> CoreResult<Vec<VoiceDiscussion>> {
        self.store.with(|db| {
            let mut statement = db.prepare(
                "SELECT id,title,project_id,created_at FROM voice_control_discussions WHERE owner=? ORDER BY created_at DESC,rowid DESC LIMIT 500",
            ).map_err(db_error)?;
            statement.query_map([owner], discussion_row).map_err(db_error)?
                .collect::<Result<Vec<_>, _>>().map_err(db_error)
        })
    }

    pub fn begin_call(
        &self,
        owner: &str,
        discussion_id: &str,
        call_id: &str,
    ) -> CoreResult<RunLease> {
        self.validate_call(owner, discussion_id)?;
        self.registry
            .try_register(discussion_id, call_id, RunKind::Live)
    }

    pub(crate) fn validate_call(&self, owner: &str, discussion_id: &str) -> CoreResult<()> {
        self.discussion(owner, discussion_id)?;
        if !self.settings()?.realtime_voice_enabled {
            return Err(CoreError::forbidden("Realtime voice is disabled"));
        }
        Ok(())
    }

    fn calls(&self) -> MutexGuard<'_, BTreeMap<String, ActiveCall>> {
        self.calls
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub(crate) fn start_call(
        &self,
        module: Uuid,
        discussion_id: String,
        id: &str,
    ) -> CoreResult<()> {
        let mut calls = self.calls();
        let lease = self
            .registry
            .try_register(&discussion_id, id, RunKind::Live)?;
        calls.insert(
            discussion_id,
            ActiveCall {
                module,
                id: id.to_owned(),
                _lease: lease,
            },
        );
        Ok(())
    }

    pub(crate) fn end_calls(&self, module: Uuid, id: Option<&str>) -> bool {
        let mut calls = self.calls();
        let before = calls.len();
        calls.retain(|_, call| call.module != module || id.is_some_and(|id| call.id != id));
        before != calls.len()
    }

    pub(crate) fn cancel_discussion(&self, discussion_id: &str) -> bool {
        let mut calls = self.calls();
        let was_busy = self.registry.is_busy(discussion_id);
        self.registry.cancel_for(discussion_id);
        let cancelled = self.queue.cancel_discussion(discussion_id);
        calls.remove(discussion_id);
        cancelled || was_busy
    }

    pub(crate) fn cancel_all(&self) {
        let mut calls = self.calls();
        self.registry.cancel_all();
        calls.clear();
    }

    pub fn is_call_active(&self, discussion_id: &str) -> bool {
        self.registry.is_call_active(discussion_id)
    }
    pub fn character(&self) -> CoreResult<Option<CharacterPack>> {
        character_files(&self.data_dir).map(|pack| pack.map(|(pack, _)| pack))
    }

    pub fn character_asset(&self, name: &str) -> CoreResult<Vec<u8>> {
        let index = CHARACTER_ASSETS
            .iter()
            .position(|asset| asset.name == name)
            .ok_or_else(|| CoreError::not_found("Unknown voice character asset"))?;
        let (_, mut files) = character_files(&self.data_dir)?
            .ok_or_else(|| CoreError::not_found("Voice character is not installed"))?;
        let file = files.swap_remove(index);
        let asset = &CHARACTER_ASSETS[index];
        let before = file.metadata().map_err(io_error)?;
        if before.len() > asset.limit {
            return Err(CoreError::invalid_argument(
                "Voice character asset exceeds its size limit",
            ));
        }
        let mut buffer = Vec::with_capacity(before.len() as usize);
        (&file)
            .take(before.len() + 1)
            .read_to_end(&mut buffer)
            .map_err(io_error)?;
        let after = file.metadata().map_err(io_error)?;
        if before.len() != buffer.len() as u64
            || !same_file(&before, &after)
            || !buffer.starts_with(asset.signature)
        {
            return Err(CoreError::invalid_argument(
                "Voice character asset changed during read",
            ));
        }
        Ok(buffer)
    }
}

fn discussion_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<VoiceDiscussion> {
    Ok(VoiceDiscussion {
        id: row.get(0)?,
        title: row.get(1)?,
        project_id: row.get(2)?,
        created_at: row.get(3)?,
    })
}

fn import_legacy_settings(data_dir: &Path, store: &AuditStore) -> CoreResult<()> {
    let initialized: bool = store.with(|db| {
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM voice_control_settings WHERE id=1)",
            [],
            |row| row.get(0),
        )
        .map_err(db_error)
    })?;
    if initialized {
        return Ok(());
    }
    let Some(bytes) = bounded_file(&data_dir.join("voice-feature-settings.json"), 256_000)? else {
        return Ok(());
    };
    // The Electron store writes the version and migration marker next to the settings.
    let legacy: serde_json::Value = serde_json::from_slice(&bytes).unwrap_or_default();
    let mut state = StoredSettings {
        legacy_toggle_migrated: true,
        ..Default::default()
    };
    if legacy["version"] == 1 {
        if let Ok(patch) = serde_json::from_value::<VoiceSettingsPatch>(legacy.clone()) {
            let _ = patch.apply(&mut state);
        }
        state.legacy_toggle_migrated = legacy["legacyToggleMigrated"] != false;
    }
    store.with(|db| {
        db.execute(
            "INSERT OR IGNORE INTO voice_control_settings VALUES (1,?)",
            [encode_settings(&state)?],
        )
        .map_err(db_error)?;
        Ok(())
    })
}

fn read_settings(db: &rusqlite::Connection) -> CoreResult<StoredSettings> {
    db.query_row(
        "SELECT state_json FROM voice_control_settings WHERE id=1",
        [],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .map_err(db_error)?
    .map_or_else(
        || Ok(StoredSettings::default()),
        |raw| {
            serde_json::from_str(&raw).map_err(|_| {
                CoreError::new(ErrorCode::DatabaseError, "Invalid stored voice settings")
            })
        },
    )
}

fn encode_settings(settings: &StoredSettings) -> CoreResult<String> {
    serde_json::to_string(settings).map_err(|_| CoreError::internal("Cannot encode voice settings"))
}

pub(crate) fn valid_language(language: &str) -> bool {
    let mut parts = language.split('-');
    language.len() <= 35
        && parts.next().is_some_and(|part| {
            (2..=8).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_alphabetic())
        })
        && parts.all(|part| {
            (1..=8).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_alphanumeric())
        })
}

pub fn spoken_reply_instructions(language: &str) -> CoreResult<String> {
    if !valid_language(language) {
        return Err(CoreError::invalid_argument("Invalid voice language"));
    }
    Ok(format!(
        "Respond in {language}. Put a natural spoken summary in <spoken_reply>...</spoken_reply>. Start with the answer, preserve caveats and numbers, and put the complete answer and technical detail after the spoken section."
    ))
}

pub fn parse_spoken_reply(answer: &str) -> DiscussionReply {
    const OPEN: &str = "<spoken_reply>";
    const CLOSE: &str = "</spoken_reply>";
    let mut remainder = answer;
    let mut text = String::new();
    let mut speech = None;
    while let Some((before, after)) = remainder.split_once(OPEN) {
        text.push_str(before);
        let Some((spoken, rest)) = after.split_once(CLOSE) else {
            // The provider ended mid-section. Keep the body for the screen
            // without turning it into a short untagged speech fallback.
            text.push_str(after);
            return DiscussionReply {
                text: if text.trim().is_empty() {
                    speech.clone().unwrap_or_default()
                } else {
                    text.trim().to_owned()
                },
                speech,
            };
        };
        if speech.is_none() && !spoken.trim().is_empty() {
            speech = Some(spoken.trim().to_owned());
        }
        remainder = rest;
    }
    text.push_str(remainder);
    let text = text.replace(CLOSE, "").trim().to_owned();
    if text.is_empty() {
        return DiscussionReply {
            text: speech.clone().unwrap_or_default(),
            speech,
        };
    }
    if speech.is_none()
        && text.chars().count() <= 220
        && !text.contains(['\n', '`', '|', '#'])
        && !text.contains("://")
    {
        speech = Some(text.clone());
    }
    DiscussionReply { text, speech }
}

fn io_error(error: std::io::Error) -> CoreError {
    tracing::debug!(?error, "voice data file operation failed");
    CoreError::new(ErrorCode::IoError, "Voice data file operation failed")
}

fn open_read(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        #[cfg(target_os = "macos")]
        const NO_FOLLOW_NONBLOCK: i32 = 0x0000_0104;
        #[cfg(target_os = "linux")]
        const NO_FOLLOW_NONBLOCK: i32 = {
            let no_follow = if cfg!(any(
                target_arch = "aarch64",
                target_arch = "arm",
                target_arch = "powerpc",
                target_arch = "powerpc64"
            )) {
                0x8000
            } else {
                0x20000
            };
            let nonblock = if cfg!(any(target_arch = "mips", target_arch = "mips64")) {
                0x80
            } else if cfg!(any(target_arch = "sparc", target_arch = "sparc64")) {
                0x4000
            } else {
                0x800
            };
            no_follow | nonblock
        };
        options.custom_flags(NO_FOLLOW_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    options.open(path)
}

fn regular_file(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    metadata.is_file()
}

fn same_file(left: &fs::Metadata, right: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if left.dev() != right.dev() || left.ino() != right.ino() {
            return false;
        }
    }
    left.len() == right.len() && left.modified().ok() == right.modified().ok()
}

fn bounded_file(path: &Path, limit: u64) -> CoreResult<Option<Vec<u8>>> {
    let info = match fs::symlink_metadata(path) {
        Ok(info) => info,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io_error(error)),
    };
    if !regular_file(&info) || info.len() > limit {
        return Ok(None);
    }
    let file = open_read(path).map_err(io_error)?;
    let opened = file.metadata().map_err(io_error)?;
    if !regular_file(&opened) || !same_file(&info, &opened) {
        return Ok(None);
    }
    let mut buffer = Vec::with_capacity(info.len() as usize);
    (&file)
        .take(limit + 1)
        .read_to_end(&mut buffer)
        .map_err(io_error)?;
    if buffer.len() as u64 != info.len() || !same_file(&opened, &file.metadata().map_err(io_error)?)
    {
        return Ok(None);
    }
    Ok(Some(buffer))
}

struct AssetSpec {
    name: &'static str,
    limit: u64,
    signature: &'static [u8],
}

const MIB: u64 = 1024 * 1024;
const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";
const WEBM: &[u8] = b"\x1a\x45\xdf\xa3";
const CHARACTER_ASSETS: &[AssetSpec] = &[
    AssetSpec {
        name: "poster.png",
        limit: 4 * MIB,
        signature: PNG,
    },
    AssetSpec {
        name: "idle.webm",
        limit: 8 * MIB,
        signature: WEBM,
    },
    AssetSpec {
        name: "listening.webm",
        limit: 8 * MIB,
        signature: WEBM,
    },
    AssetSpec {
        name: "thinking.webm",
        limit: 8 * MIB,
        signature: WEBM,
    },
    AssetSpec {
        name: "speaking.webm",
        limit: 8 * MIB,
        signature: WEBM,
    },
];

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CharacterAsset {
    pub name: &'static str,
    pub mime_type: &'static str,
    pub size: u64,
}

#[derive(Debug, Serialize)]
pub struct CharacterPack {
    pub id: &'static str,
    pub label: &'static str,
    pub poster: CharacterAsset,
    pub clips: BTreeMap<&'static str, CharacterAsset>,
}

fn character_files(data_dir: &Path) -> CoreResult<Option<(CharacterPack, Vec<File>)>> {
    let root = data_dir.join("voice-character");
    let invalid = || CoreError::invalid_argument("Invalid or incomplete voice character pack");
    let root_info = match fs::symlink_metadata(&root) {
        Ok(info) => info,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io_error(error)),
    };
    let canonical = fs::canonicalize(data_dir)
        .map_err(io_error)?
        .join("voice-character");
    let check_root = || -> CoreResult<()> {
        let info = fs::symlink_metadata(&root).map_err(io_error)?;
        if !info.is_dir()
            || !same_file(&root_info, &info)
            || fs::canonicalize(&root).map_err(io_error)? != canonical
        {
            return Err(invalid());
        }
        Ok(())
    };
    check_root()?;
    let mut files = Vec::with_capacity(CHARACTER_ASSETS.len());
    let mut assets = Vec::with_capacity(CHARACTER_ASSETS.len());
    let mut total = 0;
    for asset in CHARACTER_ASSETS {
        check_root()?;
        let path = root.join(asset.name);
        let info = fs::symlink_metadata(&path).map_err(|_| invalid())?;
        if !regular_file(&info)
            || info.len() > asset.limit
            || fs::canonicalize(&path).map_err(io_error)? != canonical.join(asset.name)
        {
            return Err(invalid());
        }
        let mut file = open_read(&path).map_err(io_error)?;
        let opened = file.metadata().map_err(io_error)?;
        if !regular_file(&opened) || !same_file(&info, &opened) {
            return Err(invalid());
        }
        let mut signature = [0; 8];
        let header = &mut signature[..asset.signature.len()];
        if file.read_exact(header).is_err() || header != asset.signature {
            return Err(invalid());
        }
        use std::io::Seek;
        file.rewind().map_err(io_error)?;
        let size = opened.len();
        total += size;
        if total > 30 * MIB {
            return Err(invalid());
        }
        files.push(file);
        assets.push(CharacterAsset {
            name: asset.name,
            mime_type: if asset.signature == PNG {
                "image/png"
            } else {
                "video/webm"
            },
            size,
        });
    }
    check_root()?;
    let mut assets = assets.into_iter();
    let pack = CharacterPack {
        id: "codexgf-local",
        label: "CodexGF",
        poster: assets.next().expect("poster is first"),
        clips: assets
            .map(|asset| (asset.name.trim_end_matches(".webm"), asset))
            .collect(),
    };
    Ok(Some((pack, files)))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeakerStatus {
    pub available: bool,
    pub enrolled: bool,
    pub enabled: bool,
    pub enrolling: bool,
    pub samples: u8,
    pub required_samples: u8,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpeakerControl {
    Enable,
    Disable,
    Delete,
}

#[derive(Serialize, Deserialize)]
struct Profile {
    #[serde(default = "profile_version")]
    version: u8,
    #[serde(default = "enabled")]
    enabled: bool,
    embedding: Vec<f64>,
}

fn profile_version() -> u8 {
    1
}
fn enabled() -> bool {
    true
}

pub struct SpeakerProfileStore {
    profile_path: PathBuf,
    model_path: PathBuf,
    lock: Mutex<()>,
}

impl SpeakerProfileStore {
    pub fn new(data_dir: &Path) -> Self {
        let root = data_dir.join("local-voice");
        Self::with_paths(
            std::env::var_os("MOSHI_SPEAKER_PROFILE")
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| root.join("speaker-data/profile.json")),
            std::env::var_os("MOSHI_SPEAKER_MODEL")
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| root.join("models/wespeaker_zh_cnceleb_resnet34.onnx")),
        )
    }

    pub fn with_paths(profile_path: PathBuf, model_path: PathBuf) -> Self {
        Self {
            profile_path,
            model_path,
            lock: Mutex::new(()),
        }
    }

    fn profile(&self) -> CoreResult<Option<Profile>> {
        Ok(bounded_file(&self.profile_path, 64 * 1024)?
            .and_then(|bytes| serde_json::from_slice::<Profile>(&bytes).ok())
            .filter(|profile| {
                profile.version == 1
                    && (64..=4096).contains(&profile.embedding.len())
                    && profile.embedding.iter().all(|v| v.is_finite())
            }))
    }

    pub fn status(&self) -> CoreResult<SpeakerStatus> {
        let profile = self.profile()?;
        Ok(SpeakerStatus {
            available: self.model_path.is_file(),
            enrolled: profile.is_some(),
            enabled: profile.is_some_and(|p| p.enabled),
            enrolling: false,
            samples: 0,
            required_samples: 3,
        })
    }

    pub fn control(&self, action: SpeakerControl) -> CoreResult<SpeakerStatus> {
        let _guard = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if matches!(action, SpeakerControl::Delete) {
            match fs::remove_file(&self.profile_path) {
                Ok(()) => (),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
                Err(error) => return Err(io_error(error)),
            }
        } else {
            let mut profile = self
                .profile()?
                .ok_or_else(|| CoreError::not_found("Enroll a speaker profile first"))?;
            profile.enabled = matches!(action, SpeakerControl::Enable);
            let data = serde_json::to_vec(&profile)
                .map_err(|_| CoreError::internal("Cannot encode speaker profile"))?;
            let temp = self
                .profile_path
                .with_file_name(format!(".profile-{}.tmp", Uuid::new_v4()));
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut output = options.open(&temp).map_err(io_error)?;
            let written = output.write_all(&data).and_then(|()| output.sync_all());
            drop(output);
            let result = written.and_then(|()| fs::rename(&temp, &self.profile_path));
            if result.is_err() {
                let _ = fs::remove_file(&temp);
            }
            result.map_err(io_error)?;
        }
        self.status()
    }
}
