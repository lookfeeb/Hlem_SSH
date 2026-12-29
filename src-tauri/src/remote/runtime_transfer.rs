use super::transfer::ensure_transfer_not_canceled;
use super::*;
use tokio::sync::OwnedSemaphorePermit;

struct RetrySource<'a> {
    id: &'a str,
    session_id: String,
    staging_path: String,
}

impl TransferRecord {
    fn ensure_interruptible(&self) -> AppResult<()> {
        if self.committing {
            return Err(AppError::InvalidInput(
                "正在替换目标文件，无法暂停或取消，请等待传输结果".to_string(),
            ));
        }
        Ok(())
    }

    // The caller holds the same write lock as pause and cancel. Never hold it over I/O.
    pub(super) fn try_begin_commit(&mut self) -> AppResult<bool> {
        ensure_transfer_not_canceled(&self.cancel)?;
        self.ensure_interruptible()?;
        match self.info.status {
            TaskStatus::Paused => Ok(false),
            TaskStatus::Running => {
                self.committing = true;
                Ok(true)
            }
            _ => Err(AppError::Remote("传输已停止，无法替换目标文件".to_string())),
        }
    }

    pub(super) fn request_cancel(&mut self, reason: &str) -> AppResult<()> {
        self.ensure_interruptible()?;
        self.cancel.store(true, Ordering::Relaxed);
        self.control_notify.notify_waiters();
        self.info.status = TaskStatus::Canceled;
        self.info.speed_kbps = 0.0;
        self.info.error = Some(reason.to_string());
        self.info.updated_at = now();
        Ok(())
    }
}

impl RemoteRuntime {
    pub async fn transfer_upload(
        &self,
        app: &AppHandle,
        options: TransferUploadOptions,
    ) -> AppResult<TransferInfo> {
        self.start_transfer(
            app,
            TransferRequest {
                sftp_id: options.sftp_id,
                direction: TransferDirection::Upload,
                local_path: options.local_path,
                remote_path: options.remote_path,
                overwrite: options.overwrite,
                accelerated: options.accelerated,
                resume_bytes: 0,
            },
            None,
        )
        .await
    }

    pub async fn transfer_download(
        &self,
        app: &AppHandle,
        sftp_id: String,
        remote_path: String,
        local_path: String,
        overwrite: bool,
    ) -> AppResult<TransferInfo> {
        self.start_transfer(
            app,
            TransferRequest {
                sftp_id,
                direction: TransferDirection::Download,
                local_path,
                remote_path,
                overwrite,
                accelerated: false,
                resume_bytes: 0,
            },
            None,
        )
        .await
    }

    pub async fn transfer_cancel(&self, app: &AppHandle, transfer_id: &str) -> AppResult<()> {
        self.cancel_transfer_in_place(app, transfer_id, "传输已取消")
            .await?;
        self.prune_transfer_history().await;
        self.persist_transfer_history_best_effort("cancel transfer")
            .await;
        Ok(())
    }

    pub async fn transfer_pause(
        &self,
        app: &AppHandle,
        transfer_id: &str,
    ) -> AppResult<TransferInfo> {
        let mut transfers = self.transfers.write().await;
        let record = transfers
            .get_mut(transfer_id)
            .ok_or_else(|| AppError::missing_transfer(transfer_id))?;
        if !matches!(record.info.status, TaskStatus::Queued | TaskStatus::Running) {
            return Ok(record.info.clone());
        }
        record.ensure_interruptible()?;
        record.paused.store(true, Ordering::Relaxed);
        record.control_notify.notify_waiters();
        record.info.status = TaskStatus::Paused;
        record.info.speed_kbps = 0.0;
        record.info.updated_at = now();
        let info = record.info.clone();
        events::emit(app, events::TRANSFER_PROGRESS, info.clone());
        drop(transfers);
        self.persist_transfer_history_best_effort("pause transfer")
            .await;
        Ok(info)
    }

    pub async fn transfer_resume(
        &self,
        app: &AppHandle,
        transfer_id: &str,
    ) -> AppResult<TransferInfo> {
        let mut transfers = self.transfers.write().await;
        let record = transfers
            .get_mut(transfer_id)
            .ok_or_else(|| AppError::missing_transfer(transfer_id))?;
        if !matches!(record.info.status, TaskStatus::Paused) {
            return Ok(record.info.clone());
        }
        record.paused.store(false, Ordering::Relaxed);
        record.control_notify.notify_waiters();
        record.info.status = if record.started {
            TaskStatus::Running
        } else {
            TaskStatus::Queued
        };
        record.info.updated_at = now();
        let info = record.info.clone();
        events::emit(app, events::TRANSFER_PROGRESS, info.clone());
        drop(transfers);
        self.persist_transfer_history_best_effort("resume transfer")
            .await;
        Ok(info)
    }

    pub async fn transfer_remove(
        &self,
        _app: &AppHandle,
        transfer_id: &str,
    ) -> AppResult<TransferHistorySnapshot> {
        let record = {
            let mut transfers = self.transfers.write().await;
            match transfers.get(transfer_id) {
                Some(record) if !is_removable_transfer_state(&record.info.status) => {
                    return Err(AppError::InvalidInput(
                        "运行中的传输请先停止，再删除记录".to_string(),
                    ));
                }
                Some(_) => transfers.remove(transfer_id),
                None => None,
            }
        };
        if let Some(record) = record {
            self.cleanup_transfer_record_staging(&record).await;
            crate::errors::forget_resource_label(transfer_id);
        }
        self.persist_transfer_history().await
    }

    pub async fn transfer_retry(
        &self,
        app: &AppHandle,
        transfer_id: &str,
        sftp_id: Option<String>,
        overwrite_confirmed: bool,
    ) -> AppResult<TransferInfo> {
        let (request, session_id, staging_path) = {
            let transfers = self.transfers.read().await;
            let record = transfers
                .get(transfer_id)
                .ok_or_else(|| AppError::missing_transfer(transfer_id))?;
            if !is_retryable_transfer_state(&record.info.status) {
                return Err(AppError::InvalidInput(
                    "只有失败或已取消的传输可以重试".to_string(),
                ));
            }
            let request = retry_request(
                &record.request,
                sftp_id,
                overwrite_confirmed,
                record.confirmed_prefix,
            );
            (
                request,
                record.info.session_id.clone(),
                record.staging_path.clone(),
            )
        };
        self.start_transfer(
            app,
            request,
            Some(RetrySource {
                id: transfer_id,
                session_id,
                staging_path,
            }),
        )
        .await
    }

    pub(super) async fn confirm_transfer_prefix(&self, id: &str, bytes: u64) {
        if let Some(record) = self.transfers.write().await.get_mut(id) {
            if bytes <= record.info.bytes_total {
                record.confirmed_prefix = bytes;
            }
        }
    }

    pub(super) async fn cancel_transfer_in_place(
        &self,
        app: &AppHandle,
        transfer_id: &str,
        reason: &str,
    ) -> AppResult<TransferInfo> {
        let (info, handle, direction, staging_path, worker_parts, cleanup_sftp) = {
            let mut transfers = self.transfers.write().await;
            let record = transfers
                .get_mut(transfer_id)
                .ok_or_else(|| AppError::missing_transfer(transfer_id))?;
            if !accepts_transfer_activity(&record.info.status) {
                return Ok(record.info.clone());
            }
            record.request_cancel(reason)?;
            (
                record.info.clone(),
                record.handle.take(),
                record.request.direction.clone(),
                record.staging_path.clone(),
                record.worker_parts,
                record.cleanup_sftp.clone(),
            )
        };
        let forced_abort = cancel_and_join_transfer_task(handle, transfer_id).await;
        if forced_abort && worker_parts > 1 {
            cleanup_transfer_staging(&direction, &staging_path, cleanup_sftp.as_deref()).await;
        }
        events::emit(app, events::TRANSFER_FAILED, info.clone());
        Ok(info)
    }

    async fn start_transfer(
        &self,
        app: &AppHandle,
        mut request: TransferRequest,
        retry: Option<RetrySource<'_>>,
    ) -> AppResult<TransferInfo> {
        let lifecycle_guard = self.lifecycle_gate.read().await;
        request.remote_path = normalize_remote_path(&request.remote_path);
        let sftp_record = self.sftp_record(&request.sftp_id).await?;
        let connection = self.connection(&sftp_record.info.connection_id).await?;
        let sftp = sftp_record.session.clone();
        let cleanup_sftp = match request.direction {
            TransferDirection::Upload => Some(sftp.clone()),
            TransferDirection::Download => None,
        };
        let session_id = connection.info.session_id;
        if let Some(old) = &retry {
            validate_retry_session(&old.session_id, &session_id)?;
        }
        ensure_transfer_overwrite(&sftp, &request).await?;
        let source = transfer_source_state(&sftp, &request).await?;
        let staging_path = transfer_staging_path(&request, &session_id, &source);
        if retry
            .as_ref()
            .is_none_or(|old| old.staging_path != staging_path)
        {
            request.resume_bytes = 0;
        }
        let worker_parts = transfer_worker_parts(&request, source.bytes_total);
        // Waiting for capacity must not hold the lifecycle read lock; otherwise
        // SFTP shutdown cannot acquire the write lock to cancel active work.
        drop(lifecycle_guard);
        if sftp_record.closed.load(Ordering::Acquire) {
            return Err(AppError::missing_sftp(&request.sftp_id));
        }
        let info = TransferInfo {
            transfer_id: Uuid::new_v4().to_string(),
            session_id,
            sftp_id: request.sftp_id.clone(),
            direction: request.direction.clone(),
            local_path: request.local_path.clone(),
            remote_path: request.remote_path.clone(),
            status: TaskStatus::Queued,
            bytes_done: 0,
            bytes_total: source.bytes_total,
            speed_kbps: 0.0,
            error: None,
            created_at: now(),
            updated_at: now(),
        };
        // Inherit the friendly session label from the parent SFTP session so "transfer not
        // found" logs show the session name instead of a UUID.
        if let Some(label) = crate::errors::resource_label(&info.sftp_id) {
            crate::errors::register_resource_label(&info.transfer_id, &label);
        }
        let cancel = Arc::new(AtomicBool::new(false));
        let paused = Arc::new(AtomicBool::new(false));
        let control_notify = Arc::new(Notify::new());
        let task_control_notify = control_notify.clone();
        let transfer_slots = sftp_record.transfer_slots.clone();
        let runtime = self.clone();
        let app_handle = app.clone();
        let task_info = info.clone();
        let task_request = request.clone();
        let task_source = source.clone();
        let task_staging_path = staging_path.clone();
        let task_cancel = cancel.clone();
        let task_paused = paused.clone();
        let (start_sender, start_receiver) = oneshot::channel::<()>();
        let task = tokio::spawn(async move {
            // The record and its JoinHandle must be visible before any progress or
            // completion event can be emitted. Tiny files can otherwise finish in
            // the gap between spawn() and insertion and remain queued forever.
            if start_receiver.await.is_err() {
                return;
            }
            let result = async {
                let permit = acquire_transfer_capacity(
                    transfer_slots.clone(),
                    worker_parts as u32,
                    &task_cancel,
                    &task_paused,
                    &task_control_notify,
                )
                .await?;
                run_transfer(
                    &runtime,
                    &app_handle,
                    task_info.clone(),
                    task_request,
                    task_source,
                    task_staging_path,
                    worker_parts,
                    transfer_slots,
                    permit,
                    task_cancel,
                    task_paused,
                    task_control_notify,
                )
                .await
            }
            .await;
            if let Err(error) = result {
                runtime
                    .mark_transfer_failed(&app_handle, &task_info.transfer_id, error.to_string())
                    .await;
            }
        });
        let mut record = TransferRecord {
            info: info.clone(),
            request,
            staging_path: staging_path.clone(),
            confirmed_prefix: 0,
            worker_parts,
            cleanup_sftp,
            cancel,
            paused,
            control_notify,
            started: false,
            committing: false,
            handle: Some(task),
        };
        let sftp_sessions = self.sftp_sessions.read().await;
        let sftp_live = sftp_sessions
            .get(&info.sftp_id)
            .map(|record| !record.closed.load(Ordering::Acquire))
            .unwrap_or(false);
        if !sftp_live {
            drop(sftp_sessions);
            record.cancel.store(true, Ordering::Release);
            abort_and_join_transfer_task(record.handle.take(), &info.transfer_id).await;
            crate::errors::forget_resource_label(&info.transfer_id);
            return Err(AppError::missing_sftp(&info.sftp_id));
        }
        let mut transfers = self.transfers.write().await;
        if transfers
            .values()
            .filter(|existing| {
                existing.info.sftp_id == info.sftp_id
                    && accepts_transfer_activity(&existing.info.status)
            })
            .count()
            >= MAX_PENDING_TRANSFERS_PER_SFTP
        {
            drop(transfers);
            drop(sftp_sessions);
            abort_and_join_transfer_task(record.handle.take(), &info.transfer_id).await;
            crate::errors::forget_resource_label(&info.transfer_id);
            return Err(AppError::InvalidInput(
                "传输队列已满，请等待现有任务完成后重试".to_string(),
            ));
        }
        if transfers.values().any(|existing| {
            existing.staging_path == staging_path
                && accepts_transfer_activity(&existing.info.status)
        }) {
            drop(transfers);
            drop(sftp_sessions);
            record.cancel.store(true, Ordering::Release);
            abort_and_join_transfer_task(record.handle.take(), &info.transfer_id).await;
            crate::errors::forget_resource_label(&info.transfer_id);
            return Err(AppError::InvalidInput(
                "相同源文件和目标路径的传输任务正在进行".to_string(),
            ));
        }
        // Replace both IDs under the same lock, before publishing a history snapshot.
        let previous = if let Some(old) = retry {
            if !transfers
                .get(old.id)
                .is_some_and(|prior| prior.confirmed_prefix >= record.request.resume_bytes)
            {
                drop(transfers);
                drop(sftp_sessions);
                abort_and_join_transfer_task(record.handle.take(), &info.transfer_id).await;
                crate::errors::forget_resource_label(&info.transfer_id);
                return Err(AppError::InvalidInput(
                    "原传输记录已变化，请刷新后重试".to_string(),
                ));
            }
            transfers.remove(old.id)
        } else {
            None
        };
        for old in transfers
            .values_mut()
            .filter(|old| old.staging_path == staging_path)
        {
            old.confirmed_prefix = 0;
        }
        transfers.insert(info.transfer_id.clone(), record);
        drop(transfers);
        drop(sftp_sessions);
        events::emit(app, events::TRANSFER_PROGRESS, info.clone());
        self.persist_transfer_history_best_effort("start transfer")
            .await;
        if start_sender.send(()).is_err() {
            let removed = {
                let mut transfers = self.transfers.write().await;
                let removed = transfers.remove(&info.transfer_id);
                if let Some(old) = previous {
                    transfers.insert(old.info.transfer_id.clone(), old);
                }
                removed
            };
            if let Some(mut record) = removed {
                record.cancel.store(true, Ordering::Release);
                abort_and_join_transfer_task(record.handle.take(), &info.transfer_id).await;
                self.cleanup_transfer_record_staging(&record).await;
            }
            crate::errors::forget_resource_label(&info.transfer_id);
            self.persist_transfer_history_best_effort("rollback failed transfer start")
                .await;
            return Err(AppError::Remote("传输任务启动失败".to_string()));
        }
        if let Some(old) = previous {
            crate::errors::forget_resource_label(&old.info.transfer_id);
            self.cleanup_transfer_record_staging(&old).await;
        }
        Ok(info)
    }

    pub(super) async fn mark_transfer_progress(
        &self,
        app: &AppHandle,
        transfer_id: &str,
        bytes_done: u64,
        speed_kbps: f64,
    ) {
        if let Some(record) = self.transfers.write().await.get_mut(transfer_id) {
            if !accepts_transfer_activity(&record.info.status) {
                return;
            }
            let paused = record.paused.load(Ordering::Relaxed);
            record.info.status = if paused {
                TaskStatus::Paused
            } else {
                TaskStatus::Running
            };
            record.info.bytes_done = bytes_done;
            record.info.speed_kbps = if paused { 0.0 } else { speed_kbps };
            record.info.updated_at = now();
            events::emit(app, events::TRANSFER_PROGRESS, record.info.clone());
        }
    }

    pub(super) async fn mark_transfer_running(&self, app: &AppHandle, transfer_id: &str) {
        if let Some(record) = self.transfers.write().await.get_mut(transfer_id) {
            if !accepts_transfer_activity(&record.info.status) {
                return;
            }
            record.started = true;
            let paused = record.paused.load(Ordering::Relaxed);
            record.info.status = if paused {
                TaskStatus::Paused
            } else {
                TaskStatus::Running
            };
            record.info.speed_kbps = 0.0;
            record.info.updated_at = now();
            events::emit(app, events::TRANSFER_PROGRESS, record.info.clone());
        }
    }

    pub(super) async fn mark_transfer_completed(
        &self,
        app: &AppHandle,
        transfer_id: &str,
        completed_bytes: u64,
    ) {
        if let Some(record) = self.transfers.write().await.get_mut(transfer_id) {
            if !accepts_transfer_activity(&record.info.status) {
                return;
            }
            record.info.status = TaskStatus::Completed;
            record.info.bytes_done = completed_bytes;
            record.info.bytes_total = completed_bytes;
            record.info.speed_kbps = 0.0;
            record.info.updated_at = now();
            events::emit(app, events::TRANSFER_COMPLETED, record.info.clone());
        }
        self.prune_transfer_history().await;
        self.persist_transfer_history_best_effort("complete transfer")
            .await;
    }

    pub(super) async fn mark_transfer_failed(
        &self,
        app: &AppHandle,
        transfer_id: &str,
        error: String,
    ) {
        if let Some(record) = self.transfers.write().await.get_mut(transfer_id) {
            if !accepts_transfer_activity(&record.info.status) {
                return;
            }
            record.info.status = TaskStatus::Failed;
            record.info.speed_kbps = 0.0;
            record.info.error = Some(error);
            record.info.updated_at = now();
            events::emit(app, events::TRANSFER_FAILED, record.info.clone());
        }
        self.prune_transfer_history().await;
        self.persist_transfer_history_best_effort("fail transfer")
            .await;
    }

    pub(super) async fn prune_transfer_history(&self) {
        let removed = {
            let mut transfers = self.transfers.write().await;
            let mut finished: Vec<(String, String)> = transfers
                .iter()
                .filter(|(_, record)| {
                    matches!(
                        record.info.status,
                        TaskStatus::Completed | TaskStatus::Failed | TaskStatus::Canceled
                    )
                })
                .map(|(id, record)| (id.clone(), record.info.updated_at.clone()))
                .collect();
            if finished.len() <= MAX_TRANSFER_HISTORY {
                Vec::new()
            } else {
                let remove_count = finished.len() - MAX_TRANSFER_HISTORY;
                finished.sort_by(|a, b| a.1.cmp(&b.1));
                finished
                    .into_iter()
                    .take(remove_count)
                    .filter_map(|(id, _)| transfers.remove(&id).map(|record| (id, record)))
                    .collect::<Vec<_>>()
            }
        };
        for (id, record) in removed {
            self.cleanup_transfer_record_staging(&record).await;
            crate::errors::forget_resource_label(&id);
        }
    }

    pub(super) async fn cleanup_transfer_record_staging(&self, record: &TransferRecord) {
        if record.staging_path.is_empty() {
            return;
        }
        // 在读锁内判断是否仍被重试任务共享，随后释放锁再执行网络或磁盘清理，
        // 避免慢速远端 SFTP 删除长期阻塞全应用传输状态读写。
        let staging_in_use = {
            let transfers = self.transfers.read().await;
            transfers.iter().any(|(id, existing)| {
                id != &record.info.transfer_id && existing.staging_path == record.staging_path
            })
        };
        if staging_in_use {
            return;
        }
        cleanup_transfer_staging(
            &record.request.direction,
            &record.staging_path,
            record.cleanup_sftp.as_deref(),
        )
        .await;
    }
}

pub(super) async fn acquire_transfer_capacity(
    slots: Arc<Semaphore>,
    parts: u32,
    cancel: &AtomicBool,
    paused: &AtomicBool,
    control: &Notify,
) -> AppResult<OwnedSemaphorePermit> {
    loop {
        let changed = control.notified();
        ensure_transfer_not_canceled(cancel)?;
        if paused.load(Ordering::Relaxed) {
            changed.await;
            continue;
        }
        tokio::select! {
            biased;
            _ = changed => continue,
            permit = slots.clone().acquire_many_owned(parts) => {
                let permit = permit.map_err(remote_error)?;
                ensure_transfer_not_canceled(cancel)?;
                if paused.load(Ordering::Relaxed) { continue; }
                return Ok(permit);
            }
        }
    }
}

fn retry_request(
    original: &TransferRequest,
    sftp_id: Option<String>,
    overwrite_confirmed: bool,
    confirmed_prefix: u64,
) -> TransferRequest {
    let mut request = original.clone();
    if let Some(id) = sftp_id {
        request.sftp_id = id;
    }
    // A previous confirmation does not cover files created or changed since then.
    request.overwrite = overwrite_confirmed;
    request.resume_bytes = confirmed_prefix;
    request
}

fn validate_retry_session(previous: &str, current: &str) -> AppResult<()> {
    if previous.is_empty() || previous != current {
        return Err(AppError::InvalidInput(
            "不能在其他会话中重试传输".to_string(),
        ));
    }
    Ok(())
}

fn transfer_worker_parts(request: &TransferRequest, bytes_total: u64) -> u64 {
    if request.resume_bytes > 0 || bytes_total == 0 {
        return 1;
    }
    let configured = match request.direction {
        TransferDirection::Upload if bytes_total >= PARALLEL_UPLOAD_THRESHOLD => {
            PARALLEL_UPLOAD_PARTS
        }
        TransferDirection::Download if bytes_total >= PARALLEL_DOWNLOAD_THRESHOLD => {
            PARALLEL_DOWNLOAD_PARTS
        }
        _ => 1,
    };
    configured
        .min(MAX_SFTP_TRANSFER_CONCURRENCY as u64)
        .min(bytes_total.max(1))
        .max(1)
}

async fn abort_and_join_transfer_task(handle: Option<JoinHandle<()>>, transfer_id: &str) {
    let Some(handle) = handle else {
        return;
    };
    handle.abort();
    if let Err(error) = handle.await {
        if !error.is_cancelled() {
            eprintln!("[helm] transfer task failed while stopping {transfer_id}: {error}");
        }
    }
}

async fn cancel_and_join_transfer_task(handle: Option<JoinHandle<()>>, transfer_id: &str) -> bool {
    const GRACE_TIMEOUT: Duration = Duration::from_secs(3);

    let Some(mut handle) = handle else {
        return false;
    };
    match timeout(GRACE_TIMEOUT, &mut handle).await {
        Ok(Ok(())) => false,
        Ok(Err(error)) if error.is_cancelled() => false,
        Ok(Err(error)) => {
            eprintln!("[helm] transfer task failed while canceling {transfer_id}: {error}");
            false
        }
        Err(_) => {
            handle.abort();
            if let Err(error) = handle.await {
                if !error.is_cancelled() {
                    eprintln!(
                        "[helm] transfer task failed after forced cancellation {transfer_id}: {error}"
                    );
                }
            }
            true
        }
    }
}

pub(super) fn accepts_transfer_activity(status: &TaskStatus) -> bool {
    matches!(
        status,
        TaskStatus::Queued | TaskStatus::Running | TaskStatus::Paused
    )
}

fn is_retryable_transfer_state(status: &TaskStatus) -> bool {
    matches!(status, TaskStatus::Failed | TaskStatus::Canceled)
}

fn is_removable_transfer_state(status: &TaskStatus) -> bool {
    matches!(
        status,
        TaskStatus::Completed | TaskStatus::Failed | TaskStatus::Canceled
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn queued_transfer_can_cancel_without_a_free_slot() {
        let slots = Arc::new(Semaphore::new(0));
        let cancel = Arc::new(AtomicBool::new(false));
        let paused = Arc::new(AtomicBool::new(false));
        let control = Arc::new(Notify::new());
        let worker = {
            let (cancel, paused, control) = (cancel.clone(), paused.clone(), control.clone());
            tokio::spawn(async move {
                acquire_transfer_capacity(slots, 4, &cancel, &paused, &control).await
            })
        };
        tokio::task::yield_now().await;
        assert!(!worker.is_finished());
        cancel.store(true, Ordering::Relaxed);
        control.notify_one();
        assert!(timeout(Duration::from_secs(1), worker)
            .await
            .unwrap()
            .unwrap()
            .is_err());
    }

    #[tokio::test]
    async fn queued_pause_releases_queue_position_and_resume_obeys_capacity() {
        let slots = Arc::new(Semaphore::new(4));
        let occupied = slots.clone().acquire_many_owned(4).await.unwrap();
        let cancel = AtomicBool::new(false);
        let paused = AtomicBool::new(true);
        let control = Notify::new();
        let acquire = acquire_transfer_capacity(slots.clone(), 4, &cancel, &paused, &control);
        tokio::pin!(acquire);
        drop(occupied);
        assert!(timeout(Duration::from_millis(20), &mut acquire)
            .await
            .is_err());
        assert_eq!(slots.available_permits(), 4);
        paused.store(false, Ordering::Relaxed);
        control.notify_one();
        let permit = timeout(Duration::from_secs(1), &mut acquire)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(slots.available_permits(), 0);
        drop(permit);
        assert_eq!(slots.available_permits(), 4);
    }

    #[test]
    fn terminal_transfer_states_reject_late_activity_callbacks() {
        for status in [
            TaskStatus::Completed,
            TaskStatus::Failed,
            TaskStatus::Canceled,
        ] {
            assert!(!accepts_transfer_activity(&status));
        }
        assert!(accepts_transfer_activity(&TaskStatus::Queued));
        assert!(accepts_transfer_activity(&TaskStatus::Paused));
    }

    #[test]
    fn reconnect_reuses_paths_but_requires_new_overwrite_approval() {
        let original = TransferRequest {
            sftp_id: "before".into(),
            direction: TransferDirection::Download,
            local_path: "C:/test".into(),
            remote_path: "/test".into(),
            overwrite: true,
            accelerated: false,
            resume_bytes: 100,
        };
        let retry = retry_request(&original, Some("after".into()), false, 0);
        assert!(!retry.overwrite);
        assert_eq!(retry.resume_bytes, 0);
        assert_eq!(retry.sftp_id, "after");
        assert_eq!(retry.local_path, original.local_path);
        assert_eq!(retry.remote_path, original.remote_path);
        let approved = retry_request(&original, None, true, 25);
        assert!(approved.overwrite);
        assert_eq!(approved.resume_bytes, 25);
    }

    #[test]
    fn retry_must_use_the_same_saved_session() {
        assert!(validate_retry_session("A", "A").is_ok());
        assert!(validate_retry_session("A", "B").is_err());
        assert!(validate_retry_session("", "").is_err());
    }

    #[test]
    fn only_failed_or_canceled_transfers_can_be_retried() {
        assert!(is_retryable_transfer_state(&TaskStatus::Failed));
        assert!(is_retryable_transfer_state(&TaskStatus::Canceled));
        assert!(!is_retryable_transfer_state(&TaskStatus::Queued));
        assert!(!is_retryable_transfer_state(&TaskStatus::Running));
        assert!(!is_retryable_transfer_state(&TaskStatus::Paused));
        assert!(!is_retryable_transfer_state(&TaskStatus::Completed));
    }

    #[test]
    fn only_finished_transfers_can_be_removed() {
        assert!(is_removable_transfer_state(&TaskStatus::Completed));
        assert!(is_removable_transfer_state(&TaskStatus::Failed));
        assert!(is_removable_transfer_state(&TaskStatus::Canceled));
        assert!(!is_removable_transfer_state(&TaskStatus::Queued));
        assert!(!is_removable_transfer_state(&TaskStatus::Running));
        assert!(!is_removable_transfer_state(&TaskStatus::Paused));
    }

    #[test]
    fn large_fresh_transfers_reserve_every_parallel_worker_slot() {
        let mut request = TransferRequest {
            sftp_id: "sftp-1".to_string(),
            direction: TransferDirection::Upload,
            local_path: "C:/tmp/source.bin".to_string(),
            remote_path: "/tmp/target.bin".to_string(),
            overwrite: false,
            accelerated: true,
            resume_bytes: 0,
        };
        assert_eq!(
            transfer_worker_parts(&request, PARALLEL_UPLOAD_THRESHOLD),
            PARALLEL_UPLOAD_PARTS
        );

        request.direction = TransferDirection::Download;
        assert_eq!(
            transfer_worker_parts(&request, PARALLEL_DOWNLOAD_THRESHOLD),
            PARALLEL_DOWNLOAD_PARTS
        );

        request.resume_bytes = 1;
        assert_eq!(transfer_worker_parts(&request, u64::MAX), 1);
    }
}
