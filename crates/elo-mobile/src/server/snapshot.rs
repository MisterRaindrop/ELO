//! Conditional snapshots. Content validators are independent of response order.
use std::collections::VecDeque;

use axum::body::Bytes;
use tokio::sync::OnceCell;

use super::*;

const MAX_JSON_BYTES: usize = 16 * 1024 * 1024;
const MAX_SNAPSHOTS: usize = 8;

#[derive(Default)]
pub(super) struct SnapshotCache(VecDeque<Arc<EncodedSnapshot>>);

struct EncodedSnapshot {
    device_id: String,
    etag: String,
    revision: u64,
    json: Bytes,
    gzip: OnceCell<Option<Bytes>>,
}

impl SnapshotCache {
    pub(super) fn invalidate(&mut self, device: Option<&str>) {
        self.0
            .retain(|item| device.is_some_and(|id| id != item.device_id));
    }

    fn insert(&mut self, snapshot: Arc<EncodedSnapshot>) {
        if snapshot.json.len() > MAX_JSON_BYTES {
            return;
        }
        self.invalidate(Some(&snapshot.device_id));
        self.0.push_back(snapshot);
        // Compressed entries are kept only if smaller than their JSON.
        while self.0.len() > MAX_SNAPSHOTS
            || self.0.iter().map(|item| item.json.len()).sum::<usize>() > MAX_JSON_BYTES
        {
            self.0.pop_front();
        }
    }
}

impl EncodedSnapshot {
    async fn response(&self, headers: &HeaderMap) -> Response {
        let compressed = if self.json.len() >= 1024 && accepts_encoding(headers, "gzip") {
            self.gzip
                .get_or_init(|| async {
                    let json = self.json.clone();
                    tokio::task::spawn_blocking(move || {
                        gzip(&json)
                            .ok()
                            .filter(|data| data.len() < json.len())
                            .map(Bytes::from)
                    })
                    .await
                    .unwrap_or_default()
                })
                .await
                .clone()
        } else {
            None
        };
        let gzipped = compressed.is_some();
        let bytes = compressed.unwrap_or_else(|| self.json.clone());
        with_etag(json_bytes(bytes, gzipped), &self.etag)
    }
}

fn matches(headers: &HeaderMap, etag: &str) -> bool {
    headers
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|tag| tag.trim().trim_start_matches("W/") == etag.trim_start_matches("W/"))
}

fn validator(seed: &Sha256, value: &[u8]) -> String {
    // A weak validator covers the same content with a different sync stamp
    // or transfer encoding. The seed partitions devices, scopes and transports.
    let digest = seed.clone().chain_update(value).finalize();
    format!("W/\"{}\"", hex::encode(&digest[..16]))
}

pub(super) async fn snapshot(
    State(state): State<MobileServer>,
    Extension(auth): Extension<Authorized>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let device = &auth.device;
    state.require_active(device).await?;
    let seed = Sha256::new().chain_update(
        serde_json::to_vec(&(
            &state.0.instance_id,
            &device.id,
            &device.scope,
            state.host_native(),
            state.terminal_only(),
        ))
        .expect("serializing device scope"),
    );
    let version = state.0.handlers.workspace_version().await?;
    if let Some(version) = version {
        let etag = validator(&seed, &version);
        if matches(&headers, &etag) {
            state.require_active(device).await?;
            return Ok(with_etag(StatusCode::NOT_MODIFIED.into_response(), &etag));
        }
        let current = state.0.revision.load(Ordering::Relaxed);
        let cached = state
            .0
            .snapshots
            .lock()
            .unwrap()
            .0
            .iter()
            .find(|entry| entry.etag == etag && entry.revision == current)
            .cloned();
        if let Some(cached) = cached {
            let response = cached.response(&headers).await;
            state.require_active(device).await?;
            return Ok(response);
        }
    }

    let mut body = state.snapshot_value(device, false).await?;
    // Do not associate a snapshot spanning concurrent changes with either
    // version. Unversioned adapters also use the actual serialized content.
    let stable = match version {
        Some(before) if state.0.handlers.workspace_version().await? == version => Some(before),
        _ => None,
    };
    let inner = state.0.clone();
    let device_id = device.id.clone();
    let snapshot = tokio::task::spawn_blocking(move || {
        body.as_object_mut()
            .expect("snapshot object")
            .remove("sync");
        let mut json = serde_json::to_vec(&body).expect("serializing snapshot");
        let etag = validator(
            &seed,
            stable.as_ref().map_or(json.as_slice(), |v| v.as_slice()),
        );
        // Encode the potentially large workspace just once. Attach the small
        // ordering stamp separately so it cannot affect the content validator.
        let revision = inner.revision.fetch_add(1, Ordering::Relaxed) + 1;
        json.pop();
        json.extend_from_slice(b",\"sync\":");
        serde_json::to_writer(
            &mut json,
            &SyncStamp {
                instance_id: inner.instance_id.clone(),
                revision,
            },
        )
        .expect("serializing sync stamp");
        json.push(b'}');
        Arc::new(EncodedSnapshot {
            device_id,
            etag,
            revision,
            json: json.into(),
            gzip: OnceCell::new(),
        })
    })
    .await
    .map_err(|_| CoreError::internal("snapshot encoding failed"))?;
    if matches(&headers, &snapshot.etag) {
        state.require_active(device).await?;
        return Ok(with_etag(
            StatusCode::NOT_MODIFIED.into_response(),
            &snapshot.etag,
        ));
    }
    let response = snapshot.response(&headers).await;
    state.require_active(device).await?;
    if stable.is_some() {
        state.0.snapshots.lock().unwrap().insert(snapshot);
    }
    Ok(response)
}
