use super::{Error, Result};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::io;

pub const MAX_WRITE: usize = 256 * 1024;
pub const MAX_SECRET_BYTES: usize = 64 * 1024;

#[derive(Deserialize)]
pub struct Create {
    pub executable: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    #[serde(alias = "requestId")]
    pub request_id: String,
    #[serde(default)]
    pub env: Option<BTreeMap<String, String>>,
    #[serde(alias = "askpassSecret")]
    pub askpass_secret: Option<String>,
}

impl Create {
    pub fn parse(payload: &Value) -> Result<Self> {
        // Do not report serde's invalid-value messages, which may quote a secret.
        let create =
            Self::deserialize(payload).map_err(|_| invalid("Invalid ephemeral_create payload"))?;
        if !(1..=128).contains(&create.request_id.len())
            || create.cwd.is_empty()
            || create.executable.is_empty()
            || create.cwd.contains('\0')
            || create.executable.contains('\0')
            || create.args.iter().any(|arg| arg.contains('\0'))
            || create.env.as_ref().is_some_and(|env| {
                env.iter().any(|(name, value)| {
                    !super::private_askpass_env(name)
                        && (name.is_empty() || name.contains(['=', '\0']) || value.contains('\0'))
                })
            })
        {
            return Err(invalid("Invalid ephemeral_create launch parameters"));
        }
        dimensions(create.cols, create.rows)?;
        if create
            .askpass_secret
            .as_ref()
            .is_some_and(|secret| secret.len() > MAX_SECRET_BYTES)
        {
            return Err(invalid("Askpass secret exceeds the maximum size"));
        }
        Ok(create)
    }
}

#[derive(Clone, Serialize)]
#[serde(tag = "status")]
pub enum Spawn {
    Spawned {
        id: String,
        pid: u32,
    },
    SpawnFailedNotStarted {
        reason: &'static str,
        os_code: Option<i32>,
    },
}

impl Spawn {
    pub fn failed(reason: &'static str, error: io::Error) -> Self {
        Self::SpawnFailedNotStarted {
            reason,
            os_code: error.raw_os_error(),
        }
    }
}

#[derive(Deserialize)]
pub struct Resize {
    pub cols: u16,
    pub rows: u16,
}

pub fn resize(payload: &Value) -> Result<Resize> {
    let size =
        Resize::deserialize(payload).map_err(|_| invalid("Invalid ephemeral_resize dimensions"))?;
    dimensions(size.cols, size.rows)?;
    Ok(size)
}

fn dimensions(cols: u16, rows: u16) -> Result<()> {
    if !(1..=32767).contains(&cols) || !(1..=32767).contains(&rows) {
        return Err(invalid("PTY dimensions must be between 1 and 32767"));
    }
    Ok(())
}

pub fn input(payload: &Value) -> Result<Vec<u8>> {
    let data = payload["data"]
        .as_str()
        .ok_or_else(|| invalid("Expected ephemeral write data"))?;
    let encoding = payload
        .get("encoding")
        .map(|value| {
            value
                .as_str()
                .ok_or_else(|| invalid("Invalid terminal input encoding"))
        })
        .transpose()?
        .unwrap_or("utf8");
    let bytes = match encoding {
        "utf8" => {
            if data.len() > MAX_WRITE {
                return Err(write_too_large());
            }
            data.as_bytes().to_vec()
        }
        "base64" => {
            if data.len() > MAX_WRITE.div_ceil(3) * 4 {
                return Err(write_too_large());
            }
            STANDARD
                .decode(data)
                .map_err(|_| invalid("Invalid base64 terminal input"))?
        }
        _ => return Err(invalid("Invalid terminal input encoding")),
    };
    if bytes.len() > MAX_WRITE {
        return Err(write_too_large());
    }
    Ok(bytes)
}

fn write_too_large() -> Error {
    Error::coded("Ephemeral write exceeds 256 KiB", "EMSGSIZE")
}

fn invalid(message: &'static str) -> Error {
    Error::coded(message, "EINVAL")
}
