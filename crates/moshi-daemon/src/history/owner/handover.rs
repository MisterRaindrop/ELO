//! A committed ticket is a write-ahead record for the owner changes. Its
//! terminal ids are canonical directory keys, never paths supplied by a peer.
use super::*;
use crate::protocol::TerminalIdentity;
use std::os::unix::fs::MetadataExt;

#[cfg(test)]
thread_local! {
    pub(crate) static FAIL_CLAIM: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

const RECORD_LIMIT: usize = 8 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
pub(crate) struct Transaction {
    pub source: Claimant,
    pub target: Claimant,
    pub terminals: Vec<TerminalIdentity>,
}

impl Transaction {
    pub fn stage(&self, path: &Path) -> io::Result<()> {
        let record = serde_json::to_vec(self)?;
        if record.len() > RECORD_LIMIT || !exclusive(path, &record)? {
            return Err(io::Error::other("cannot stage handover transaction"));
        }
        Ok(())
    }

    fn validate(&self) -> bool {
        let mut ids = std::collections::HashSet::new();
        self.source.valid()
            && self.target.valid()
            && !self.source.same(&self.target)
            && self.terminals.len() <= 4096
            && self.terminals.iter().all(|t| {
                crate::protocol::named_id(&t.id, true)
                    && ids.insert(&t.id)
                    && !t.lineage.lineage_id.is_empty()
                    && t.lineage.generation < 1 << 53
                    && (2..=i32::MAX as u32).contains(&t.pid)
            })
    }
}

// A publication may be retried after either atomic write. Reject unrelated
// owners and newer restore generations even on a retry.
pub(crate) fn publish(
    dir: &Path,
    source: &Claimant,
    next: &Meta,
) -> io::Result<Option<RestoreClaim>> {
    let identity = next
        .terminal_identity
        .as_ref()
        .ok_or_else(|| io::Error::other("missing terminal identity"))?;
    let target = claimant(next).ok_or_else(|| io::Error::other("missing terminal owner"))?;
    let disk = Meta::read(dir)?;
    if disk.terminal_identity != next.terminal_identity
        || disk.ended_at.is_some()
        || !claimant(&disk).is_some_and(|owner| owner.same(source) || owner.same(&target))
    {
        return Err(io::Error::other("terminal ownership changed"));
    }
    let claim = if identity.generation > 0 {
        let generation = identity.generation;
        let path = claim_path(dir, generation);
        let holder = parse_claim(&read_private(&path, CLAIM_LIMIT)?)
            .ok_or_else(|| io::Error::other("invalid restore claimant"))?;
        if highest_generation(dir)? != generation || (!holder.same(source) && !holder.same(&target))
        {
            return Err(io::Error::other("restore ownership changed"));
        }
        #[cfg(test)]
        if FAIL_CLAIM.with(|v| v.replace(false)) {
            return Err(io::Error::other("injected claim publication failure"));
        }
        if holder.same(source) {
            atomic(&path, &serde_json::to_vec(&target)?)?;
        }
        Some(RestoreClaim {
            dir: dir.into(),
            generation,
            claimant: target,
        })
    } else {
        None
    };
    next.write(dir)?;
    Ok(claim)
}

fn claimant(meta: &Meta) -> Option<Claimant> {
    Some(Claimant {
        pid: meta.owner_pid,
        nonce: meta.owner_nonce.clone(),
        started_at_ms: meta.owner_started_at_ms?,
    })
}

struct Transfer {
    lineage: Lineage,
    source: Claimant,
    target: Claimant,
}

#[derive(Default)]
pub(crate) struct Index {
    entries: std::collections::HashMap<String, Vec<Transfer>>,
    uncertain: std::collections::HashSet<String>,
}

impl Index {
    // One scan precedes the metadata reads. Invalid evidence never releases
    // an owner. Quarantine identifiable affected ids, not the whole history.
    pub fn load(runtime: &Path, history: Option<&Path>) -> io::Result<Self> {
        let mut index = Self::default();
        for entry in fs::read_dir(runtime)? {
            let path = entry?.path();
            let Some(name) = path
                .file_name()
                .and_then(|v| v.to_str())
                .and_then(|s| s.strip_prefix(".h"))
            else {
                continue;
            };
            let Some((key, suffix)) = name.split_once('.') else {
                continue;
            };
            if key.len() != 16
                || !key.bytes().all(|b| b.is_ascii_hexdigit())
                || !(suffix == "committed" || suffix == "pending" && history.is_some())
            {
                continue;
            }
            let bytes = match read_owned(&path, RECORD_LIMIT, 0o077) {
                Ok((bytes, metadata)) if metadata.nlink() == 1 => bytes,
                Ok(_) => {
                    eprintln!("unsafe handover record {}", path.display());
                    continue;
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => {
                    eprintln!("unreadable handover record {}: {e}", path.display());
                    continue;
                }
            };
            let Some(tx) = serde_json::from_slice::<Transaction>(&bytes)
                .ok()
                .filter(Transaction::validate)
            else {
                eprintln!("invalid handover record {}", path.display());
                if suffix == "committed" {
                    // Even a truncated record may identify affected directories.
                    // These hints can only veto a restore, never authorize one.
                    static ID: LazyLock<Regex> = LazyLock::new(|| {
                        Regex::new(r#""id"\s*:\s*"([A-Za-z0-9_.-]{1,64})""#).unwrap()
                    });
                    let raw = String::from_utf8_lossy(&bytes);
                    index
                        .uncertain
                        .extend(ID.captures_iter(&raw).map(|m| m[1].to_owned()));
                }
                continue;
            };
            if suffix == "pending" {
                if tx.source.dead(runtime) && tx.target.dead(runtime) {
                    let _ = fs::remove_file(path);
                }
                continue;
            }
            if let Some(history) = history
                && tx.source.dead(runtime)
                && tx
                    .terminals
                    .iter()
                    .all(|t| finished(history, t, &tx.source))
            {
                let _ = fs::remove_file(&path);
            }
            for terminal in tx.terminals {
                index
                    .entries
                    .entry(terminal.id)
                    .or_default()
                    .push(Transfer {
                        lineage: terminal.lineage,
                        source: tx.source.clone(),
                        target: tx.target.clone(),
                    });
            }
        }
        Ok(index)
    }

    fn chain(&self, dir: &Path, meta: &Meta, mut owner: Claimant) -> io::Result<Claimant> {
        let Some(id) = entry_id(dir) else {
            return Ok(owner);
        };
        let Some(entries) = self.entries.get(&id) else {
            return Ok(owner);
        };
        for _ in 0..=entries.len() {
            let mut next = entries.iter().filter(|t| {
                Some(&t.lineage) == meta.terminal_identity.as_ref() && t.source.same(&owner)
            });
            let Some(tx) = next.next() else {
                return Ok(owner);
            };
            if next.next().is_some() {
                return Err(io::Error::other("conflicting handover records"));
            }
            owner = tx.target.clone();
        }
        Err(io::Error::other("cyclic handover records"))
    }

    pub fn resolve(&self, dir: &Path) -> io::Result<Meta> {
        // Legacy metadata may not contain an owner start time. Its directory
        // is still affected by a damaged transaction naming that terminal.
        if entry_id(dir).is_some_and(|id| self.uncertain.contains(&id)) {
            return Err(io::Error::other("uncertain handover record"));
        }
        let mut meta = Meta::read(dir)?;
        if let Some(owner) = claimant(&meta) {
            let effective = self.chain(dir, &meta, owner)?;
            meta.owner_pid = effective.pid;
            meta.owner_nonce = effective.nonce;
            meta.owner_started_at_ms = Some(effective.started_at_ms);
        }
        Ok(meta)
    }

    pub fn claim_released(
        &self,
        dir: &Path,
        runtime: &Path,
        generation: u64,
        holder: &Claimant,
    ) -> io::Result<bool> {
        // A live restore claim can precede publication of meta.json.
        let meta = match self.resolve(dir) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(e),
        };
        if meta.terminal_identity.as_ref().map(|l| l.generation) != Some(generation) {
            return Ok(false);
        }
        // Both a pre-publication owner and an already renamed target must
        // resolve to the very same dead successor as the live claimant.
        let successor = self.chain(dir, &meta, holder.clone())?;
        Ok(!holder.same(&successor)
            && claimant(&meta).is_some_and(|c| c.same(&successor))
            && successor.dead(runtime))
    }
}

fn finished(history: &Path, terminal: &TerminalIdentity, source: &Claimant) -> bool {
    let Ok(dir) = session_dir(history, &terminal.id) else {
        return false;
    };
    // Metadata is replaced atomically. A clean exit removes the history
    // directory. An unreadable file or a non-directory is not such proof.
    match fs::symlink_metadata(&dir) {
        Err(e) => return e.kind() == io::ErrorKind::NotFound,
        Ok(entry) if !entry.is_dir() => return false,
        Ok(_) => {}
    }
    let meta = match Meta::read(&dir) {
        Ok(meta) => meta,
        Err(e) => return e.kind() == io::ErrorKind::NotFound,
    };
    // Meta::read validates any present lineage. Legacy metadata and invalid
    // claimants cannot prove either replacement or completed publication.
    let Some(identity) = meta.terminal_identity.as_ref() else {
        return false;
    };
    let Some(owner) = claimant(&meta).filter(Claimant::valid) else {
        return false;
    };
    if identity != &terminal.lineage {
        return true;
    }
    if owner.same(source) {
        return false;
    }
    let generation = terminal.lineage.generation;
    generation == 0
        || read_private(&claim_path(&dir, generation), CLAIM_LIMIT)
            .ok()
            .and_then(|b| parse_claim(&b))
            .is_some_and(|c| !c.same(source))
}
