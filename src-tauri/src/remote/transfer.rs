use super::*;
use sha2::{Digest, Sha256};
use tokio::io::BufWriter;
use tokio::sync::OwnedSemaphorePermit;

const LOCAL_DOWNLOAD_BUF_CAPACITY: usize = 1024 * 1024;

/// 暂停期间释放并发信号量许可，恢复时重新排队获取，避免暂停大文件饿死整个传输队列。
struct PauseGate {
    slots: Arc<Semaphore>,
    parts: u32,
    paused: Arc<AtomicBool>,
    cancel: Arc<AtomicBool>,
    control: Arc<Notify>,
    permit: tokio::sync::Mutex<Option<OwnedSemaphorePermit>>,
}

impl PauseGate {
    fn new(
        slots: Arc<Semaphore>,
        parts: u32,
        paused: Arc<AtomicBool>,
        cancel: Arc<AtomicBool>,
        control: Arc<Notify>,
        permit: OwnedSemaphorePermit,
    ) -> Self {
        Self {
            slots,
            parts,
            paused,
            cancel,
            control,
            permit: tokio::sync::Mutex::new(Some(permit)),
        }
    }

    async fn wait_if_paused(&self) -> AppResult<bool> {
        if !self.paused.load(Ordering::Relaxed) {
            return Ok(false);
        }
        // 进入暂停时立即归还并发槽位许可，让其他传输任务可继续调度。
        {
            let mut guard = self.permit.lock().await;
            let _ = guard.take();
        }
        while self.paused.load(Ordering::Relaxed) {
            let notified = self.control.notified();
            ensure_transfer_not_canceled(&self.cancel)?;
            if !self.paused.load(Ordering::Relaxed) {
                break;
            }
            notified.await;
        }
        ensure_transfer_not_canceled(&self.cancel)?;
        // 恢复时重新申请并发槽位（并行多 worker 仅由首个进入者申请一次）。
        let mut guard = self.permit.lock().await;
        if guard.is_none() {
            let permit = super::runtime_transfer::acquire_transfer_capacity(
                self.slots.clone(),
                self.parts,
                &self.cancel,
                &self.paused,
                &self.control,
            )
            .await?;
            *guard = Some(permit);
        }
        Ok(true)
    }
}

pub(super) async fn cleanup_transfer_staging(
    direction: &TransferDirection,
    staging_path: &str,
    cleanup_sftp: Option<&SftpSession>,
) {
    if staging_path.is_empty() {
        return;
    }
    match direction {
        TransferDirection::Upload => {
            if let Some(sftp) = cleanup_sftp {
                let _ = remove_remote_staging(sftp, staging_path).await;
            }
        }
        TransferDirection::Download => {
            let _ = remove_local_staging(staging_path).await;
        }
    }
}

async fn sync_and_replace_local(staging: &str, target: &str, overwrite: bool) -> AppResult<()> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(staging)
        .await
        .map_err(remote_error)?;
    file.sync_all().await.map_err(remote_error)?;
    drop(file);
    if overwrite {
        crate::atomic_file::replace_file_async(Path::new(staging), Path::new(target)).await
    } else {
        match crate::atomic_file::move_file_no_replace_async(Path::new(staging), Path::new(target))
            .await
        {
            Ok(()) => Ok(()),
            Err(_) if tokio::fs::symlink_metadata(target).await.is_ok() => {
                Err(AppError::TransferNeedsOverwrite(target.to_string()))
            }
            Err(error) => Err(error),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct TransferSourceState {
    pub bytes_total: u64,
    modified_marker: String,
}

pub(super) async fn transfer_source_state(
    sftp: &SftpSession,
    request: &TransferRequest,
) -> AppResult<TransferSourceState> {
    match request.direction {
        TransferDirection::Upload => {
            let metadata = tokio::fs::metadata(&request.local_path)
                .await
                .map_err(remote_error)?;
            if !metadata.is_file() {
                return Err(AppError::InvalidInput(format!(
                    "上传源不是普通文件: {}",
                    request.local_path
                )));
            }
            let modified_marker = metadata
                .modified()
                .ok()
                .and_then(|value| value.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|value| format!("{}:{}", value.as_secs(), value.subsec_nanos()))
                .unwrap_or_else(|| "unknown".to_string());
            Ok(TransferSourceState {
                bytes_total: metadata.len(),
                modified_marker,
            })
        }
        TransferDirection::Download => {
            let metadata = sftp
                .metadata(request.remote_path.clone())
                .await
                .map_err(remote_error)?;
            if !metadata.is_regular() {
                return Err(AppError::InvalidInput(format!(
                    "下载源不是普通文件: {}",
                    request.remote_path
                )));
            }
            Ok(TransferSourceState {
                bytes_total: metadata.len(),
                modified_marker: metadata
                    .mtime
                    .map(|value| value.to_string())
                    .unwrap_or_else(|| "unknown".to_string()),
            })
        }
    }
}

pub(super) fn transfer_staging_path(
    request: &TransferRequest,
    session_id: &str,
    source: &TransferSourceState,
) -> String {
    let mut hasher = Sha256::new();
    let direction = match request.direction {
        TransferDirection::Upload => b"upload".as_slice(),
        TransferDirection::Download => b"download".as_slice(),
    };
    let size_marker = source.bytes_total.to_string();
    for part in [
        session_id.as_bytes(),
        direction,
        request.local_path.as_bytes(),
        request.remote_path.as_bytes(),
        size_marker.as_bytes(),
        source.modified_marker.as_bytes(),
    ] {
        hasher.update((part.len() as u64).to_le_bytes());
        hasher.update(part);
    }
    let digest = hasher.finalize();
    let token = digest[..16]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    let file_name = format!(".helm-{token}.part");
    match request.direction {
        TransferDirection::Upload => {
            let parent = request
                .remote_path
                .rsplit_once('/')
                .map(|(parent, _)| if parent.is_empty() { "/" } else { parent })
                .unwrap_or("/");
            join_remote_path(parent, &file_name)
        }
        TransferDirection::Download => Path::new(&request.local_path)
            .with_file_name(file_name)
            .to_string_lossy()
            .into_owned(),
    }
}

async fn remote_staging_metadata(
    sftp: &SftpSession,
    path: &str,
) -> AppResult<Option<FileAttributes>> {
    match sftp.symlink_metadata(path.to_string()).await {
        Ok(metadata) => Ok(Some(metadata)),
        Err(russh_sftp::client::error::Error::Status(status))
            if status.status_code == russh_sftp::protocol::StatusCode::NoSuchFile =>
        {
            Ok(None)
        }
        Err(metadata_error) => match sftp.try_exists(path.to_string()).await {
            Ok(false) => Ok(None),
            Ok(true) => Err(remote_error(metadata_error)),
            Err(exists_error) => Err(remote_error(exists_error)),
        },
    }
}

async fn remove_remote_staging(sftp: &SftpSession, path: &str) -> AppResult<()> {
    let Some(metadata) = remote_staging_metadata(sftp, path).await? else {
        return Ok(());
    };
    if metadata.is_dir() && !metadata.is_symlink() {
        sftp.remove_dir(path.to_string())
            .await
            .map_err(remote_error)
    } else {
        sftp.remove_file(path.to_string())
            .await
            .map_err(remote_error)
    }
}

// Preallocation and out-of-order writes can leave a full-sized file after a crash.
fn can_resume(confirmed_prefix: u64, actual_size: u64, source_size: u64) -> bool {
    confirmed_prefix > 0 && confirmed_prefix == actual_size && confirmed_prefix <= source_size
}

async fn prepare_remote_staging(
    sftp: &SftpSession,
    path: &str,
    source_size: u64,
    confirmed_prefix: u64,
) -> AppResult<u64> {
    let Some(metadata) = remote_staging_metadata(sftp, path).await? else {
        return Ok(0);
    };
    if metadata.is_regular()
        && !metadata.is_symlink()
        && can_resume(confirmed_prefix, metadata.len(), source_size)
    {
        return Ok(metadata.len());
    }
    remove_remote_staging(sftp, path).await?;
    Ok(0)
}

async fn remove_local_staging(path: &str) -> AppResult<()> {
    let metadata = match tokio::fs::symlink_metadata(path).await {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(remote_error(error)),
    };
    if metadata.is_dir() && !metadata.file_type().is_symlink() {
        tokio::fs::remove_dir_all(path).await.map_err(remote_error)
    } else {
        tokio::fs::remove_file(path).await.map_err(remote_error)
    }
}

async fn prepare_local_staging(
    path: &str,
    source_size: u64,
    confirmed_prefix: u64,
) -> AppResult<u64> {
    let metadata = match tokio::fs::symlink_metadata(path).await {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(remote_error(error)),
    };
    if metadata.is_file()
        && !metadata.file_type().is_symlink()
        && can_resume(confirmed_prefix, metadata.len(), source_size)
    {
        return Ok(metadata.len());
    }
    remove_local_staging(path).await?;
    Ok(0)
}

struct ProgressTicker(JoinHandle<()>);

impl ProgressTicker {
    async fn stop(mut self) {
        self.0.abort();
        if let Err(error) = (&mut self.0).await {
            if !error.is_cancelled() {
                log::warn!("transfer progress ticker failed: {error}");
            }
        }
    }
}

impl Drop for ProgressTicker {
    fn drop(&mut self) {
        self.0.abort();
    }
}

struct ParallelTransferOptions<'a> {
    runtime: &'a RemoteRuntime,
    app: &'a AppHandle,
    info: &'a TransferInfo,
    request: &'a TransferRequest,
    sftp_record: &'a SftpRecord,
    total_size: u64,
    buffer_size: usize,
    parts: u64,
    cancel: Arc<AtomicBool>,
    paused: Arc<AtomicBool>,
    pause_gate: Arc<PauseGate>,
}

pub(super) async fn ensure_transfer_overwrite(
    sftp: &SftpSession,
    request: &TransferRequest,
) -> AppResult<()> {
    if request.overwrite {
        return Ok(());
    }
    let target_exists = match request.direction {
        TransferDirection::Upload => sftp
            .try_exists(request.remote_path.clone())
            .await
            .map_err(remote_error)?,
        TransferDirection::Download => match tokio::fs::symlink_metadata(&request.local_path).await
        {
            Ok(_) => true,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
            Err(error) => return Err(remote_error(error)),
        },
    };
    if target_exists {
        Err(AppError::TransferNeedsOverwrite(match request.direction {
            TransferDirection::Upload => request.remote_path.clone(),
            TransferDirection::Download => request.local_path.clone(),
        }))
    } else {
        Ok(())
    }
}

pub(super) async fn run_transfer(
    runtime: &RemoteRuntime,
    app: &AppHandle,
    info: TransferInfo,
    request: TransferRequest,
    expected_source: TransferSourceState,
    staging_path: String,
    worker_parts: u64,
    transfer_slots: Arc<Semaphore>,
    permit: OwnedSemaphorePermit,
    cancel: Arc<AtomicBool>,
    paused: Arc<AtomicBool>,
    control_notify: Arc<Notify>,
) -> AppResult<()> {
    let pause_gate = Arc::new(PauseGate::new(
        transfer_slots,
        worker_parts as u32,
        paused.clone(),
        cancel.clone(),
        control_notify,
        permit,
    ));
    let sftp_record = runtime.sftp_record(&request.sftp_id).await?;
    if sftp_record.closed.load(Ordering::Acquire) {
        return Err(AppError::missing_sftp(&request.sftp_id));
    }
    let sftp = sftp_record.next_transfer_session().await;
    if transfer_source_state(&sftp, &request).await? != expected_source {
        return Err(AppError::Remote(
            "传输源文件在任务排队期间发生变化，请重新开始传输".to_string(),
        ));
    }
    runtime.mark_transfer_running(app, &info.transfer_id).await;
    let buffer_size = if request.accelerated {
        TRANSFER_ACCELERATED_BUFFER_BYTES
    } else {
        TRANSFER_BUFFER_BYTES
    };
    match request.direction {
        TransferDirection::Upload => {
            let local_size = tokio::fs::metadata(&request.local_path)
                .await
                .map_err(remote_error)?
                .len();
            let resume_from =
                prepare_remote_staging(&sftp, &staging_path, local_size, request.resume_bytes)
                    .await?;
            let mut staged_request = request.clone();
            staged_request.remote_path = staging_path.clone();

            let should_parallel = resume_from == 0 && worker_parts >= 2;

            if should_parallel {
                run_parallel_upload(ParallelTransferOptions {
                    runtime,
                    app,
                    info: &info,
                    request: &staged_request,
                    sftp_record: &sftp_record,
                    total_size: local_size,
                    buffer_size,
                    parts: worker_parts,
                    cancel: cancel.clone(),
                    paused: paused.clone(),
                    pause_gate: pause_gate.clone(),
                })
                .await?;
            } else {
                let mut local = File::open(&request.local_path)
                    .await
                    .map_err(remote_error)?;
                if resume_from > 0 {
                    local
                        .seek(SeekFrom::Start(resume_from))
                        .await
                        .map_err(remote_error)?;
                }
                let remote_flags = if resume_from > 0 {
                    OpenFlags::WRITE
                } else {
                    OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE
                };
                let mut remote = sftp
                    .open_with_flags(staging_path.clone(), remote_flags)
                    .await
                    .map_err(remote_error)?;
                if resume_from > 0 {
                    remote
                        .seek(SeekFrom::Start(resume_from))
                        .await
                        .map_err(remote_error)?;
                }

                let bytes_done = Arc::new(AtomicU64::new(resume_from));
                if resume_from > 0 {
                    emit_transfer_progress(runtime, app, &info.transfer_id, resume_from, 0.0).await;
                }

                let ticker = spawn_progress_ticker(
                    runtime,
                    app,
                    &info.transfer_id,
                    &bytes_done,
                    &cancel,
                    &paused,
                );

                let result = copy_async_with_pause_gate(
                    &mut local,
                    &mut remote,
                    buffer_size,
                    &cancel,
                    &paused,
                    Some(&pause_gate),
                    &bytes_done,
                )
                .await;

                ticker.stop().await;

                if let Err(error) = result {
                    if matches!(
                        timeout(
                            Duration::from_secs(SFTP_REQUEST_TIMEOUT_SECS),
                            remote.shutdown()
                        )
                        .await,
                        Ok(Ok(()))
                    ) {
                        runtime
                            .confirm_transfer_prefix(
                                &info.transfer_id,
                                bytes_done.load(Ordering::Relaxed),
                            )
                            .await;
                    }
                    return Err(error);
                }
                remote.shutdown().await.map_err(remote_error)?;

                let final_bytes = bytes_done.load(Ordering::Relaxed);
                emit_transfer_progress(runtime, app, &info.transfer_id, final_bytes, 0.0).await;
            }
            let remote_size = sftp
                .metadata(staging_path.clone())
                .await
                .map_err(remote_error)?
                .len();
            if remote_size != local_size {
                return Err(AppError::Remote(format!(
                    "上传校验失败：远端大小 {} 字节，本地大小 {} 字节",
                    remote_size, local_size
                )));
            }
        }
        TransferDirection::Download => {
            let remote_size = sftp
                .metadata(request.remote_path.clone())
                .await
                .map_err(remote_error)?
                .len();
            if let Some(parent) = Path::new(&request.local_path).parent() {
                tokio::fs::create_dir_all(parent)
                    .await
                    .map_err(remote_error)?;
            }
            let resume_from =
                prepare_local_staging(&staging_path, remote_size, request.resume_bytes).await?;
            let mut staged_request = request.clone();
            staged_request.local_path = staging_path.clone();

            // 大文件 + 非续传：走多 File handle 并行下载以提升高延迟链路吞吐。
            let should_parallel = resume_from == 0 && worker_parts >= 2;

            if should_parallel {
                run_parallel_download(ParallelTransferOptions {
                    runtime,
                    app,
                    info: &info,
                    request: &staged_request,
                    sftp_record: &sftp_record,
                    total_size: remote_size,
                    buffer_size,
                    parts: worker_parts,
                    cancel: cancel.clone(),
                    paused: paused.clone(),
                    pause_gate: pause_gate.clone(),
                })
                .await?;
            } else {
                let mut remote = sftp
                    .open(request.remote_path.clone())
                    .await
                    .map_err(remote_error)?;
                let mut local = if resume_from > 0 {
                    OpenOptions::new()
                        .truncate(false)
                        .write(true)
                        .open(&staging_path)
                        .await
                        .map_err(remote_error)?
                } else {
                    File::create(&staging_path).await.map_err(remote_error)?
                };
                if resume_from > 0 {
                    remote
                        .seek(SeekFrom::Start(resume_from))
                        .await
                        .map_err(remote_error)?;
                    local
                        .seek(SeekFrom::Start(resume_from))
                        .await
                        .map_err(remote_error)?;
                }

                let bytes_done = Arc::new(AtomicU64::new(resume_from));
                if resume_from > 0 {
                    emit_transfer_progress(runtime, app, &info.transfer_id, resume_from, 0.0).await;
                }

                let ticker = spawn_progress_ticker(
                    runtime,
                    app,
                    &info.transfer_id,
                    &bytes_done,
                    &cancel,
                    &paused,
                );

                let mut local_writer = BufWriter::with_capacity(LOCAL_DOWNLOAD_BUF_CAPACITY, local);
                let result = copy_async_with_pause_gate(
                    &mut remote,
                    &mut local_writer,
                    buffer_size,
                    &cancel,
                    &paused,
                    Some(&pause_gate),
                    &bytes_done,
                )
                .await;

                ticker.stop().await;

                if let Err(error) = result {
                    if local_writer.flush().await.is_ok()
                        && local_writer.get_ref().sync_data().await.is_ok()
                    {
                        runtime
                            .confirm_transfer_prefix(
                                &info.transfer_id,
                                bytes_done.load(Ordering::Relaxed),
                            )
                            .await;
                    }
                    return Err(error);
                }
                remote.shutdown().await.map_err(remote_error)?;

                let final_bytes = bytes_done.load(Ordering::Relaxed);
                emit_transfer_progress(runtime, app, &info.transfer_id, final_bytes, 0.0).await;
            }
            let local_size = tokio::fs::metadata(&staging_path)
                .await
                .map_err(remote_error)?
                .len();
            if local_size != remote_size {
                return Err(AppError::Remote(format!(
                    "下载校验失败：本地大小 {} 字节，远端大小 {} 字节",
                    local_size, remote_size
                )));
            }
        }
    }
    // A pause during source validation invalidates that check. Repeat it after resume.
    loop {
        pause_gate.wait_if_paused().await?;
        ensure_transfer_not_canceled(&cancel)?;
        if transfer_source_state(&sftp, &request).await? != expected_source {
            return Err(AppError::Remote(
                "传输源文件在传输过程中发生变化，请重新开始传输".to_string(),
            ));
        }
        let mut records = runtime.transfers.write().await;
        let record = records
            .get_mut(&info.transfer_id)
            .ok_or_else(|| AppError::missing_transfer(&info.transfer_id))?;
        if record.try_begin_commit()? {
            break;
        }
    }
    match request.direction {
        TransferDirection::Upload => {
            runtime
                .replace_remote_file(
                    &request.sftp_id,
                    &staging_path,
                    &request.remote_path,
                    request.overwrite,
                )
                .await?;
        }
        TransferDirection::Download => {
            sync_and_replace_local(&staging_path, &request.local_path, request.overwrite).await?;
        }
    }
    runtime
        .mark_transfer_completed(app, &info.transfer_id, info.bytes_total)
        .await;
    Ok(())
}

pub(super) async fn wait_while_paused(paused: &AtomicBool, cancel: &AtomicBool) -> AppResult<bool> {
    if !paused.load(Ordering::Relaxed) {
        return Ok(false);
    }
    while paused.load(Ordering::Relaxed) {
        if cancel.load(Ordering::Relaxed) {
            return Err(AppError::Remote("传输已取消".to_string()));
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    if cancel.load(Ordering::Relaxed) {
        return Err(AppError::Remote("传输已取消".to_string()));
    }
    Ok(true)
}

pub(super) async fn emit_transfer_progress(
    runtime: &RemoteRuntime,
    app: &AppHandle,
    transfer_id: &str,
    bytes_done: u64,
    speed_kbps: f64,
) {
    runtime
        .mark_transfer_progress(app, transfer_id, bytes_done, speed_kbps)
        .await;
}

/// 共享底层字节搬运循环。SFTP 上传、UI 下载和 API 上传复用这套缓冲、
/// pause/cancel 与计数字节逻辑；进度上报由调用方负责。
#[cfg(test)]
pub(super) async fn copy_async<R, W>(
    src: &mut R,
    dst: &mut W,
    buffer_size: usize,
    cancel: &AtomicBool,
    paused: &AtomicBool,
    bytes_done: &AtomicU64,
) -> AppResult<()>
where
    R: tokio::io::AsyncRead + Unpin + ?Sized,
    W: tokio::io::AsyncWrite + Unpin + ?Sized,
{
    copy_async_with_pause_gate(src, dst, buffer_size, cancel, paused, None, bytes_done).await
}

// An earlier WRITE can be rejected while a subsequent flush or close succeeds.
// The failed range must not be included in a checkpoint, even if its length matches.
async fn checked_destination_io<F>(
    operation: F,
    io_timeout: Duration,
    timeout_message: &str,
    checkpoint: &AtomicU64,
) -> AppResult<()>
where
    F: std::future::Future<Output = std::io::Result<()>>,
{
    let result = match timeout(io_timeout, operation).await {
        Ok(result) => result.map_err(remote_error),
        Err(_) => Err(AppError::Remote(timeout_message.to_string())),
    };
    if result.is_err() {
        checkpoint.store(0, Ordering::Relaxed);
    }
    result
}

async fn copy_async_with_pause_gate<R, W>(
    src: &mut R,
    dst: &mut W,
    buffer_size: usize,
    cancel: &AtomicBool,
    paused: &AtomicBool,
    pause_gate: Option<&PauseGate>,
    bytes_done: &AtomicU64,
) -> AppResult<()>
where
    R: tokio::io::AsyncRead + Unpin + ?Sized,
    W: tokio::io::AsyncWrite + Unpin + ?Sized,
{
    let mut buffer = vec![0u8; buffer_size];
    let io_timeout = Duration::from_secs(SFTP_REQUEST_TIMEOUT_SECS);
    loop {
        ensure_transfer_not_canceled(cancel)?;
        if let Some(gate) = pause_gate {
            gate.wait_if_paused().await?;
        } else {
            wait_while_paused(paused, cancel).await?;
        }
        let read = timeout(io_timeout, src.read(&mut buffer))
            .await
            .map_err(|_| AppError::Remote("传输读取超时（连接可能已中断）".to_string()))?
            .map_err(remote_error)?;
        if read == 0 {
            break;
        }
        ensure_transfer_not_canceled(cancel)?;
        if let Some(gate) = pause_gate {
            gate.wait_if_paused().await?;
        } else {
            wait_while_paused(paused, cancel).await?;
        }
        checked_destination_io(
            dst.write_all(&buffer[..read]),
            io_timeout,
            "传输写入超时（连接可能已中断）",
            bytes_done,
        )
        .await?;
        bytes_done.fetch_add(read as u64, Ordering::Relaxed);
    }
    checked_destination_io(
        dst.flush(),
        io_timeout,
        "传输刷盘超时（连接可能已中断）",
        bytes_done,
    )
    .await?;
    Ok(())
}

pub(super) async fn copy_async_limited<R, W>(
    src: &mut R,
    dst: &mut W,
    buffer_size: usize,
    cancel: &AtomicBool,
    paused: &AtomicBool,
    bytes_done: &AtomicU64,
    max_bytes: u64,
) -> AppResult<()>
where
    R: tokio::io::AsyncRead + Unpin + ?Sized,
    W: tokio::io::AsyncWrite + Unpin + ?Sized,
{
    let mut buffer = vec![0u8; buffer_size];
    let coalesce_target = buffer.len().clamp(1, 256 * 1024);
    loop {
        ensure_transfer_not_canceled(cancel)?;
        wait_while_paused(paused, cancel).await?;
        let mut read = 0usize;
        let mut reached_eof = false;
        while read < coalesce_target {
            let next = timeout(Duration::from_secs(30), src.read(&mut buffer[read..]))
                .await
                .map_err(|_| AppError::Remote("上传数据接收超时".to_string()))?
                .map_err(remote_error)?;
            if next == 0 {
                reached_eof = true;
                break;
            }
            read += next;
            ensure_transfer_not_canceled(cancel)?;
        }
        if read == 0 && reached_eof {
            break;
        }
        let current = bytes_done.load(Ordering::Relaxed);
        if current.saturating_add(read as u64) > max_bytes {
            return Err(AppError::InvalidInput(format!(
                "上传文件不能超过 {} MB",
                max_bytes / 1024 / 1024
            )));
        }
        ensure_transfer_not_canceled(cancel)?;
        wait_while_paused(paused, cancel).await?;
        dst.write_all(&buffer[..read]).await.map_err(remote_error)?;
        bytes_done.fetch_add(read as u64, Ordering::Relaxed);
        if reached_eof {
            break;
        }
    }
    dst.flush().await.map_err(remote_error)?;
    Ok(())
}

pub(super) fn ensure_transfer_not_canceled(cancel: &AtomicBool) -> AppResult<()> {
    if cancel.load(Ordering::Relaxed) {
        Err(AppError::Remote("传输已取消".to_string()))
    } else {
        Ok(())
    }
}

/// UI 层定期 ticker：每 250ms 读 bytes_done 原子，按 1MB 阈值节流上报进度。
/// 速度值做 EWMA 平滑；低速链路超过 2 秒也上报一次，避免 UI 长时间停在旧速度。
/// The owner stops the ticker before final progress and aborts it on cancellation.
fn spawn_progress_ticker(
    runtime: &RemoteRuntime,
    app: &AppHandle,
    transfer_id: &str,
    bytes_done: &Arc<AtomicU64>,
    cancel: &Arc<AtomicBool>,
    paused: &Arc<AtomicBool>,
) -> ProgressTicker {
    let (runtime, app, transfer_id) = (runtime.clone(), app.clone(), transfer_id.to_owned());
    let (bytes_done, cancel, paused) = (bytes_done.clone(), cancel.clone(), paused.clone());
    ProgressTicker(tokio::spawn(async move {
        let mut last_bytes: u64 = bytes_done.load(Ordering::Relaxed);
        let mut last_time = Instant::now();
        let mut smoothed_speed = 0.0;
        let mut emitted_moving_speed = false;
        let mut interval = tokio::time::interval(TRANSFER_PROGRESS_MIN_INTERVAL);
        loop {
            interval.tick().await;
            if cancel.load(Ordering::Relaxed) {
                break;
            }
            let now = Instant::now();
            let cur = bytes_done.load(Ordering::Relaxed);
            // 暂停期间重置采样基线，避免恢复后首批数据被整个暂停时长摊薄导致瞬时速率失真。
            if paused.load(Ordering::Relaxed) {
                smoothed_speed = 0.0;
                emitted_moving_speed = false;
                last_time = now;
                last_bytes = cur;
                continue;
            }
            let elapsed = now.duration_since(last_time).as_secs_f64();
            let delta = cur.saturating_sub(last_bytes);
            let silent_for = now.duration_since(last_time);
            let should_emit = delta >= TRANSFER_PROGRESS_MIN_BYTES
                || (delta > 0 && silent_for >= TRANSFER_PROGRESS_MAX_SILENCE);
            if !should_emit {
                if delta == 0 && emitted_moving_speed && silent_for >= TRANSFER_PROGRESS_MAX_SILENCE
                {
                    smoothed_speed = 0.0;
                    emitted_moving_speed = false;
                    emit_transfer_progress(&runtime, &app, &transfer_id, cur, 0.0).await;
                    last_time = now;
                    last_bytes = cur;
                }
                continue;
            }

            let instant_speed = if elapsed > 0.0 && !paused.load(Ordering::Relaxed) {
                bytes_per_second_to_kib(delta, elapsed)
            } else {
                0.0
            };
            let speed = if instant_speed <= 0.0 {
                0.0
            } else if smoothed_speed <= 0.0 {
                instant_speed
            } else {
                smoothed_speed * (1.0 - TRANSFER_SPEED_SMOOTHING_ALPHA)
                    + instant_speed * TRANSFER_SPEED_SMOOTHING_ALPHA
            };
            smoothed_speed = speed;
            emitted_moving_speed = speed > 0.0;
            emit_transfer_progress(&runtime, &app, &transfer_id, cur, speed).await;
            last_time = now;
            last_bytes = cur;
        }
    }))
}

/// `copy_async` 的有界版本：从 `src` 读取 **恰好 `limit` 字节** 写入 `dst`。
/// 与 copy_async 共享同一组 cancel / paused / bytes_done 信号，便于多任务协作。
///
/// 用于并行下载场景：每个 part task 只搬运分配给自己的字节范围。
/// 提前遇到 EOF（远端文件比期望短）会返回错误，避免静默生成损坏文件。
#[cfg(test)]
pub(super) async fn copy_n_async<R, W>(
    src: &mut R,
    dst: &mut W,
    limit: u64,
    buffer_size: usize,
    cancel: &AtomicBool,
    paused: &AtomicBool,
    bytes_done: &AtomicU64,
) -> AppResult<()>
where
    R: tokio::io::AsyncRead + Unpin + ?Sized,
    W: tokio::io::AsyncWrite + Unpin + ?Sized,
{
    copy_n_async_inner(
        src,
        dst,
        limit,
        CopyAsyncOptions {
            buffer_size,
            cancel,
            paused,
            pause_gate: None,
            bytes_done,
            part_bytes_done: None,
            flush_destination: true,
        },
    )
    .await
}

async fn copy_n_async_tracked<R, W>(
    src: &mut R,
    dst: &mut W,
    limit: u64,
    buffer_size: usize,
    cancel: &AtomicBool,
    paused: &AtomicBool,
    pause_gate: Option<&PauseGate>,
    bytes_done: &AtomicU64,
    part_bytes_done: &AtomicU64,
) -> AppResult<()>
where
    R: tokio::io::AsyncRead + Unpin + ?Sized,
    W: tokio::io::AsyncWrite + Unpin + ?Sized,
{
    copy_n_async_inner(
        src,
        dst,
        limit,
        CopyAsyncOptions {
            buffer_size,
            cancel,
            paused,
            pause_gate,
            bytes_done,
            part_bytes_done: Some(part_bytes_done),
            flush_destination: true,
        },
    )
    .await
}

#[cfg(test)]
pub(super) async fn copy_n_async_without_flush<R, W>(
    src: &mut R,
    dst: &mut W,
    limit: u64,
    buffer_size: usize,
    cancel: &AtomicBool,
    paused: &AtomicBool,
    bytes_done: &AtomicU64,
) -> AppResult<()>
where
    R: tokio::io::AsyncRead + Unpin + ?Sized,
    W: tokio::io::AsyncWrite + Unpin + ?Sized,
{
    copy_n_async_inner(
        src,
        dst,
        limit,
        CopyAsyncOptions {
            buffer_size,
            cancel,
            paused,
            pause_gate: None,
            bytes_done,
            part_bytes_done: None,
            flush_destination: false,
        },
    )
    .await
}

async fn copy_n_async_without_flush_tracked<R, W>(
    src: &mut R,
    dst: &mut W,
    limit: u64,
    buffer_size: usize,
    cancel: &AtomicBool,
    paused: &AtomicBool,
    pause_gate: Option<&PauseGate>,
    bytes_done: &AtomicU64,
    part_bytes_done: &AtomicU64,
) -> AppResult<()>
where
    R: tokio::io::AsyncRead + Unpin + ?Sized,
    W: tokio::io::AsyncWrite + Unpin + ?Sized,
{
    copy_n_async_inner(
        src,
        dst,
        limit,
        CopyAsyncOptions {
            buffer_size,
            cancel,
            paused,
            pause_gate,
            bytes_done,
            part_bytes_done: Some(part_bytes_done),
            flush_destination: false,
        },
    )
    .await
}

struct CopyAsyncOptions<'a> {
    buffer_size: usize,
    cancel: &'a AtomicBool,
    paused: &'a AtomicBool,
    pause_gate: Option<&'a PauseGate>,
    bytes_done: &'a AtomicU64,
    part_bytes_done: Option<&'a AtomicU64>,
    flush_destination: bool,
}

pub(super) fn read_chunk_len(remaining: u64, buffer_len: usize) -> usize {
    remaining.min(buffer_len as u64) as usize
}

async fn copy_n_async_inner<R, W>(
    src: &mut R,
    dst: &mut W,
    limit: u64,
    options: CopyAsyncOptions<'_>,
) -> AppResult<()>
where
    R: tokio::io::AsyncRead + Unpin + ?Sized,
    W: tokio::io::AsyncWrite + Unpin + ?Sized,
{
    let CopyAsyncOptions {
        buffer_size,
        cancel,
        paused,
        pause_gate,
        bytes_done,
        part_bytes_done,
        flush_destination,
    } = options;
    let mut buffer = vec![0u8; buffer_size];
    let mut remaining = limit;
    let io_timeout = Duration::from_secs(SFTP_REQUEST_TIMEOUT_SECS);
    while remaining > 0 {
        // wait_while_paused 仅在 paused 时才检查 cancel；这里加一次直查
        // 让外部 task 因兄弟任务失败而被 cancel 的场景能快速退出。
        if cancel.load(Ordering::Relaxed) {
            return Err(AppError::Remote("传输已取消".to_string()));
        }
        if let Some(gate) = pause_gate {
            gate.wait_if_paused().await?;
        } else {
            wait_while_paused(paused, cancel).await?;
        }

        let to_read = read_chunk_len(remaining, buffer.len());
        let read = timeout(io_timeout, src.read(&mut buffer[..to_read]))
            .await
            .map_err(|_| AppError::Remote("传输读取超时（连接可能已中断）".to_string()))?
            .map_err(remote_error)?;
        if read == 0 {
            return Err(AppError::Remote(format!(
                "远端文件提前结束：还差 {} 字节",
                remaining
            )));
        }
        if let Some(gate) = pause_gate {
            gate.wait_if_paused().await?;
        } else {
            wait_while_paused(paused, cancel).await?;
        }
        checked_destination_io(
            dst.write_all(&buffer[..read]),
            io_timeout,
            "传输写入超时（连接可能已中断）",
            part_bytes_done.unwrap_or(bytes_done),
        )
        .await?;
        bytes_done.fetch_add(read as u64, Ordering::Relaxed);
        if let Some(part_bytes_done) = part_bytes_done {
            part_bytes_done.fetch_add(read as u64, Ordering::Relaxed);
        }
        remaining -= read as u64;
    }
    if flush_destination {
        checked_destination_io(
            dst.flush(),
            io_timeout,
            "传输刷盘超时（连接可能已中断）",
            part_bytes_done.unwrap_or(bytes_done),
        )
        .await?;
    }
    Ok(())
}

/// 多 File handle 并行上传，用于提升大文件上传吞吐。
///
/// 限制：只用于 `resume_from == 0` 的完整上传。调用方已负责 overwrite 检查；
/// 这里先把远端文件截断到 0，再由每个 part 按范围 seek 写入。
async fn run_parallel_upload(options: ParallelTransferOptions<'_>) -> AppResult<()> {
    let ParallelTransferOptions {
        runtime,
        app,
        info,
        request,
        sftp_record,
        total_size: local_size,
        buffer_size,
        parts,
        cancel,
        paused,
        pause_gate,
    } = options;
    sftp_record.wait_for_transfer_pool().await;
    {
        let init_sftp = sftp_record.next_transfer_session().await;
        let mut remote = init_sftp
            .open_with_flags(
                request.remote_path.clone(),
                OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
            )
            .await
            .map_err(remote_error)?;
        remote.shutdown().await.map_err(remote_error)?;
    }

    let bytes_done = Arc::new(AtomicU64::new(0));
    let ticker = spawn_progress_ticker(
        runtime,
        app,
        &info.transfer_id,
        &bytes_done,
        &cancel,
        &paused,
    );

    let chunk_size = local_size / parts;
    let mut workers = Vec::with_capacity(parts as usize);
    let part_progress = (0..parts)
        .map(|_| Arc::new(AtomicU64::new(0)))
        .collect::<Vec<_>>();

    log::info!(
        "并行上传启动：{} 字节 / {} 路 (chunk≈{} 字节)",
        local_size,
        parts,
        chunk_size
    );

    for i in 0..parts {
        let (start, len) = parallel_part_range(local_size, parts, i);

        let task_sftp = sftp_record.next_transfer_session().await;
        let task_local_path = request.local_path.clone();
        let task_remote_path = request.remote_path.clone();
        let task_cancel = cancel.clone();
        let task_paused = paused.clone();
        let task_pause_gate = pause_gate.clone();
        let task_bytes_done = bytes_done.clone();
        let task_part_bytes_done = part_progress[i as usize].clone();

        workers.push(async move {
            let result: AppResult<()> = async {
                let mut local_file = File::open(&task_local_path).await.map_err(remote_error)?;
                if start > 0 {
                    local_file
                        .seek(SeekFrom::Start(start))
                        .await
                        .map_err(remote_error)?;
                }

                let mut remote_file = task_sftp
                    .open_with_flags(task_remote_path, OpenFlags::CREATE | OpenFlags::WRITE)
                    .await
                    .map_err(remote_error)?;
                if start > 0 {
                    remote_file
                        .seek(SeekFrom::Start(start))
                        .await
                        .map_err(remote_error)?;
                }

                let copy_result = copy_n_async_without_flush_tracked(
                    &mut local_file,
                    &mut remote_file,
                    len,
                    buffer_size,
                    &task_cancel,
                    &task_paused,
                    Some(&task_pause_gate),
                    &task_bytes_done,
                    &task_part_bytes_done,
                )
                .await;
                // 无论分片是否中途取消，先执行 shutdown 排空已发出的 WRITE ACK；
                // 若排空失败则归零该分片可续传计数，彻底避免未落盘尾部被 set_metadata 补零损坏。
                let shutdown_result = timeout(
                    Duration::from_secs(SFTP_REQUEST_TIMEOUT_SECS),
                    remote_file.shutdown(),
                )
                .await
                .map_err(|_| AppError::Remote("关闭远端文件句柄超时".to_string()))
                .and_then(|res| res.map_err(remote_error));
                if shutdown_result.is_err() {
                    task_part_bytes_done.store(0, Ordering::Relaxed);
                }
                copy_result?;
                shutdown_result
            }
            .await;

            if result.is_err() {
                task_cancel.store(true, Ordering::Relaxed);
            }
            result
        });
    }

    let mut first_error: Option<AppError> = None;
    for result in futures_util::future::join_all(workers).await {
        if let Err(error) = result {
            if first_error.is_none() {
                first_error = Some(error);
            }
        }
    }

    ticker.stop().await;

    if let Some(error) = first_error {
        let resumable_prefix = contiguous_parallel_prefix(local_size, parts, &part_progress);
        let mut metadata = FileAttributes::empty();
        metadata.size = Some(resumable_prefix);
        let truncate_result = sftp_record
            .next_transfer_session()
            .await
            .set_metadata(request.remote_path.clone(), metadata)
            .await;
        if let Err(truncate_error) = truncate_result {
            log::warn!(
                "failed to truncate interrupted parallel upload staging file: {truncate_error}"
            );
            let cleanup_sftp = sftp_record.next_transfer_session().await;
            let _ = remove_remote_staging(&cleanup_sftp, &request.remote_path).await;
        } else {
            runtime
                .confirm_transfer_prefix(&info.transfer_id, resumable_prefix)
                .await;
        }
        return Err(error);
    }

    // 各分片 shutdown 只等待 WRITE ACK 并关闭 handle；所有分片结束后统一
    // 做一次 fsync，避免 OpenSSH 上每个分片各触发一次昂贵的整文件落盘。
    let sync_sftp = sftp_record.next_transfer_session().await;
    let mut sync_file = sync_sftp
        .open_with_flags(request.remote_path.clone(), OpenFlags::WRITE)
        .await
        .map_err(remote_error)?;
    sync_file.sync_all().await.map_err(remote_error)?;
    sync_file.shutdown().await.map_err(remote_error)?;

    let verify_sftp = sftp_record.next_transfer_session().await;
    let remote_size = verify_sftp
        .metadata(request.remote_path.clone())
        .await
        .map_err(remote_error)?
        .len();
    if remote_size != local_size {
        return Err(AppError::Remote(format!(
            "并行上传校验失败：远端大小 {} 字节，本地大小 {} 字节",
            remote_size, local_size
        )));
    }

    let final_bytes = bytes_done.load(Ordering::Relaxed);
    emit_transfer_progress(runtime, app, &info.transfer_id, final_bytes, 0.0).await;
    Ok(())
}

/// 多 File handle 并行下载，用于提升大文件下载吞吐。
///
/// 限制：调用方需保证 `remote_size > 0` 且无续传需求（resume_from == 0）。
/// 任一 part 失败会立即 `cancel.store(true)` 让兄弟 task 自然退出，
/// 主线程汇总并返回首个真实错误。
async fn run_parallel_download(options: ParallelTransferOptions<'_>) -> AppResult<()> {
    let ParallelTransferOptions {
        runtime,
        app,
        info,
        request,
        sftp_record,
        total_size: remote_size,
        buffer_size,
        parts,
        cancel,
        paused,
        pause_gate,
    } = options;
    sftp_record.wait_for_transfer_pool().await;
    // 1) 预分配本地文件：File::create 截断 + set_len 拓展到目标长度。
    //    随后 drop 原始 handle，每个 task 用 OpenOptions 各自重新打开
    //    （Windows 默认 share_mode 允许多写者，每 handle 自带 seek 位置）。
    {
        let local = File::create(&request.local_path)
            .await
            .map_err(remote_error)?;
        local.set_len(remote_size).await.map_err(remote_error)?;
        // 显式 drop：关闭 handle，避免后续 OpenOptions 与之竞争。
        drop(local);
    }

    let bytes_done = Arc::new(AtomicU64::new(0));
    let ticker = spawn_progress_ticker(
        runtime,
        app,
        &info.transfer_id,
        &bytes_done,
        &cancel,
        &paused,
    );

    let chunk_size = remote_size / parts;
    let mut workers = Vec::with_capacity(parts as usize);
    let part_progress = (0..parts)
        .map(|_| Arc::new(AtomicU64::new(0)))
        .collect::<Vec<_>>();

    log::info!(
        "并行下载启动：{} 字节 / {} 路 (chunk≈{} 字节)",
        remote_size,
        parts,
        chunk_size
    );

    for i in 0..parts {
        let (start, len) = parallel_part_range(remote_size, parts, i);

        // 每个 task 抓一个 transfer 池里的 SftpSession（轮询）。
        // 池里只有 1 个时多 task 共用同一 session，仍可借多 File handle 并行；
        // 池满（4 个）时各 task 拿到独立 session，并行更彻底。
        let task_sftp = sftp_record.next_transfer_session().await;
        let task_remote_path = request.remote_path.clone();
        let task_local_path = request.local_path.clone();
        let task_cancel = cancel.clone();
        let task_paused = paused.clone();
        let task_pause_gate = pause_gate.clone();
        let task_bytes_done = bytes_done.clone();
        let task_part_bytes_done = part_progress[i as usize].clone();

        workers.push(async move {
            let result: AppResult<()> = async {
                let mut remote_file = task_sftp
                    .open(task_remote_path)
                    .await
                    .map_err(remote_error)?;
                if start > 0 {
                    remote_file
                        .seek(SeekFrom::Start(start))
                        .await
                        .map_err(remote_error)?;
                }
                remote_file.set_read_limit(len).map_err(remote_error)?;

                let mut local_file = OpenOptions::new()
                    .write(true)
                    .open(&task_local_path)
                    .await
                    .map_err(remote_error)?;
                if start > 0 {
                    local_file
                        .seek(SeekFrom::Start(start))
                        .await
                        .map_err(remote_error)?;
                }
                // 使用 1 MiB 内存写缓冲聚合细碎 SFTP Data 包，大幅减少 Windows WriteFile/spawn_blocking 次数。
                let mut local_writer =
                    BufWriter::with_capacity(LOCAL_DOWNLOAD_BUF_CAPACITY, local_file);

                let copy_result = copy_n_async_tracked(
                    &mut remote_file,
                    &mut local_writer,
                    len,
                    buffer_size,
                    &task_cancel,
                    &task_paused,
                    Some(&task_pause_gate),
                    &task_bytes_done,
                    &task_part_bytes_done,
                )
                .await;
                if copy_result.is_err() && local_writer.flush().await.is_err() {
                    // A buffered write is not a durable prefix if flushing it failed.
                    task_part_bytes_done.store(0, Ordering::Relaxed);
                }
                copy_result?;
                remote_file.shutdown().await.map_err(remote_error)
            }
            .await;

            // 任一 task 出错 → 拉取 cancel，让兄弟 task 在下次循环检测时自然退出。
            if result.is_err() {
                task_cancel.store(true, Ordering::Relaxed);
            }
            result
        });
    }

    let mut first_error: Option<AppError> = None;
    for result in futures_util::future::join_all(workers).await {
        if let Err(error) = result {
            if first_error.is_none() {
                first_error = Some(error);
            }
        }
    }

    ticker.stop().await;

    if let Some(error) = first_error {
        let resumable_prefix = contiguous_parallel_prefix(remote_size, parts, &part_progress);
        let truncate_result = match OpenOptions::new()
            .write(true)
            .open(&request.local_path)
            .await
        {
            Ok(file) => match file.set_len(resumable_prefix).await {
                Ok(()) => file.sync_data().await,
                Err(error) => Err(error),
            },
            Err(error) => Err(error),
        };
        if let Err(truncate_error) = truncate_result {
            log::warn!(
                "failed to truncate interrupted parallel download staging file: {truncate_error}"
            );
            let _ = remove_local_staging(&request.local_path).await;
        } else {
            runtime
                .confirm_transfer_prefix(&info.transfer_id, resumable_prefix)
                .await;
        }
        return Err(error);
    }

    let final_bytes = bytes_done.load(Ordering::Relaxed);
    emit_transfer_progress(runtime, app, &info.transfer_id, final_bytes, 0.0).await;
    Ok(())
}

fn parallel_part_range(total_size: u64, parts: u64, index: u64) -> (u64, u64) {
    let chunk_size = total_size / parts;
    let start = index * chunk_size;
    let len = if index == parts - 1 {
        total_size - start
    } else {
        chunk_size
    };
    (start, len)
}

fn contiguous_parallel_prefix(total_size: u64, parts: u64, progress: &[Arc<AtomicU64>]) -> u64 {
    let mut prefix = 0;
    for index in 0..parts {
        let (_, part_len) = parallel_part_range(total_size, parts, index);
        let completed = progress[index as usize]
            .load(Ordering::Acquire)
            .min(part_len);
        prefix += completed;
        if completed < part_len {
            break;
        }
    }
    prefix
}

#[cfg(test)]
mod tests {
    use super::{
        cleanup_transfer_staging, contiguous_parallel_prefix, copy_async, copy_async_limited,
        prepare_local_staging, read_chunk_len, sync_and_replace_local, transfer_staging_path,
        TransferSourceState,
    };
    use crate::errors::AppError;
    use crate::remote::{TransferDirection, TransferRequest};
    use std::sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    };
    use tempfile::tempdir;
    use tokio::io::{repeat, sink, AsyncReadExt};

    #[tokio::test]
    async fn limited_copy_accepts_exact_limit_and_counts_bytes() {
        let mut source = repeat(1).take(4);
        let mut destination = sink();
        let cancel = AtomicBool::new(false);
        let paused = AtomicBool::new(false);
        let bytes_done = AtomicU64::new(0);

        copy_async_limited(
            &mut source,
            &mut destination,
            2,
            &cancel,
            &paused,
            &bytes_done,
            4,
        )
        .await
        .unwrap();

        assert_eq!(bytes_done.load(Ordering::Relaxed), 4);
    }

    #[tokio::test]
    async fn limited_copy_rejects_chunked_input_beyond_limit_before_writing_extra_bytes() {
        let mut source = repeat(1).take(5);
        let mut destination = sink();
        let cancel = AtomicBool::new(false);
        let paused = AtomicBool::new(false);
        let bytes_done = AtomicU64::new(0);

        let error = copy_async_limited(
            &mut source,
            &mut destination,
            2,
            &cancel,
            &paused,
            &bytes_done,
            4,
        )
        .await
        .unwrap_err();

        assert!(matches!(error, AppError::InvalidInput(_)));
        assert_eq!(bytes_done.load(Ordering::Relaxed), 4);
    }

    #[tokio::test]
    async fn copy_stops_when_canceled_even_if_not_paused() {
        let mut source = repeat(1).take(4);
        let mut destination = sink();
        let cancel = AtomicBool::new(true);
        let paused = AtomicBool::new(false);
        let bytes_done = AtomicU64::new(0);

        let error = copy_async(
            &mut source,
            &mut destination,
            2,
            &cancel,
            &paused,
            &bytes_done,
        )
        .await
        .unwrap_err();

        assert!(matches!(error, AppError::Remote(message) if message == "传输已取消"));
        assert_eq!(bytes_done.load(Ordering::Relaxed), 0);
    }

    #[tokio::test]
    async fn download_staging_cleanup_does_not_require_a_live_sftp_record() {
        let directory = tempdir().unwrap();
        let staging = directory.path().join(".helm-transfer-1.part");
        tokio::fs::write(&staging, b"partial").await.unwrap();

        cleanup_transfer_staging(
            &TransferDirection::Download,
            &staging.to_string_lossy(),
            None,
        )
        .await;

        assert!(!staging.exists());
    }

    #[test]
    fn chunk_length_handles_values_larger_than_32_bit_usize() {
        assert_eq!(
            read_chunk_len(u32::MAX as u64 + 1, 1024 * 1024),
            1024 * 1024
        );
        assert_eq!(read_chunk_len(17, 1024), 17);
    }

    #[test]
    fn interrupted_parallel_transfer_keeps_only_the_contiguous_prefix() {
        let progress = [4, 2, 4, 4]
            .into_iter()
            .map(|value| Arc::new(AtomicU64::new(value)))
            .collect::<Vec<_>>();

        assert_eq!(contiguous_parallel_prefix(16, 4, &progress), 6);
    }

    #[tokio::test]
    async fn local_resume_keeps_valid_partial_and_resets_invalid_staging() {
        let directory = tempdir().unwrap();
        let staging = directory.path().join(".helm-resume.part");
        tokio::fs::write(&staging, b"partial").await.unwrap();

        assert_eq!(
            prepare_local_staging(&staging.to_string_lossy(), 32, 7)
                .await
                .unwrap(),
            7,
        );
        assert!(staging.exists());

        assert_eq!(
            prepare_local_staging(&staging.to_string_lossy(), 4, 7)
                .await
                .unwrap(),
            0,
        );
        assert!(!staging.exists());
    }

    #[tokio::test]
    async fn rejected_write_invalidates_the_entire_pending_prefix() {
        let progress = AtomicU64::new(4096);
        let rejected = async { Err(std::io::Error::other("write failed")) };
        assert!(super::checked_destination_io(
            rejected,
            std::time::Duration::from_secs(1),
            "timeout",
            &progress
        )
        .await
        .is_err());
        assert_eq!(progress.load(Ordering::Relaxed), 0);
    }

    #[tokio::test]
    async fn preallocated_download_without_a_matching_checkpoint_restarts() {
        let directory = tempdir().unwrap();
        let staging = directory.path().join(".helm-incomplete.part");
        let size = 16 * 1024 * 1024;
        for confirmed in [0, 4096] {
            tokio::fs::write(&staging, vec![7; 4096]).await.unwrap();
            let file = tokio::fs::OpenOptions::new()
                .write(true)
                .open(&staging)
                .await
                .unwrap();
            file.set_len(size).await.unwrap();
            drop(file);
            assert_eq!(
                prepare_local_staging(&staging.to_string_lossy(), size, confirmed)
                    .await
                    .unwrap(),
                0
            );
            assert!(!staging.exists());
        }
    }

    #[test]
    fn staging_path_is_stable_and_uses_a_short_hidden_name() {
        let request = TransferRequest {
            sftp_id: "sftp-1".to_string(),
            direction: TransferDirection::Upload,
            local_path: "C:/very/long/source.bin".to_string(),
            remote_path: "/tmp/target.bin".to_string(),
            overwrite: false,
            accelerated: false,
            resume_bytes: 0,
        };
        let source = TransferSourceState {
            bytes_total: 42,
            modified_marker: "123:456".to_string(),
        };

        let first = transfer_staging_path(&request, "session-1", &source);
        let second = transfer_staging_path(&request, "session-1", &source);

        assert_eq!(first, second);
        assert!(first.starts_with("/tmp/.helm-"));
        assert!(first.ends_with(".part"));
        assert!(first.len() < 80);
    }

    #[tokio::test]
    async fn local_no_overwrite_commit_preserves_racing_target() {
        let directory = tempdir().unwrap();
        let staging = directory.path().join(".helm-race.part");
        let target = directory.path().join("target.bin");
        tokio::fs::write(&staging, b"new").await.unwrap();
        tokio::fs::write(&target, b"old").await.unwrap();

        let error =
            sync_and_replace_local(&staging.to_string_lossy(), &target.to_string_lossy(), false)
                .await
                .unwrap_err();

        assert!(matches!(error, AppError::TransferNeedsOverwrite(_)));
        assert_eq!(tokio::fs::read(&target).await.unwrap(), b"old");
        assert_eq!(tokio::fs::read(&staging).await.unwrap(), b"new");
    }
}
