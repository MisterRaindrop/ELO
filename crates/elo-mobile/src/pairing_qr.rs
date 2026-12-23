use std::io;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};

const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
const MAX_PNG: u64 = 1_000_000;

/// Renders the invitation with the configured QR helper. Match the packaged
/// desktop helper contract: UTF-8 via stdin and PNG via stdout.
pub async fn render_pairing_png(helper: &Path, invitation: &str) -> io::Result<Vec<u8>> {
    if !invitation.starts_with("moshi://pair?")
        || invitation.len() > 8_192
        || invitation.chars().any(char::is_control)
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid mobile invitation",
        ));
    }
    tokio::time::timeout(Duration::from_secs(10), async {
        let mut child = tokio::process::Command::new(helper)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| io::Error::other("QR helper stdin unavailable"))?;
        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("QR helper stdout unavailable"))?
            .take(MAX_PNG + 1);
        let mut png = Vec::new();
        tokio::try_join!(
            async {
                stdin.write_all(invitation.as_bytes()).await?;
                drop(stdin);
                Ok(())
            },
            stdout.read_to_end(&mut png)
        )?;
        if png.len() as u64 > MAX_PNG
            || !png.starts_with(PNG_SIGNATURE)
            || !child.wait().await?.success()
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "QR helper returned invalid PNG",
            ));
        }
        Ok(png)
    })
    .await
    .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "QR helper timed out"))?
}
