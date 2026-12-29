use super::*;
use crate::atomic_file::write_atomic_async;

const TRANSFER_HISTORY_VERSION: u16 = 2;
const LEGACY_TRANSFER_HISTORY_VERSION: u16 = 1;
const TRANSFER_HISTORY_STOPPED_ERROR: &str = "程序已关闭，传输已停止";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedTransferHistorySnapshot {
    version: u16,
    saved_at: String,
    transfers: Vec<PersistedTransferRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedTransferRecord {
    #[serde(flatten)]
    info: TransferInfo,
    #[serde(default)]
    overwrite: bool,
    #[serde(default)]
    accelerated: bool,
    #[serde(default)]
    staging_path: String,
    #[serde(default)]
    confirmed_prefix: u64,
    #[serde(default = "default_worker_parts")]
    worker_parts: u64,
}

fn default_worker_parts() -> u64 {
    1
}

impl RemoteRuntime {
    pub fn with_transfer_history_path(path: PathBuf) -> Self {
        Self {
            transfer_history_path: Arc::new(RwLock::new(Some(path))),
            ..Self::default()
        }
    }

    pub async fn load_transfer_history(&self) -> AppResult<()> {
        self.ensure_transfer_history_loaded().await
    }

    pub async fn transfer_history_snapshot(&self) -> AppResult<TransferHistorySnapshot> {
        self.ensure_transfer_history_loaded().await?;
        Ok(self.transfer_history_snapshot_from_memory().await)
    }

    pub async fn clear_finished_transfer_history(&self) -> AppResult<TransferHistorySnapshot> {
        self.ensure_transfer_history_loaded().await?;
        let removed = {
            let mut transfers = self.transfers.write().await;
            let ids = transfers
                .iter()
                .filter(|(_, record)| {
                    !matches!(
                        record.info.status,
                        TaskStatus::Queued | TaskStatus::Running | TaskStatus::Paused
                    )
                })
                .map(|(id, _)| id.clone())
                .collect::<Vec<_>>();
            ids.into_iter()
                .filter_map(|id| transfers.remove(&id).map(|record| (id, record)))
                .collect::<Vec<_>>()
        };
        for (id, record) in removed {
            self.cleanup_transfer_record_staging(&record).await;
            crate::errors::forget_resource_label(&id);
        }
        self.persist_transfer_history().await
    }

    pub(super) async fn persist_transfer_history(&self) -> AppResult<TransferHistorySnapshot> {
        let mut written = self.transfer_history_written.lock().await;
        self.write_transfer_history(&mut written).await
    }

    async fn write_transfer_history(
        &self,
        written: &mut u64,
    ) -> AppResult<TransferHistorySnapshot> {
        // Only requests made before reading this snapshot are covered by the write.
        let requested = self.transfer_history_requested.load(Ordering::Acquire);
        let (snapshot, persisted) = self.transfer_history_views_from_memory().await;
        if let Some(path) = self.transfer_history_path.read().await.clone() {
            let bytes = serde_json::to_vec_pretty(&persisted)?;
            write_atomic_async(&path, &bytes).await?;
        }
        *written = requested;
        Ok(snapshot)
    }

    pub(super) async fn persist_transfer_history_best_effort(&self, context: &str) {
        let request = self
            .transfer_history_requested
            .fetch_add(1, Ordering::AcqRel)
            + 1;
        let mut written = self.transfer_history_written.lock().await;
        if *written >= request {
            return;
        }
        if let Err(error) = self.write_transfer_history(&mut written).await {
            eprintln!("[helm] failed to persist transfer history after {context}: {error}");
        }
    }

    async fn ensure_transfer_history_loaded(&self) -> AppResult<()> {
        if self.transfer_history_loaded.load(Ordering::Relaxed) {
            return Ok(());
        }
        let _guard = self.transfer_history_load_lock.lock().await;
        if self.transfer_history_loaded.load(Ordering::Relaxed) {
            return Ok(());
        }

        let Some(path) = self.transfer_history_path.read().await.clone() else {
            self.transfer_history_loaded.store(true, Ordering::Relaxed);
            return Ok(());
        };
        let bytes = match tokio::fs::read(&path).await {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                self.transfer_history_loaded.store(true, Ordering::Relaxed);
                return Ok(());
            }
            Err(error) => return Err(AppError::Io(error.to_string())),
        };
        let snapshot: PersistedTransferHistorySnapshot = match serde_json::from_slice(&bytes) {
            Ok(snapshot) => snapshot,
            Err(error) => {
                quarantine_invalid_transfer_history(&path, &error).await;
                self.transfer_history_loaded.store(true, Ordering::Relaxed);
                return Ok(());
            }
        };
        if snapshot.version != TRANSFER_HISTORY_VERSION
            && snapshot.version != LEGACY_TRANSFER_HISTORY_VERSION
        {
            self.transfer_history_loaded.store(true, Ordering::Relaxed);
            return Ok(());
        }
        let mut transfers = self.transfers.write().await;
        for persisted in snapshot.transfers {
            // An interrupted worker may have preallocated or written out-of-order ranges.
            let confirmed_prefix = match persisted.info.status {
                TaskStatus::Failed | TaskStatus::Canceled => persisted.confirmed_prefix,
                _ => 0,
            };
            let info = normalize_loaded_transfer(persisted.info);
            let request = request_from_transfer(&info, persisted.overwrite, persisted.accelerated);
            transfers
                .entry(info.transfer_id.clone())
                .or_insert_with(|| TransferRecord {
                    info,
                    request,
                    staging_path: persisted.staging_path,
                    confirmed_prefix,
                    worker_parts: persisted.worker_parts.max(1),
                    cleanup_sftp: None,
                    cancel: Arc::new(AtomicBool::new(false)),
                    paused: Arc::new(AtomicBool::new(false)),
                    control_notify: Arc::new(Notify::new()),
                    started: false,
                    committing: false,
                    handle: None,
                });
        }
        self.transfer_history_loaded.store(true, Ordering::Relaxed);
        Ok(())
    }

    async fn transfer_history_snapshot_from_memory(&self) -> TransferHistorySnapshot {
        self.transfer_history_views_from_memory().await.0
    }

    async fn transfer_history_views_from_memory(
        &self,
    ) -> (TransferHistorySnapshot, PersistedTransferHistorySnapshot) {
        let transfers = self.transfers.read().await;
        let mut active = Vec::new();
        let mut finished = Vec::new();
        for record in transfers.values() {
            if matches!(
                record.info.status,
                TaskStatus::Queued | TaskStatus::Running | TaskStatus::Paused
            ) {
                active.push(record);
            } else {
                finished.push(record);
            }
        }
        let sort_records = |list: &mut Vec<&TransferRecord>| {
            list.sort_by(|left, right| {
                transfer_timestamp(&right.info)
                    .cmp(transfer_timestamp(&left.info))
                    .then_with(|| right.info.transfer_id.cmp(&left.info.transfer_id))
            });
        };
        sort_records(&mut active);
        sort_records(&mut finished);
        // 活跃任务（排队/传输中/已暂停）始终全量保留，仅对已结束历史做上限裁剪。
        finished.truncate(MAX_TRANSFER_HISTORY);
        let mut records = Vec::with_capacity(active.len() + finished.len());
        records.extend(active);
        records.extend(finished);
        let saved_at = now();
        let infos = records
            .iter()
            .map(|record| record.info.clone())
            .collect::<Vec<_>>();
        let persisted = records
            .into_iter()
            .map(|record| PersistedTransferRecord {
                info: record.info.clone(),
                overwrite: record.request.overwrite,
                accelerated: record.request.accelerated,
                staging_path: record.staging_path.clone(),
                confirmed_prefix: record.confirmed_prefix,
                worker_parts: record.worker_parts.max(1),
            })
            .collect::<Vec<_>>();
        (
            TransferHistorySnapshot {
                version: TRANSFER_HISTORY_VERSION,
                saved_at: saved_at.clone(),
                transfers: infos,
            },
            PersistedTransferHistorySnapshot {
                version: TRANSFER_HISTORY_VERSION,
                saved_at,
                transfers: persisted,
            },
        )
    }
}

async fn quarantine_invalid_transfer_history(path: &Path, error: &serde_json::Error) {
    let file_name = path
        .file_stem()
        .and_then(|name| name.to_str())
        .unwrap_or("transfer-history");
    let quarantine_path =
        path.with_file_name(format!("{file_name}.corrupt-{}.json", Uuid::new_v4()));
    match tokio::fs::rename(path, &quarantine_path).await {
        Ok(()) => eprintln!(
            "[helm] invalid transfer history moved to {}: {error}",
            quarantine_path.display()
        ),
        Err(rename_error) => eprintln!(
            "[helm] invalid transfer history ignored; failed to quarantine {}: {rename_error}; parse error: {error}",
            path.display()
        ),
    }
}

fn normalize_loaded_transfer(mut info: TransferInfo) -> TransferInfo {
    if matches!(
        info.status,
        TaskStatus::Queued | TaskStatus::Running | TaskStatus::Paused
    ) {
        info.status = TaskStatus::Canceled;
        info.speed_kbps = 0.0;
        info.error = Some(TRANSFER_HISTORY_STOPPED_ERROR.to_string());
        info.updated_at = now();
    } else if matches!(info.status, TaskStatus::Completed) {
        info.speed_kbps = 0.0;
    }
    info
}

fn request_from_transfer(
    info: &TransferInfo,
    overwrite: bool,
    accelerated: bool,
) -> TransferRequest {
    TransferRequest {
        sftp_id: info.sftp_id.clone(),
        direction: info.direction.clone(),
        local_path: info.local_path.clone(),
        remote_path: info.remote_path.clone(),
        overwrite,
        accelerated,
        resume_bytes: 0,
    }
}

fn transfer_timestamp(info: &TransferInfo) -> &str {
    if info.updated_at.is_empty() {
        &info.created_at
    } else {
        &info.updated_at
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use tempfile::tempdir;

    use super::*;

    fn transfer(id: usize, status: TaskStatus) -> TransferInfo {
        TransferInfo {
            transfer_id: format!("transfer-{id}"),
            session_id: "session-1".to_string(),
            sftp_id: "sftp-1".to_string(),
            direction: TransferDirection::Upload,
            local_path: format!("C:/tmp/{id}.txt"),
            remote_path: format!("/tmp/{id}.txt"),
            status,
            bytes_done: 0,
            bytes_total: 100,
            speed_kbps: 12.0,
            error: None,
            created_at: format!("2026-01-01T00:00:{id:03}Z"),
            updated_at: format!("2026-01-01T00:00:{id:03}Z"),
        }
    }

    fn test_record(info: TransferInfo) -> TransferRecord {
        TransferRecord {
            request: request_from_transfer(&info, true, false),
            info,
            staging_path: String::new(),
            confirmed_prefix: 0,
            worker_parts: 1,
            cleanup_sftp: None,
            cancel: Arc::new(AtomicBool::new(false)),
            paused: Arc::new(AtomicBool::new(false)),
            control_notify: Arc::new(Notify::new()),
            started: false,
            committing: false,
            handle: None,
        }
    }

    #[test]
    fn cancel_and_commit_are_mutually_exclusive() {
        use crate::remote::runtime_transfer::accepts_transfer_activity;
        let mut canceled = test_record(transfer(1, TaskStatus::Running));
        canceled.request_cancel("取消").unwrap();
        assert!(canceled.try_begin_commit().is_err());
        assert!(!accepts_transfer_activity(&canceled.info.status));

        let mut committing = test_record(transfer(2, TaskStatus::Paused));
        assert!(!committing.try_begin_commit().unwrap());
        committing.info.status = TaskStatus::Running;
        assert!(committing.try_begin_commit().unwrap());
        assert!(committing.request_cancel("取消").is_err());
        assert!(!committing.cancel.load(Ordering::Relaxed));
        assert_eq!(committing.info.status, TaskStatus::Running);
        assert!(accepts_transfer_activity(&committing.info.status));
    }

    #[test]
    fn normalize_loaded_transfer_cancels_active_records() {
        let info = normalize_loaded_transfer(transfer(1, TaskStatus::Running));
        assert_eq!(info.status, TaskStatus::Canceled);
        assert_eq!(info.speed_kbps, 0.0);
        assert_eq!(info.error.as_deref(), Some(TRANSFER_HISTORY_STOPPED_ERROR));
    }

    #[tokio::test]
    async fn transfer_history_snapshot_keeps_latest_100() {
        let runtime = RemoteRuntime::default();
        {
            let mut records = runtime.transfers.write().await;
            for id in 0..105 {
                let info = transfer(id, TaskStatus::Completed);
                records.insert(info.transfer_id.clone(), test_record(info));
            }
        }
        let snapshot = runtime.transfer_history_snapshot_from_memory().await;
        assert_eq!(snapshot.transfers.len(), 100);
        assert_eq!(snapshot.transfers[0].transfer_id, "transfer-104");
    }

    #[tokio::test]
    async fn queued_history_requests_share_only_successful_writes() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("history.json");
        let runtime = RemoteRuntime::with_transfer_history_path(path.clone());
        let guard = runtime.transfer_history_written.lock().await;
        let first = runtime.persist_transfer_history_best_effort("first");
        let second = runtime.persist_transfer_history_best_effort("second");
        tokio::pin!(first, second);
        assert!(futures_util::poll!(&mut first).is_pending());
        runtime.transfers.write().await.insert(
            "transfer-1".into(),
            test_record(transfer(1, TaskStatus::Completed)),
        );
        assert!(futures_util::poll!(&mut second).is_pending());
        drop(guard);
        first.await;
        let saved = fs::read(&path).unwrap();
        let data: PersistedTransferHistorySnapshot = serde_json::from_slice(&saved).unwrap();
        assert_eq!(data.transfers.len(), 1);
        fs::remove_file(&path).unwrap();
        second.await;
        assert_eq!(*runtime.transfer_history_written.lock().await, 2);
        assert!(!path.exists());
        fs::create_dir(&path).unwrap();
        runtime.persist_transfer_history_best_effort("failed").await;
        assert_eq!(*runtime.transfer_history_written.lock().await, 2);
        fs::remove_dir(&path).unwrap();
        runtime.persist_transfer_history_best_effort("retry").await;
        assert_eq!(*runtime.transfer_history_written.lock().await, 4);
        assert!(path.is_file());
    }

    #[tokio::test]
    async fn concurrent_history_writes_leave_valid_latest_json() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("transfer-history.json");
        let runtime = RemoteRuntime::with_transfer_history_path(path.clone());
        runtime
            .transfer_history_loaded
            .store(true, Ordering::Relaxed);
        {
            let mut records = runtime.transfers.write().await;
            for id in 0..20 {
                let info = transfer(id, TaskStatus::Completed);
                records.insert(info.transfer_id.clone(), test_record(info));
            }
        }

        let mut writes = Vec::new();
        for _ in 0..8 {
            let runtime = runtime.clone();
            writes.push(tokio::spawn(async move {
                runtime.persist_transfer_history().await.unwrap();
            }));
        }
        for write in writes {
            write.await.unwrap();
        }

        let bytes = tokio::fs::read(path).await.unwrap();
        let snapshot: PersistedTransferHistorySnapshot = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(snapshot.transfers.len(), 20);
        assert_eq!(snapshot.transfers[0].info.transfer_id, "transfer-19");
    }

    #[tokio::test]
    async fn persisted_history_restores_transfer_policy_and_staging_path() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("transfer-history.json");
        let runtime = RemoteRuntime::with_transfer_history_path(path.clone());
        runtime
            .transfer_history_loaded
            .store(true, Ordering::Relaxed);
        let info = transfer(1, TaskStatus::Failed);
        runtime.transfers.write().await.insert(
            info.transfer_id.clone(),
            TransferRecord {
                request: request_from_transfer(&info, false, true),
                info,
                staging_path: "/tmp/.helm-resume.part".to_string(),
                confirmed_prefix: 27,
                worker_parts: 4,
                cleanup_sftp: None,
                cancel: Arc::new(AtomicBool::new(false)),
                paused: Arc::new(AtomicBool::new(false)),
                control_notify: Arc::new(Notify::new()),
                started: false,
                committing: false,
                handle: None,
            },
        );
        runtime.persist_transfer_history().await.unwrap();

        let restored = RemoteRuntime::with_transfer_history_path(path);
        restored.load_transfer_history().await.unwrap();
        let records = restored.transfers.read().await;
        let record = records.get("transfer-1").unwrap();

        assert!(!record.request.overwrite);
        assert!(record.request.accelerated);
        assert_eq!(record.staging_path, "/tmp/.helm-resume.part");
        assert_eq!(record.worker_parts, 4);
        assert_eq!(record.confirmed_prefix, 27);
    }

    #[tokio::test]
    async fn legacy_history_still_loads_with_compatible_defaults() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("transfer-history.json");
        let legacy = TransferHistorySnapshot {
            version: LEGACY_TRANSFER_HISTORY_VERSION,
            saved_at: now(),
            transfers: vec![transfer(1, TaskStatus::Failed)],
        };
        tokio::fs::write(&path, serde_json::to_vec_pretty(&legacy).unwrap())
            .await
            .unwrap();

        let runtime = RemoteRuntime::with_transfer_history_path(path);
        runtime.load_transfer_history().await.unwrap();
        let records = runtime.transfers.read().await;
        let record = records.get("transfer-1").unwrap();

        assert!(!record.request.overwrite);
        assert_eq!(record.confirmed_prefix, 0);
        assert!(!record.request.accelerated);
        assert!(record.staging_path.is_empty());
        assert_eq!(record.worker_parts, 1);
    }

    #[tokio::test]
    async fn interrupted_parallel_transfer_never_trusts_persisted_size_or_progress() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("transfer-history.json");
        let mut info = transfer(1, TaskStatus::Running);
        info.bytes_done = info.bytes_total;
        let mut record = serde_json::to_value(info).unwrap();
        record["workerParts"] = serde_json::json!(4);
        record["confirmedPrefix"] = serde_json::json!(100);
        record["stagingPath"] = serde_json::json!("preallocated.part");
        let snapshot = serde_json::json!({
            "version": TRANSFER_HISTORY_VERSION, "savedAt": now(), "transfers": [record]
        });
        tokio::fs::write(&path, serde_json::to_vec(&snapshot).unwrap())
            .await
            .unwrap();
        let runtime = RemoteRuntime::with_transfer_history_path(path);
        runtime.load_transfer_history().await.unwrap();
        let records = runtime.transfers.read().await;
        let restored = records.get("transfer-1").unwrap();
        assert_eq!(restored.info.status, TaskStatus::Canceled);
        assert_eq!(restored.confirmed_prefix, 0);
    }

    #[tokio::test]
    async fn invalid_history_is_quarantined_and_does_not_block_startup() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("transfer-history.json");
        tokio::fs::write(&path, b"{not-json").await.unwrap();
        let runtime = RemoteRuntime::with_transfer_history_path(path.clone());

        runtime.load_transfer_history().await.unwrap();

        assert!(runtime
            .transfer_history_snapshot()
            .await
            .unwrap()
            .transfers
            .is_empty());
        assert!(!path.exists());
        let quarantined = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().contains(".corrupt-"))
            .count();
        assert_eq!(quarantined, 1);
    }
}
