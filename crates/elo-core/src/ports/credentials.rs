use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

use elo_core_net::credentials::SecretEncryption;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};

pub(super) struct ProfileEncryption {
    #[cfg(unix)]
    key_file: std::path::PathBuf,
}

impl ProfileEncryption {
    pub(super) fn new(_profile: &Path) -> Self {
        Self {
            #[cfg(unix)]
            key_file: _profile.join(".elo-credential-encryption/key"),
        }
    }
}

#[cfg(unix)]
impl ProfileEncryption {
    fn crypt(&self, input: &str, encrypt: bool) -> CoreResult<String> {
        use std::fmt::Write as _;
        use std::fs::{DirBuilder, File, OpenOptions};
        use std::io::Read;
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};

        let directory = self.key_file.parent().expect("credential key has a parent");
        if encrypt {
            DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(directory)
                .map_err(encryption_error)?;
        }
        let mut key = OpenOptions::new()
            .read(true)
            .write(encrypt)
            .create(encrypt)
            .mode(0o600)
            .open(&self.key_file)
            .map_err(encryption_error)?;
        if encrypt {
            key.lock()
        } else {
            key.lock_shared()
        }
        .map_err(encryption_error)?;
        let metadata = key.metadata().map_err(encryption_error)?;
        if !metadata.is_file() || metadata.permissions().mode() & 0o077 != 0 {
            return Err(CoreError::forbidden(
                "Credential key must be a private file",
            ));
        }
        if metadata.len() == 0 && encrypt {
            let mut random = [0; 32];
            File::open("/dev/urandom")
                .and_then(|mut source| source.read_exact(&mut random))
                .map_err(encryption_error)?;
            let mut passphrase = String::with_capacity(64);
            for byte in random {
                write!(passphrase, "{byte:02x}").expect("write to String");
            }
            key.write_all(passphrase.as_bytes())
                .and_then(|()| key.sync_all())
                .map_err(encryption_error)?;
        } else if metadata.len() != 64 {
            return Err(CoreError::new(
                ErrorCode::IoError,
                "Invalid credential key file",
            ));
        }
        drop(key);
        let mut gpg = Command::new("gpg");
        gpg.arg("--homedir").arg(directory);
        gpg.args([
            "--no-options",
            "--batch",
            "--no-tty",
            "--pinentry-mode",
            "loopback",
            "--no-symkey-cache",
            "--passphrase-file",
        ])
        .arg(&self.key_file)
        .args(["--output", "-"]);
        if encrypt {
            gpg.args(["--armor", "--cipher-algo", "AES256", "--symmetric"]);
        } else {
            gpg.arg("--decrypt");
        }
        exchange(&mut gpg, input)
    }
}

#[cfg(windows)]
impl ProfileEncryption {
    fn crypt(&self, input: &str, encrypt: bool) -> CoreResult<String> {
        let operation = if encrypt {
            "[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($inputBytes.ToArray(), $null, 'CurrentUser')))"
        } else {
            "$bytes = [Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String([Text.Encoding]::UTF8.GetString($inputBytes.ToArray())), $null, 'CurrentUser'); [Console]::OpenStandardOutput().Write($bytes, 0, $bytes.Length)"
        };
        let script = format!(
            "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Security; $inputBytes = New-Object IO.MemoryStream; [Console]::OpenStandardInput().CopyTo($inputBytes); {operation}"
        );
        exchange(
            Command::new("powershell.exe").args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                &script,
            ]),
            input,
        )
    }
}

impl SecretEncryption for ProfileEncryption {
    fn encrypt(&self, secret: &str) -> CoreResult<String> {
        self.crypt(secret, true)
    }

    fn decrypt(&self, ciphertext: &str) -> CoreResult<String> {
        self.crypt(ciphertext, false)
    }
}

fn exchange(command: &mut Command, input: &str) -> CoreResult<String> {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(encryption_error)?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    let (written, output) = std::thread::scope(|scope| {
        let writer = scope.spawn(move || stdin.write_all(input.as_bytes()));
        let output = child.wait_with_output();
        (
            writer.join().expect("credential input writer panicked"),
            output,
        )
    });
    let output = output.map_err(encryption_error)?;
    written.map_err(encryption_error)?;
    if !output.status.success() {
        return Err(CoreError::new(
            ErrorCode::IoError,
            "Platform credential encryption failed",
        ));
    }
    String::from_utf8(output.stdout)
        .map_err(|_| CoreError::new(ErrorCode::IoError, "Invalid credential encryption output"))
}

fn encryption_error(error: std::io::Error) -> CoreError {
    crate::io_error(error)
}
