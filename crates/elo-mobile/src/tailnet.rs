//! Opt-in Tailscale HTTPS identity. The caller supplies this identity to its
//! TLS listener and advertises the SHA-256 digest of the leaf DER certificate.
use std::ffi::OsStr;
use std::io;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

const MAX_PEM: u64 = 256 * 1024;
const TIMEOUT: Duration = Duration::from_secs(15);

pub struct TrustedTailnetCertificate {
    pub public_host: String,
    pub certificate_pem: Vec<u8>,
    pub private_key_pem: Vec<u8>,
    pub fingerprint: String,
}

#[derive(Debug, thiserror::Error)]
pub enum CertificateError {
    #[error("invalid Tailscale HTTPS hostname")]
    Hostname,
    #[error("invalid, untrusted, or expiring Tailscale certificate")]
    Certificate,
    #[error("unsafe Tailscale HTTPS private key")]
    PrivateKey,
    #[error("the Tailscale certificate helper is unavailable")]
    Helper,
    #[error(transparent)]
    Io(#[from] io::Error),
}

fn valid_hostname(host: &str) -> bool {
    let parts: Vec<_> = host.split('.').collect();
    parts.len() == 4
        && parts[2..] == ["ts", "net"]
        && parts[..2].iter().all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        })
}

async fn pem_file(path: &Path, private: bool) -> Result<Vec<u8>, CertificateError> {
    let metadata = tokio::fs::symlink_metadata(path).await?;
    if !metadata.is_file() || metadata.len() > MAX_PEM {
        return Err(if private {
            CertificateError::PrivateKey
        } else {
            CertificateError::Certificate
        });
    }
    #[cfg(unix)]
    if private {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o077 != 0 {
            return Err(CertificateError::PrivateKey);
        }
    }
    let mut data = Vec::new();
    tokio::fs::File::open(path)
        .await?
        .take(MAX_PEM + 1)
        .read_to_end(&mut data)
        .await?;
    if data.len() as u64 > MAX_PEM {
        return Err(CertificateError::Certificate);
    }
    Ok(data)
}

/// Loads the desktop opt-in files. OpenSSL verifies the chain using its local
/// trust store and validates the certificate at both the current time and the
/// 24-hour expiry margin. The OpenSSL path is deployment-configurable.
pub async fn load_trusted_tailnet_certificate(
    directory: &Path,
    openssl: &Path,
    now_ms: i64,
) -> Result<Option<TrustedTailnetCertificate>, CertificateError> {
    let host_path = directory.join("trusted-hostname.txt");
    let mut raw_host = String::new();
    match tokio::fs::File::open(&host_path).await {
        Ok(file) => {
            file.take(256).read_to_string(&mut raw_host).await?;
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    }
    let host = raw_host.trim();
    if raw_host.len() >= 256 || !valid_hostname(host) {
        return Err(CertificateError::Hostname);
    }
    let cert_path = directory.join("trusted-server-cert.pem");
    let key_path = directory.join("trusted-server-key.pem");
    let (certificate_pem, private_key_pem) =
        tokio::try_join!(pem_file(&cert_path, false), pem_file(&key_path, true))?;
    let inspection = run(openssl, ["x509", "-noout", "-text"], Some(&certificate_pem)).await?;
    let info = String::from_utf8_lossy(&inspection);
    let san = info
        .lines()
        .skip_while(|line| !line.contains("X509v3 Subject Alternative Name:"))
        .nth(1)
        .unwrap_or_default();
    let expected = format!("DNS:{host}");
    let field = |name: &str| info.lines().find_map(|line| line.trim().strip_prefix(name));
    if !san.split(',').any(|entry| entry.trim() == expected)
        || field("Issuer:") == field("Subject:")
    {
        return Err(CertificateError::Certificate);
    }
    let (certificate_key, private_key) = tokio::try_join!(
        run(
            openssl,
            ["x509", "-pubkey", "-noout"],
            Some(&certificate_pem)
        ),
        run(
            openssl,
            ["pkey", "-pubout", "-passin", "pass:"],
            Some(&private_key_pem)
        ),
    )?;
    if certificate_key != private_key {
        return Err(CertificateError::PrivateKey);
    }

    for seconds in [now_ms / 1000, now_ms / 1000 + 86_400] {
        let seconds = seconds.to_string();
        let arguments: [&OsStr; 8] = [
            "verify".as_ref(),
            "-purpose".as_ref(),
            "sslserver".as_ref(),
            "-attime".as_ref(),
            seconds.as_ref(),
            "-untrusted".as_ref(),
            cert_path.as_os_str(),
            cert_path.as_os_str(),
        ];
        run(openssl, arguments, None).await?;
    }
    let der = run(openssl, ["x509", "-outform", "DER"], Some(&certificate_pem)).await?;
    Ok(Some(TrustedTailnetCertificate {
        public_host: host.to_owned(),
        certificate_pem,
        private_key_pem,
        fingerprint: hex::encode(Sha256::digest(der)),
    }))
}

async fn run(
    executable: &Path,
    args: impl IntoIterator<Item = impl AsRef<OsStr>>,
    input: Option<&[u8]>,
) -> Result<Vec<u8>, CertificateError> {
    tokio::time::timeout(TIMEOUT, async {
        let mut child = Command::new(executable)
            .args(args)
            .kill_on_drop(true)
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| CertificateError::Helper)?;
        let mut stdout = child
            .stdout
            .take()
            .ok_or(CertificateError::Helper)?
            .take(MAX_PEM + 1);
        let mut data = Vec::new();
        let transfer = async {
            if let Some(input) = input {
                child
                    .stdin
                    .take()
                    .ok_or(CertificateError::Helper)?
                    .write_all(input)
                    .await?;
            }
            Ok::<_, CertificateError>(())
        };
        tokio::try_join!(transfer, async {
            stdout
                .read_to_end(&mut data)
                .await
                .map_err(CertificateError::from)
        })?;
        if data.len() as u64 > MAX_PEM || !child.wait().await?.success() {
            return Err(CertificateError::Certificate);
        }
        Ok(data)
    })
    .await
    .map_err(|_| CertificateError::Helper)?
}
