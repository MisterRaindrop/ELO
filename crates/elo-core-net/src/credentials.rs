//! Credential references and storage backends shared with the desktop shell.

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use async_trait::async_trait;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::traits::CredentialStoreApi;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};

const REFERENCE_SCHEME: &str = "keychain://";
const REFERENCE_ENCODING: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');
const SECURITY_PATH: &str = "/usr/bin/security";
const SECURITY_LINE_LIMIT: usize = 4096;
const SECRET_FILE: &str = "encrypted-credentials.json";

#[derive(PartialEq, Eq, PartialOrd, Ord)]
pub struct CredentialReference {
    pub service: String,
    pub account: String,
}

pub fn parse_reference(reference: &str) -> CoreResult<CredentialReference> {
    let (service, account) = reference
        .strip_prefix(REFERENCE_SCHEME)
        .and_then(|parts| parts.split_once('/'))
        .ok_or_else(invalid_reference)?;
    Ok(CredentialReference {
        service: decode_reference_part(service)?,
        account: decode_reference_part(account)?,
    })
}

pub fn format_reference(service: &str, account: &str) -> CoreResult<String> {
    if invalid_part(service) || invalid_part(account) {
        return Err(invalid_reference());
    }
    let service = utf8_percent_encode(service, REFERENCE_ENCODING);
    let account = utf8_percent_encode(account, REFERENCE_ENCODING);
    Ok(format!("{REFERENCE_SCHEME}{service}/{account}"))
}

fn decode_reference_part(part: &str) -> CoreResult<String> {
    // decodeURIComponent rejects invalid escapes, which percent_decode_str leaves intact.
    if part
        .as_bytes()
        .split(|byte| *byte == b'%')
        .skip(1)
        .any(|suffix| {
            !suffix
                .get(..2)
                .is_some_and(|bytes| bytes.iter().all(u8::is_ascii_hexdigit))
        })
    {
        return Err(invalid_reference());
    }
    let decoded = percent_decode_str(part)
        .decode_utf8()
        .map_err(|_| invalid_reference())?;
    if invalid_part(&decoded) {
        return Err(invalid_reference());
    }
    Ok(decoded.into_owned())
}

fn invalid_reference() -> CoreError {
    CoreError::invalid_argument("Credential reference is invalid")
}

fn invalid_part(value: &str) -> bool {
    value.is_empty() || value.contains(['\0', '\r', '\n'])
}

fn validate_secret(secret: &str) -> CoreResult<()> {
    if invalid_part(secret) {
        return Err(CoreError::invalid_argument(
            "Credential must be non-empty and contain no NUL or line breaks",
        ));
    }
    Ok(())
}

pub struct SecurityCommandOutput {
    pub exit_code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

#[async_trait]
pub trait SecurityCommandExecutor: Send + Sync {
    async fn execute(
        &self,
        program: &str,
        args: &[&str],
        stdin: Option<&[u8]>,
    ) -> io::Result<SecurityCommandOutput>;
}

#[cfg(target_os = "macos")]
struct ProcessSecurityExecutor;

#[cfg(target_os = "macos")]
#[async_trait]
impl SecurityCommandExecutor for ProcessSecurityExecutor {
    async fn execute(
        &self,
        program: &str,
        args: &[&str],
        stdin: Option<&[u8]>,
    ) -> io::Result<SecurityCommandOutput> {
        use std::process::Stdio;
        use tokio::io::AsyncWriteExt;
        use tokio::process::Command;

        let mut child = Command::new(program)
            .args(args)
            .stdin(if stdin.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()?;
        let pipe = child.stdin.take();
        let (output, write_result) = tokio::join!(child.wait_with_output(), async {
            if let (Some(mut pipe), Some(input)) = (pipe, stdin) {
                pipe.write_all(input).await?;
            }
            Ok::<_, io::Error>(())
        });
        let output = output?;
        if output.status.success() {
            write_result?;
        }
        Ok(SecurityCommandOutput {
            exit_code: output.status.code(),
            stdout: output.stdout,
            stderr: output.stderr,
        })
    }
}

pub struct MacosSecurityCliStore {
    executor: Arc<dyn SecurityCommandExecutor>,
    timeout: Duration,
}

impl MacosSecurityCliStore {
    #[cfg(target_os = "macos")]
    pub fn new() -> Self {
        Self::with_executor(Arc::new(ProcessSecurityExecutor), Duration::from_secs(10))
    }

    pub fn with_executor(executor: Arc<dyn SecurityCommandExecutor>, timeout: Duration) -> Self {
        Self { executor, timeout }
    }

    async fn run(&self, args: &[&str], stdin: Option<&[u8]>) -> CoreResult<SecurityCommandOutput> {
        let timed_out = || {
            CoreError::retryable(
                ErrorCode::Timeout,
                "macOS Keychain credential command timed out",
            )
        };
        let output = tokio::time::timeout(
            self.timeout,
            self.executor.execute(SECURITY_PATH, args, stdin),
        )
        .await
        .map_err(|_| timed_out())?
        .map_err(|_| {
            CoreError::new(
                ErrorCode::IoError,
                "Unable to execute macOS Keychain command",
            )
        })?;
        if output.exit_code == Some(124) {
            return Err(timed_out());
        }
        Ok(output)
    }
}

#[cfg(target_os = "macos")]
impl Default for MacosSecurityCliStore {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl CredentialStoreApi for MacosSecurityCliStore {
    async fn get_secret(&self, reference: &str) -> CoreResult<Option<String>> {
        let CredentialReference { service, account } = parse_reference(reference)?;
        let mut args = [
            "find-generic-password",
            "-a",
            &account,
            "-s",
            &service,
            "-w",
        ];
        let output = self.run(&args, None).await?;
        match output.exit_code {
            Some(44) => return Ok(None),
            Some(0) => (),
            _ => return Err(keychain_read_error()),
        }
        let raw = String::from_utf8(output.stdout).map_err(|_| keychain_read_error())?;
        let raw = raw.trim_end_matches(['\r', '\n']);
        let hex = raw.strip_prefix("0x").unwrap_or(raw);
        if hex.is_empty()
            || !hex.len().is_multiple_of(2)
            || !hex.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Ok(Some(raw.to_owned()));
        }

        // `-w` uses bare hex for some values, so distinguish it from an actual hex password.
        // `-g` prints the underlying bytes as quoted text or 0xHEX with an optional preview.
        args[5] = "-g";
        let output = self.run(&args, None).await?;
        match output.exit_code {
            Some(0) => parse_security_password(&output.stderr).map(Some),
            Some(44) => Ok(None),
            _ => Err(keychain_read_error()),
        }
    }

    async fn set_secret(&self, reference: &str, secret: &str) -> CoreResult<()> {
        let CredentialReference { service, account } = parse_reference(reference)?;
        validate_secret(secret)?;
        let too_large =
            || CoreError::invalid_argument("Credential is too large for macOS Keychain CLI");
        // Each byte becomes two hex characters. Bound the inputs before allocating the line.
        if secret.len() >= SECURITY_LINE_LIMIT / 2
            || service.len() >= SECURITY_LINE_LIMIT
            || account.len() >= SECURITY_LINE_LIMIT
        {
            return Err(too_large());
        }
        let command = format!(
            "add-generic-password -U -a {} -s {} -X {}\n",
            quote_security_arg(&account),
            quote_security_arg(&service),
            hex::encode(secret)
        );
        if command.len() >= SECURITY_LINE_LIMIT {
            return Err(too_large());
        }
        let output = self.run(&["-i"], Some(command.as_bytes())).await?;
        if output.exit_code == Some(0) {
            Ok(())
        } else {
            Err(CoreError::new(
                ErrorCode::IoError,
                "Unable to save the credential in macOS Keychain",
            ))
        }
    }

    async fn delete_secret(&self, reference: &str) -> CoreResult<()> {
        let CredentialReference { service, account } = parse_reference(reference)?;
        let args = ["delete-generic-password", "-a", &account, "-s", &service];
        let output = self.run(&args, None).await?;
        match output.exit_code {
            Some(0 | 44) => Ok(()),
            _ => Err(CoreError::new(
                ErrorCode::IoError,
                "Unable to delete the credential from macOS Keychain",
            )),
        }
    }
}

fn quote_security_arg(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

fn keychain_read_error() -> CoreError {
    CoreError::new(
        ErrorCode::IoError,
        "Unable to read the credential from macOS Keychain",
    )
}

fn parse_security_password(stderr: &[u8]) -> CoreResult<String> {
    let stderr = std::str::from_utf8(stderr).map_err(|_| keychain_read_error())?;
    let value = stderr
        .lines()
        .find_map(|line| line.strip_prefix("password: "))
        .ok_or_else(keychain_read_error)?;
    if let Some(hex) = value.strip_prefix("0x") {
        let hex = hex
            .split_ascii_whitespace()
            .next()
            .ok_or_else(keychain_read_error)?;
        let bytes = hex::decode(hex).map_err(|_| keychain_read_error())?;
        return String::from_utf8(bytes).map_err(|_| keychain_read_error());
    }
    if let Some(quoted) = value
        .strip_prefix('"')
        .and_then(|value| value.strip_suffix('"'))
    {
        // Apple includes a hex representation whenever the preview would contain escapes.
        return Ok(quoted.to_owned());
    }
    if value.is_empty() {
        return Ok(String::new());
    }
    Err(keychain_read_error())
}

/// A host-provided cipher for encrypted entries. For Electron profile compatibility,
/// return and accept base64-encoded safeStorage ciphertext for the current OS user.
pub trait SecretEncryption: Send + Sync {
    fn encrypt(&self, secret: &str) -> CoreResult<String>;
    fn decrypt(&self, ciphertext: &str) -> CoreResult<String>;
}

/// Encrypted JSON storage for Windows and Linux profiles or migration imports.
/// The shell supplies the encryption backend and must coordinate writes during migration.
#[derive(Clone)]
pub struct FileSecretStore {
    path: PathBuf,
    encryption: Arc<dyn SecretEncryption>,
}

type FileEntries = BTreeMap<String, String>;

impl FileSecretStore {
    pub fn new(path: impl Into<PathBuf>, encryption: Arc<dyn SecretEncryption>) -> Self {
        Self {
            path: path.into(),
            encryption,
        }
    }

    pub fn for_profile(directory: impl AsRef<Path>, encryption: Arc<dyn SecretEncryption>) -> Self {
        Self::new(directory.as_ref().join(SECRET_FILE), encryption)
    }

    fn read_entries(&self) -> CoreResult<FileEntries> {
        match fs::read(&self.path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| {
                CoreError::new(
                    ErrorCode::ProtocolError,
                    "Invalid encrypted credential file",
                )
            }),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(FileEntries::new()),
            Err(_) => Err(file_error()),
        }
    }

    fn update_entries(&self, update: impl FnOnce(&mut FileEntries) -> bool) -> CoreResult<()> {
        let directory = self
            .path
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let mut mkdir = fs::DirBuilder::new();
        mkdir.recursive(true);
        let mut lock_options = OpenOptions::new();
        lock_options
            .create(true)
            .read(true)
            .write(true)
            .truncate(false);
        let mut temporary = tempfile::Builder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
            mkdir.mode(0o700);
            lock_options.mode(0o600);
            temporary.permissions(fs::Permissions::from_mode(0o600));
        }
        // Windows inherits the profile directory's ACL for both files.
        mkdir.create(directory).map_err(|_| file_error())?;
        let lock = lock_options
            .open(self.path.with_added_extension("lock"))
            .map_err(|_| file_error())?;
        lock.lock().map_err(|_| file_error())?;
        let mut entries = self.read_entries()?;
        if update(&mut entries) {
            let mut file = temporary
                .prefix(".credentials-")
                .tempfile_in(directory)
                .map_err(|_| file_error())?;
            serde_json::to_writer(file.as_file_mut(), &entries).map_err(|_| file_error())?;
            file.as_file().sync_all().map_err(|_| file_error())?;
            file.persist(&self.path).map_err(|_| file_error())?;
            #[cfg(unix)]
            fs::File::open(directory)
                .and_then(|dir| dir.sync_all())
                .map_err(|_| file_error())?;
        }
        Ok(())
    }
}

#[async_trait]
impl CredentialStoreApi for FileSecretStore {
    async fn get_secret(&self, reference: &str) -> CoreResult<Option<String>> {
        let key = file_key(reference)?;
        let store = self.clone();
        tokio::task::spawn_blocking(move || {
            let entries = store.read_entries()?;
            entries
                .get(&key)
                .map(|value| store.encryption.decrypt(value).map_err(cipher_error))
                .transpose()
        })
        .await
        .map_err(|_| file_error())?
    }

    async fn set_secret(&self, reference: &str, secret: &str) -> CoreResult<()> {
        let key = file_key(reference)?;
        validate_secret(secret)?;
        let secret = secret.to_owned();
        let store = self.clone();
        tokio::task::spawn_blocking(move || {
            let ciphertext = store.encryption.encrypt(&secret).map_err(cipher_error)?;
            store.update_entries(|entries| {
                entries.insert(key, ciphertext);
                true
            })
        })
        .await
        .map_err(|_| file_error())?
    }

    async fn delete_secret(&self, reference: &str) -> CoreResult<()> {
        let key = file_key(reference)?;
        let store = self.clone();
        tokio::task::spawn_blocking(move || {
            if !store.read_entries()?.contains_key(&key) {
                return Ok(());
            }
            store.update_entries(|entries| entries.remove(&key).is_some())
        })
        .await
        .map_err(|_| file_error())?
    }
}

fn file_key(reference: &str) -> CoreResult<String> {
    let CredentialReference { service, account } = parse_reference(reference)?;
    serde_json::to_string(&[service, account]).map_err(|_| file_error())
}

fn file_error() -> CoreError {
    CoreError::new(
        ErrorCode::IoError,
        "Unable to access the encrypted credential file",
    )
}

fn cipher_error(error: CoreError) -> CoreError {
    CoreError {
        message: "Unable to use the credential encryption provider".into(),
        ..error
    }
}

#[derive(Default)]
pub struct InMemorySecretStore {
    entries: RwLock<BTreeMap<CredentialReference, String>>,
}

impl InMemorySecretStore {
    pub fn new() -> Self {
        Self::default()
    }
}

#[async_trait]
impl CredentialStoreApi for InMemorySecretStore {
    async fn get_secret(&self, reference: &str) -> CoreResult<Option<String>> {
        let reference = parse_reference(reference)?;
        let entries = self.entries.read().map_err(|_| memory_error())?;
        Ok(entries.get(&reference).cloned())
    }

    async fn set_secret(&self, reference: &str, secret: &str) -> CoreResult<()> {
        let reference = parse_reference(reference)?;
        validate_secret(secret)?;
        let mut entries = self.entries.write().map_err(|_| memory_error())?;
        entries.insert(reference, secret.to_owned());
        Ok(())
    }

    async fn delete_secret(&self, reference: &str) -> CoreResult<()> {
        let reference = parse_reference(reference)?;
        let mut entries = self.entries.write().map_err(|_| memory_error())?;
        entries.remove(&reference);
        Ok(())
    }
}

fn memory_error() -> CoreError {
    CoreError::internal("In-memory credential store lock is poisoned")
}
