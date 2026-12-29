use std::{
    io::{Cursor, ErrorKind, Read, Write},
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

use bytes::Bytes;
use chrono::{DateTime, Duration as ChronoDuration, FixedOffset, TimeZone, Utc};
use hmac::{Hmac, Mac};
use reqwest::{
    header::{HeaderMap, HeaderValue, AUTHORIZATION, HOST},
    Method,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use url::Url;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

use crate::{
    config::{
        BackupRecord, BackupSettings, CloudBackupSettings, S3BackupConfig, WebdavBackupConfig,
    },
    errors::{AppError, AppResult},
    http_client::{http_client, send_with_retry},
    vault::VaultStore,
};

type HmacSha256 = Hmac<Sha256>;
const BACKUP_PAYLOAD_NAME: &str = "vault.rpvault";
const BACKUP_MANIFEST_NAME: &str = "manifest.json";
const CLOUD_LIST_TIMEOUT: Duration = Duration::from_secs(30);
const CLOUD_TRANSFER_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, PartialEq)]
pub enum BackupCleanupTarget {
    Local(PathBuf),
    Webdav {
        config: WebdavBackupConfig,
        target: String,
    },
    S3 {
        config: S3BackupConfig,
        key: String,
    },
}

pub fn backup_file_name() -> String {
    let beijing = beijing_now();
    let unique = uuid::Uuid::new_v4().simple().to_string();
    format!(
        "HelM-backup-{}-{}-BJT.zip",
        beijing.format("%Y%m%d-%H%M%S-%6f"),
        &unique[..8]
    )
}

pub async fn remove_backup_target_best_effort(target: BackupCleanupTarget, context: &str) {
    if let Err(error) = remove_backup_target(target).await {
        log::warn!("failed to remove backup target after {context}: {error}");
    }
}

pub async fn remove_backup_target(target: BackupCleanupTarget) -> AppResult<()> {
    match &target {
        BackupCleanupTarget::Local(path) => match tokio::fs::remove_file(path).await {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(error) => Err(AppError::Io(error.to_string())),
        },
        BackupCleanupTarget::Webdav { config, target } => delete_webdav(config, target).await,
        BackupCleanupTarget::S3 { config, key } => delete_s3(config, key).await,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BackupManifest {
    app: &'static str,
    format: &'static str,
    version: u16,
    created_at: String,
    timezone: &'static str,
    payload: &'static str,
}

#[derive(Clone)]
pub struct BackupRunPlan {
    pub settings: BackupSettings,
    pub vault_path: PathBuf,
    pub file_name: String,
    pub existing_records: Vec<BackupRecord>,
}

pub fn prepare_backup_run(store: &VaultStore) -> AppResult<BackupRunPlan> {
    store.ensure_unlocked()?;
    let snapshot = store.snapshot()?;
    Ok(BackupRunPlan {
        settings: snapshot.data.settings.backup,
        vault_path: store.vault_file_path(),
        file_name: backup_file_name(),
        existing_records: snapshot.data.backup_records,
    })
}

pub async fn build_backup_package(vault_bytes: Vec<u8>) -> AppResult<Vec<u8>> {
    tokio::task::spawn_blocking(move || build_backup_package_sync(&vault_bytes))
        .await
        .map_err(|error| AppError::Io(format!("备份打包任务失败: {error}")))?
}

pub async fn run_configured_backup(plan: &BackupRunPlan) -> AppResult<Vec<BackupRecord>> {
    run_backup(plan, None, false).await
}

pub async fn run_auto_backup(
    plan: &BackupRunPlan,
    target_kinds: &[String],
) -> AppResult<Vec<BackupRecord>> {
    run_backup(plan, Some(target_kinds), true).await
}

async fn run_backup(
    plan: &BackupRunPlan,
    target_kinds: Option<&[String]>,
    automatic: bool,
) -> AppResult<Vec<BackupRecord>> {
    let bytes = tokio::fs::read(&plan.vault_path)
        .await
        .map_err(|e| AppError::Io(e.to_string()))?;
    let package = build_backup_package(bytes).await?;
    let size = package.len() as u64;
    let mut outcomes = Vec::new();

    if (!automatic || plan.settings.auto_enabled) && target_selected(target_kinds, "local") {
        if let Some(directory) = configured_local_backup_directory(&plan.settings) {
            outcomes.push(write_local_backup(&directory, &plan.file_name, &package, size).await);
        }
    }
    if (!automatic || plan.settings.cloud.auto_enabled)
        && target_selected(target_kinds, &plan.settings.cloud.kind)
        && configured_cloud_backup(&plan.settings.cloud)
    {
        outcomes.push(upload_cloud_backup(&plan.settings.cloud, &plan.file_name, package).await);
    }
    if outcomes.is_empty() {
        return Err(AppError::InvalidInput(
            "请先配置本地备份目录或云端备份".to_string(),
        ));
    }

    Ok(outcomes)
}

pub async fn merge_configured_backup_records(
    plan: &BackupRunPlan,
    backup_outcomes: Vec<BackupRecord>,
) -> Vec<BackupRecord> {
    let mut records = match list_configured_backup_records(&plan.settings).await {
        Ok(mut listed) => {
            // A storage listing only contains successful backups.
            listed.extend(
                plan.existing_records
                    .iter()
                    .filter(|r| r.status == "failed")
                    .cloned(),
            );
            listed
        }
        Err(error) => {
            log::warn!("failed to refresh configured backup records: {error}");
            plan.existing_records.clone()
        }
    };
    for outcome in backup_outcomes {
        let already_listed = records.iter().any(|record| {
            if outcome.status == "success" {
                record.status == "success"
                    && record.target_kind == outcome.target_kind
                    && record.target_path == outcome.target_path
                    && record.s3_endpoint_id == outcome.s3_endpoint_id
            } else {
                record.id == outcome.id
            }
        });
        if !already_listed {
            records.push(outcome);
        }
    }
    records
}

pub fn configured_local_backup_directory(settings: &BackupSettings) -> Option<PathBuf> {
    settings
        .local_directory
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

pub fn configured_cloud_backup(cloud: &CloudBackupSettings) -> bool {
    match cloud.kind.as_str() {
        "webdav" => !cloud.webdav.endpoint.trim().is_empty(),
        "s3" => {
            !cloud.s3.endpoint.trim().is_empty()
                && !cloud.s3.region.trim().is_empty()
                && !cloud.s3.bucket.trim().is_empty()
                && !cloud.s3.access_key_id.trim().is_empty()
                && !cloud.s3.secret_access_key.trim().is_empty()
        }
        _ => false,
    }
}

pub fn auto_backup_due_target_kinds(
    settings: &BackupSettings,
    records: &[BackupRecord],
) -> Vec<String> {
    let Some(interval) = backup_frequency_duration(&settings.frequency) else {
        return Vec::new();
    };
    let mut target_kinds = Vec::new();
    if settings.auto_enabled && configured_local_backup_directory(settings).is_some() {
        target_kinds.push("local".to_string());
    }
    if settings.cloud.auto_enabled && configured_cloud_backup(&settings.cloud) {
        target_kinds.push(settings.cloud.kind.clone());
    }
    target_kinds
        .into_iter()
        .filter(|target_kind| {
            should_run_target_auto_backup(settings, target_kind, interval, records)
        })
        .collect()
}

fn target_selected(target_kinds: Option<&[String]>, target_kind: &str) -> bool {
    target_kinds
        .map(|kinds| kinds.iter().any(|kind| kind == target_kind))
        .unwrap_or(true)
}

fn should_run_target_auto_backup(
    settings: &BackupSettings,
    target_kind: &str,
    interval: ChronoDuration,
    records: &[BackupRecord],
) -> bool {
    let cutoff = Utc::now() - interval;
    let directory =
        configured_local_backup_directory(settings).and_then(|path| normalize_absolute_path(&path));

    !records.iter().any(|record| {
        record.status == "success"
            && record.target_kind == target_kind
            && DateTime::parse_from_rfc3339(&record.created_at).is_ok_and(|date| date > cutoff)
            && match target_kind {
                "local" => normalize_absolute_path(Path::new(&record.target_path))
                    .and_then(|path| Some(paths_equal(path.parent()?, directory.as_deref()?)))
                    .unwrap_or(false),
                "webdav" => webdav_backup_delete_target(&settings.cloud.webdav, record).is_some(),
                "s3" => s3_backup_delete_key(&settings.cloud.s3, record).is_some(),
                _ => false,
            }
    })
}

fn matches_s3_endpoint(config: &S3BackupConfig, record: &BackupRecord) -> bool {
    record
        .s3_endpoint_id
        .as_deref()
        .is_none_or(|id| id == s3_endpoint_id(config))
}

fn s3_endpoint_id(config: &S3BackupConfig) -> String {
    let endpoint = config.endpoint.trim().trim_end_matches('/');
    let normalized = Url::parse(endpoint)
        .map(|u| u.to_string())
        .unwrap_or_else(|_| endpoint.to_owned());
    format!("{:x}", Sha256::digest(normalized.as_bytes()))
}

fn backup_frequency_duration(frequency: &str) -> Option<ChronoDuration> {
    match frequency {
        "hourly" => Some(ChronoDuration::hours(1)),
        "daily" => Some(ChronoDuration::days(1)),
        "weekly" => Some(ChronoDuration::weeks(1)),
        _ => None,
    }
}

async fn write_local_backup(
    directory: &Path,
    file_name: &str,
    package: &[u8],
    size: u64,
) -> BackupRecord {
    let target = directory.join(file_name);
    let write_result = crate::atomic_file::write_atomic_async(&target, package).await;
    match write_result {
        Ok(()) => BackupRecord::success(
            file_name.to_string(),
            "local",
            target.to_string_lossy().to_string(),
            size,
        ),
        Err(e) => BackupRecord::failed(
            file_name.to_string(),
            "local",
            target.to_string_lossy().to_string(),
            e.to_string(),
        ),
    }
}

fn build_backup_package_sync(vault_bytes: &[u8]) -> AppResult<Vec<u8>> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .unix_permissions(0o600);
    let created_at = beijing_now().to_rfc3339();
    let manifest = BackupManifest {
        app: "HelM",
        format: "helm-backup-package",
        version: 1,
        created_at,
        timezone: "Asia/Shanghai",
        payload: BACKUP_PAYLOAD_NAME,
    };
    writer
        .start_file(BACKUP_MANIFEST_NAME, options)
        .map_err(|error| AppError::Io(error.to_string()))?;
    writer.write_all(&serde_json::to_vec_pretty(&manifest)?)?;
    writer
        .start_file(BACKUP_PAYLOAD_NAME, options)
        .map_err(|error| AppError::Io(error.to_string()))?;
    writer.write_all(vault_bytes)?;
    writer
        .finish()
        .map_err(|error| AppError::Io(error.to_string()))
        .map(|cursor| cursor.into_inner())
}

fn beijing_now() -> DateTime<FixedOffset> {
    let now = Utc::now();
    FixedOffset::east_opt(8 * 3600)
        .map(|offset| offset.from_utc_datetime(&now.naive_utc()))
        .unwrap_or_else(|| now.fixed_offset())
}

pub fn extract_backup_payload(bytes: &[u8]) -> AppResult<Vec<u8>> {
    // The crypto reader performs format/authentication checks once after extraction.
    if bytes.starts_with(b"RPVAULT\0")
        || bytes.iter().copied().find(|b| !b.is_ascii_whitespace()) == Some(b'{')
    {
        return Ok(bytes.to_vec());
    }
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|error| AppError::InvalidInput(format!("备份包无法打开: {error}")))?;
    let mut payload = archive
        .by_name(BACKUP_PAYLOAD_NAME)
        .map_err(|_| AppError::InvalidInput("备份包缺少 vault.rpvault".to_string()))?;
    let mut content = Vec::new();
    payload.read_to_end(&mut content)?;
    Ok(content)
}

pub async fn upload_cloud_backup(
    cloud: &CloudBackupSettings,
    file_name: &str,
    bytes: Vec<u8>,
) -> BackupRecord {
    let size = bytes.len() as u64;
    match cloud.kind.as_str() {
        "webdav" => match upload_webdav(&cloud.webdav, file_name, bytes).await {
            Ok(target) => BackupRecord::success(file_name.to_string(), "webdav", target, size),
            Err(error) => BackupRecord::failed(
                file_name.to_string(),
                "webdav",
                cloud.webdav.endpoint.clone(),
                error.to_string(),
            ),
        },
        "s3" => match upload_s3(&cloud.s3, file_name, bytes).await {
            Ok(target) => BackupRecord {
                s3_endpoint_id: Some(s3_endpoint_id(&cloud.s3)),
                ..BackupRecord::success(file_name.to_string(), "s3", target, size)
            },
            Err(error) => BackupRecord::failed(
                file_name.to_string(),
                "s3",
                cloud.s3.bucket.clone(),
                error.to_string(),
            ),
        },
        _ => BackupRecord::failed(
            file_name.to_string(),
            "cloud",
            String::new(),
            "云端备份类型无效".to_string(),
        ),
    }
}

pub async fn download_cloud_backup(
    cloud: &CloudBackupSettings,
    record: &BackupRecord,
) -> AppResult<Vec<u8>> {
    match record.target_kind.as_str() {
        "webdav" => download_webdav(&cloud.webdav, &record.target_path).await,
        "s3" if matches_s3_endpoint(&cloud.s3, record) => {
            download_s3(&cloud.s3, &record.target_path).await
        }
        "s3" => Err(AppError::InvalidInput(
            "此备份属于其他 S3 服务地址，请切换回原地址后恢复".into(),
        )),
        _ => Err(AppError::InvalidInput(
            "该备份记录不是可下载的云端备份".to_string(),
        )),
    }
}

pub fn backup_cleanup_target(
    settings: &BackupSettings,
    record: &BackupRecord,
) -> Option<BackupCleanupTarget> {
    if record.status != "success" || !is_backup_file(&record.file_name) {
        return None;
    }
    match record.target_kind.as_str() {
        "local" => local_backup_delete_path(settings, record).map(BackupCleanupTarget::Local),
        "webdav" => webdav_backup_delete_target(&settings.cloud.webdav, record).map(|target| {
            BackupCleanupTarget::Webdav {
                config: settings.cloud.webdav.clone(),
                target,
            }
        }),
        "s3" => {
            s3_backup_delete_key(&settings.cloud.s3, record).map(|key| BackupCleanupTarget::S3 {
                config: settings.cloud.s3.clone(),
                key,
            })
        }
        _ => None,
    }
}

pub async fn list_configured_backup_records(
    settings: &BackupSettings,
) -> AppResult<Vec<BackupRecord>> {
    let local_directory = configured_local_backup_directory(settings);
    let cloud = settings.cloud.clone();
    let cloud_configured = configured_cloud_backup(&cloud);

    let local_list = async move {
        match local_directory {
            Some(directory) => list_local_backup_records(directory).await,
            None => Ok(Vec::new()),
        }
    };
    let cloud_list = async move {
        if !cloud_configured {
            return Ok(Vec::new());
        }
        list_cloud_backup_records(&cloud).await
    };

    let (local_records, cloud_records) = tokio::join!(local_list, cloud_list);
    let mut records = local_records?;
    records.extend(cloud_records?);
    records.sort_by(|left, right| right.created_at.cmp(&left.created_at));
    Ok(records)
}

async fn list_local_backup_records(directory: PathBuf) -> AppResult<Vec<BackupRecord>> {
    let mut entries = match tokio::fs::read_dir(&directory).await {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(AppError::Io(error.to_string())),
    };
    let mut records = Vec::new();
    while let Some(entry) = entries
        .next_entry()
        .await
        .map_err(|error| AppError::Io(error.to_string()))?
    {
        let metadata = entry
            .metadata()
            .await
            .map_err(|error| AppError::Io(error.to_string()))?;
        if !metadata.is_file() {
            continue;
        }
        let file_name = entry.file_name().to_string_lossy().to_string();
        if !is_backup_file(&file_name) {
            continue;
        }
        let target_path = entry.path().to_string_lossy().to_string();
        let created_at = metadata
            .modified()
            .ok()
            .map(system_time_to_rfc3339)
            .unwrap_or_else(now_rfc3339);
        records.push(BackupRecord::listed(
            file_name,
            "local",
            target_path,
            metadata.len(),
            created_at,
        ));
    }
    Ok(records)
}

async fn list_cloud_backup_records(cloud: &CloudBackupSettings) -> AppResult<Vec<BackupRecord>> {
    match cloud.kind.as_str() {
        "webdav" => list_webdav_backups(&cloud.webdav).await,
        "s3" => list_s3_backups(&cloud.s3).await,
        _ => Err(AppError::InvalidInput("云端备份类型无效".to_string())),
    }
}

async fn upload_webdav(
    config: &WebdavBackupConfig,
    file_name: &str,
    bytes: Vec<u8>,
) -> AppResult<String> {
    let target = join_remote_url(&config.endpoint, &config.remote_path, file_name)?;
    let client = http_client(CLOUD_TRANSFER_TIMEOUT)?;
    let username = config.username.trim().to_string();
    let password = config.password.clone();
    let body = Bytes::from(bytes);
    let response = send_with_retry("WebDAV 上传", || {
        let request = client.put(&target).body(body.clone());
        if username.is_empty() {
            request
        } else {
            request.basic_auth(username.clone(), Some(password.clone()))
        }
    })
    .await?;
    if !response.status().is_success() {
        return Err(AppError::Remote(format!(
            "WebDAV 上传失败: HTTP {}",
            response.status()
        )));
    }
    Ok(target)
}

async fn download_webdav(config: &WebdavBackupConfig, target: &str) -> AppResult<Vec<u8>> {
    let client = http_client(CLOUD_TRANSFER_TIMEOUT)?;
    let target = target.trim().to_string();
    let username = config.username.trim().to_string();
    let password = config.password.clone();
    let response = send_with_retry("WebDAV 下载", || {
        let request = client.get(&target);
        if username.is_empty() {
            request
        } else {
            request.basic_auth(username.clone(), Some(password.clone()))
        }
    })
    .await?;
    if !response.status().is_success() {
        return Err(AppError::Remote(format!(
            "WebDAV 下载失败: HTTP {}",
            response.status()
        )));
    }
    response
        .bytes()
        .await
        .map(|bytes| bytes.to_vec())
        .map_err(remote_error)
}

async fn delete_webdav(config: &WebdavBackupConfig, target: &str) -> AppResult<()> {
    let client = http_client(CLOUD_TRANSFER_TIMEOUT)?;
    let username = config.username.trim().to_string();
    let password = config.password.clone();
    let response = send_with_retry("WebDAV 删除", || {
        let request = client.delete(target);
        if username.is_empty() {
            request
        } else {
            request.basic_auth(username.clone(), Some(password.clone()))
        }
    })
    .await?;
    if response.status().is_success() || response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(());
    }
    Err(AppError::Remote(format!(
        "WebDAV 删除失败: HTTP {}",
        response.status()
    )))
}

async fn list_webdav_backups(config: &WebdavBackupConfig) -> AppResult<Vec<BackupRecord>> {
    let target = webdav_collection_url(&config.endpoint, &config.remote_path)?;
    let client = http_client(CLOUD_LIST_TIMEOUT)?;
    let method =
        Method::from_bytes(b"PROPFIND").map_err(|error| AppError::Remote(error.to_string()))?;
    let username = config.username.trim().to_string();
    let password = config.password.clone();
    let response = send_with_retry("WebDAV 列表读取", || {
        let request = client
            .request(method.clone(), &target)
            .header("Depth", "1")
            .body(r#"<?xml version="1.0"?><propfind xmlns="DAV:"><prop><getcontentlength/><getlastmodified/></prop></propfind>"#);
        if username.is_empty() {
            request
        } else {
            request.basic_auth(username.clone(), Some(password.clone()))
        }
    })
    .await?;
    if !response.status().is_success() {
        return Err(AppError::Remote(format!(
            "WebDAV 列表读取失败: HTTP {}",
            response.status()
        )));
    }
    let text = response.text().await.map_err(remote_error)?;
    let mut records = Vec::new();
    for block in xml_blocks(&text, "response") {
        let Some(href) = xml_text(block, "href") else {
            continue;
        };
        let file_name = file_name_from_path(&href);
        if !is_backup_file(&file_name) {
            continue;
        }
        let size = xml_text(block, "getcontentlength")
            .and_then(|value| value.trim().parse::<u64>().ok())
            .unwrap_or(0);
        let created_at = xml_text(block, "getlastmodified")
            .and_then(|value| DateTime::parse_from_rfc2822(value.trim()).ok())
            .map(|value| value.with_timezone(&Utc).to_rfc3339())
            .unwrap_or_else(now_rfc3339);
        let target_path = if href.starts_with("http://") || href.starts_with("https://") {
            href
        } else {
            join_remote_url(&config.endpoint, &config.remote_path, &file_name)?
        };
        records.push(BackupRecord::listed(
            file_name,
            "webdav",
            target_path,
            size,
            created_at,
        ));
    }
    Ok(records)
}

async fn upload_s3(config: &S3BackupConfig, file_name: &str, bytes: Vec<u8>) -> AppResult<String> {
    let key = join_object_key(&config.prefix, file_name);
    let (url, canonical_uri, host) = s3_url(config, &key)?;
    let body = Bytes::from(bytes);
    let payload_hash = hex::encode(Sha256::digest(&body));
    let headers = s3_signed_headers(config, "PUT", &canonical_uri, "", &host, &payload_hash)?;

    let client = http_client(CLOUD_TRANSFER_TIMEOUT)?;
    let response = send_with_retry("S3 上传", || {
        client
            .put(url.as_str())
            .headers(headers.clone())
            .body(body.clone())
    })
    .await?;
    if !response.status().is_success() {
        return Err(AppError::Remote(format!(
            "S3 上传失败: HTTP {}",
            response.status()
        )));
    }
    Ok(format!("s3://{}/{}", config.bucket.trim(), key))
}

async fn download_s3(config: &S3BackupConfig, target_path: &str) -> AppResult<Vec<u8>> {
    let key = s3_key_from_target(config, target_path)?;
    let (url, canonical_uri, host) = s3_url(config, &key)?;
    let payload_hash = hex::encode(Sha256::digest([]));
    let headers = s3_signed_headers(config, "GET", &canonical_uri, "", &host, &payload_hash)?;

    let client = http_client(CLOUD_TRANSFER_TIMEOUT)?;
    let response = send_with_retry("S3 下载", || {
        client.get(url.as_str()).headers(headers.clone())
    })
    .await?;
    if !response.status().is_success() {
        return Err(AppError::Remote(format!(
            "S3 下载失败: HTTP {}",
            response.status()
        )));
    }
    response
        .bytes()
        .await
        .map(|bytes| bytes.to_vec())
        .map_err(remote_error)
}

async fn delete_s3(config: &S3BackupConfig, key: &str) -> AppResult<()> {
    let (url, canonical_uri, host) = s3_url(config, key)?;
    let payload_hash = hex::encode(Sha256::digest([]));
    let headers = s3_signed_headers(config, "DELETE", &canonical_uri, "", &host, &payload_hash)?;
    let client = http_client(CLOUD_TRANSFER_TIMEOUT)?;
    let response = send_with_retry("S3 删除", || {
        client.delete(url.as_str()).headers(headers.clone())
    })
    .await?;
    if response.status().is_success() || response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(());
    }
    Err(AppError::Remote(format!(
        "S3 删除失败: HTTP {}",
        response.status()
    )))
}

async fn list_s3_backups(config: &S3BackupConfig) -> AppResult<Vec<BackupRecord>> {
    const MAX_S3_LIST_PAGES: usize = 50;
    let (base_url, canonical_uri, host) = s3_bucket_url(config)?;
    let prefix = config.prefix.trim().trim_matches('/');
    let prefix = if prefix.is_empty() {
        String::new()
    } else {
        format!("{}/", prefix)
    };
    let payload_hash = hex::encode(Sha256::digest([]));
    let client = http_client(CLOUD_LIST_TIMEOUT)?;
    let endpoint_id = s3_endpoint_id(config);
    let mut records = Vec::new();
    let mut continuation_token: Option<String> = None;

    for _ in 0..MAX_S3_LIST_PAGES {
        let mut url = base_url.clone();
        {
            // 按字典序拼接查询参数以严格符合 AWS SigV4 CanonicalQueryString 要求。
            let mut pairs = url.query_pairs_mut();
            if let Some(token) = continuation_token.as_deref() {
                pairs.append_pair("continuation-token", token);
            }
            pairs.append_pair("list-type", "2");
            pairs.append_pair("prefix", &prefix);
        }
        let canonical_query = url.query().unwrap_or_default().to_string();
        let headers = s3_signed_headers(
            config,
            "GET",
            &canonical_uri,
            &canonical_query,
            &host,
            &payload_hash,
        )?;

        let response = send_with_retry("S3 列表读取", || {
            client.get(url.as_str()).headers(headers.clone())
        })
        .await?;
        if !response.status().is_success() {
            return Err(AppError::Remote(format!(
                "S3 列表读取失败: HTTP {}",
                response.status()
            )));
        }
        let text = response.text().await.map_err(remote_error)?;
        for block in xml_blocks(&text, "Contents") {
            let Some(key) = xml_text(block, "Key") else {
                continue;
            };
            let file_name = file_name_from_path(&key);
            if !is_backup_file(&file_name) {
                continue;
            }
            let size = xml_text(block, "Size")
                .and_then(|value| value.trim().parse::<u64>().ok())
                .unwrap_or(0);
            let created_at = xml_text(block, "LastModified")
                .and_then(|value| DateTime::parse_from_rfc3339(value.trim()).ok())
                .map(|value| value.with_timezone(&Utc).to_rfc3339())
                .unwrap_or_else(now_rfc3339);
            let target_path = format!("s3://{}/{}", config.bucket.trim(), key);
            records.push(BackupRecord {
                s3_endpoint_id: Some(endpoint_id.clone()),
                ..BackupRecord::listed(file_name, "s3", target_path, size, created_at)
            });
        }

        let is_truncated = xml_text(&text, "IsTruncated")
            .map(|value| value.eq_ignore_ascii_case("true"))
            .unwrap_or(false);
        if !is_truncated {
            break;
        }
        let Some(next_token) =
            xml_text(&text, "NextContinuationToken").filter(|value| !value.is_empty())
        else {
            break;
        };
        continuation_token = Some(next_token);
    }
    Ok(records)
}

fn join_remote_url(endpoint: &str, remote_path: &str, file_name: &str) -> AppResult<String> {
    let endpoint = endpoint.trim().trim_end_matches('/');
    if endpoint.is_empty() {
        return Err(AppError::InvalidInput("WebDAV 地址不能为空".to_string()));
    }
    let remote_path = remote_path.trim().trim_matches('/');
    if remote_path.is_empty() {
        Ok(format!("{}/{}", endpoint, file_name))
    } else {
        Ok(format!("{}/{}/{}", endpoint, remote_path, file_name))
    }
}

fn webdav_collection_url(endpoint: &str, remote_path: &str) -> AppResult<String> {
    let endpoint = endpoint.trim().trim_end_matches('/');
    if endpoint.is_empty() {
        return Err(AppError::InvalidInput("WebDAV 地址不能为空".to_string()));
    }
    let remote_path = remote_path.trim().trim_matches('/');
    if remote_path.is_empty() {
        Ok(format!("{}/", endpoint))
    } else {
        Ok(format!("{}/{}/", endpoint, remote_path))
    }
}

fn join_object_key(prefix: &str, file_name: &str) -> String {
    let prefix = prefix.trim().trim_matches('/');
    if prefix.is_empty() {
        file_name.to_string()
    } else {
        format!("{}/{}", prefix, file_name)
    }
}

fn s3_url(config: &S3BackupConfig, key: &str) -> AppResult<(Url, String, String)> {
    s3_target_url(config, Some(key))
}

fn s3_bucket_url(config: &S3BackupConfig) -> AppResult<(Url, String, String)> {
    s3_target_url(config, None)
}

fn s3_target_url(config: &S3BackupConfig, key: Option<&str>) -> AppResult<(Url, String, String)> {
    let mut url = Url::parse(config.endpoint.trim())
        .map_err(|error| AppError::InvalidInput(error.to_string()))?;
    let base_path = url.path().trim_end_matches('/').to_string();
    let encoded_key = key.map(encode_path);
    if config.path_style {
        let bucket = encode_segment(config.bucket.trim());
        let path = match encoded_key.as_deref() {
            Some(key) => format!("{base_path}/{bucket}/{key}"),
            None => format!("{base_path}/{bucket}"),
        };
        url.set_path(&path);
    } else {
        let host = url
            .host_str()
            .ok_or_else(|| AppError::InvalidInput("S3 endpoint 缺少主机名".to_string()))?;
        let virtual_host = format!("{}.{}", config.bucket.trim(), host);
        url.set_host(Some(&virtual_host))
            .map_err(|_| AppError::InvalidInput("S3 bucket 不能用于虚拟主机名".to_string()))?;
        let path = encoded_key
            .as_deref()
            .map(|key| format!("{base_path}/{key}"))
            .unwrap_or_else(|| {
                if base_path.is_empty() {
                    "/".to_string()
                } else {
                    base_path.clone()
                }
            });
        url.set_path(&path);
    }
    let canonical_uri = if url.path().is_empty() {
        "/".to_string()
    } else {
        url.path().to_string()
    };
    let host = host_header(&url)?;
    Ok((url, canonical_uri, host))
}

fn host_header(url: &Url) -> AppResult<String> {
    let host = url
        .host_str()
        .ok_or_else(|| AppError::InvalidInput("S3 endpoint 缺少主机名".to_string()))?;
    Ok(match url.port() {
        Some(port) => format!("{}:{}", host, port),
        None => host.to_string(),
    })
}

fn s3_signed_headers(
    config: &S3BackupConfig,
    method: &str,
    canonical_uri: &str,
    canonical_query: &str,
    host: &str,
    payload_hash: &str,
) -> AppResult<HeaderMap> {
    const SIGNED_HEADERS: &str = "host;x-amz-content-sha256;x-amz-date";

    let now = Utc::now();
    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let short_date = now.format("%Y%m%d").to_string();
    let canonical_headers =
        format!("host:{host}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n");
    let canonical_request = format!(
        "{method}\n{canonical_uri}\n{canonical_query}\n{canonical_headers}{SIGNED_HEADERS}\n{payload_hash}"
    );
    let region = config.region.trim();
    let credential_scope = format!("{short_date}/{region}/s3/aws4_request");
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{}\n{}\n{}",
        amz_date,
        credential_scope,
        hex::encode(Sha256::digest(canonical_request.as_bytes()))
    );
    let signing_key = s3_signing_key(&config.secret_access_key, &short_date, region)?;
    let signature = hex::encode(hmac_sha256(&signing_key, string_to_sign.as_bytes())?);
    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={}/{}, SignedHeaders={}, Signature={}",
        config.access_key_id.trim(),
        credential_scope,
        SIGNED_HEADERS,
        signature
    );

    let header_value = |value: &str| {
        HeaderValue::from_str(value).map_err(|error| AppError::Remote(error.to_string()))
    };
    let mut headers = HeaderMap::new();
    headers.insert(HOST, header_value(host)?);
    headers.insert("x-amz-content-sha256", header_value(payload_hash)?);
    headers.insert("x-amz-date", header_value(&amz_date)?);
    headers.insert(AUTHORIZATION, header_value(&authorization)?);
    Ok(headers)
}

fn s3_signing_key(secret: &str, short_date: &str, region: &str) -> AppResult<Vec<u8>> {
    let date = hmac_sha256(format!("AWS4{}", secret).as_bytes(), short_date.as_bytes())?;
    let region = hmac_sha256(&date, region.as_bytes())?;
    let service = hmac_sha256(&region, b"s3")?;
    hmac_sha256(&service, b"aws4_request")
}

fn hmac_sha256(key: &[u8], message: &[u8]) -> AppResult<Vec<u8>> {
    let mut mac =
        HmacSha256::new_from_slice(key).map_err(|error| AppError::Crypto(error.to_string()))?;
    mac.update(message);
    Ok(mac.finalize().into_bytes().to_vec())
}

fn encode_path(path: &str) -> String {
    path.split('/')
        .map(encode_segment)
        .collect::<Vec<_>>()
        .join("/")
}

fn encode_segment(segment: &str) -> String {
    let mut encoded = String::new();
    for byte in segment.as_bytes() {
        match *byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                encoded.push(*byte as char);
            }
            _ => encoded.push_str(&format!("%{:02X}", byte)),
        }
    }
    encoded
}

fn remote_error(error: reqwest::Error) -> AppError {
    AppError::Remote(error.to_string())
}

pub(crate) fn is_backup_file(file_name: &str) -> bool {
    let lower = file_name.to_ascii_lowercase();
    lower.starts_with("helm-backup-") && (lower.ends_with(".zip") || lower.ends_with(".rpvault"))
}

pub(crate) fn local_backup_delete_path(
    settings: &BackupSettings,
    record: &BackupRecord,
) -> Option<PathBuf> {
    if record.target_kind != "local" || record.status != "success" {
        return None;
    }
    let configured_directory = configured_local_backup_directory(settings)?;
    let target = PathBuf::from(record.target_path.trim());
    let target_name = target.file_name()?.to_string_lossy();
    if !is_backup_file(&target_name) || !file_names_equal(&target_name, &record.file_name) {
        return None;
    }
    let configured_directory = normalize_absolute_path(&configured_directory)?;
    let target = normalize_absolute_path(&target)?;
    if !paths_equal(target.parent()?, &configured_directory) {
        return None;
    }
    Some(target)
}

fn webdav_backup_delete_target(
    config: &WebdavBackupConfig,
    record: &BackupRecord,
) -> Option<String> {
    let expected = Url::parse(
        &join_remote_url(&config.endpoint, &config.remote_path, &record.file_name).ok()?,
    )
    .ok()?;
    let target = Url::parse(record.target_path.trim()).ok()?;
    if urls_equal(&target, &expected) {
        Some(target.to_string())
    } else {
        None
    }
}

fn s3_backup_delete_key(config: &S3BackupConfig, record: &BackupRecord) -> Option<String> {
    // Legacy records carry only the bucket and object key.
    if !matches_s3_endpoint(config, record) {
        return None;
    }
    let key = s3_key_from_target(config, record.target_path.trim()).ok()?;
    let expected = join_object_key(&config.prefix, &record.file_name);
    if key == expected {
        Some(key)
    } else {
        None
    }
}

fn urls_equal(left: &Url, right: &Url) -> bool {
    left.scheme().eq_ignore_ascii_case(right.scheme())
        && left.host_str().map(str::to_ascii_lowercase)
            == right.host_str().map(str::to_ascii_lowercase)
        && left.port_or_known_default() == right.port_or_known_default()
        && left.username() == right.username()
        && left.password() == right.password()
        && left.path() == right.path()
        && left.query() == right.query()
        && left.fragment() == right.fragment()
}

fn normalize_absolute_path(path: &Path) -> Option<PathBuf> {
    use std::path::Component;

    let source = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().ok()?.join(path)
    };
    let mut normalized = PathBuf::new();
    for component in source.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !normalized.pop() {
                    return None;
                }
            }
            Component::Prefix(_) | Component::RootDir | Component::Normal(_) => {
                normalized.push(component.as_os_str());
            }
        }
    }
    Some(normalized)
}

fn file_names_equal(left: &str, right: &str) -> bool {
    if cfg!(windows) {
        left.eq_ignore_ascii_case(right)
    } else {
        left == right
    }
}

fn paths_equal(left: &Path, right: &Path) -> bool {
    if cfg!(windows) {
        left.to_string_lossy()
            .eq_ignore_ascii_case(&right.to_string_lossy())
    } else {
        left == right
    }
}

fn s3_key_from_target(config: &S3BackupConfig, target_path: &str) -> AppResult<String> {
    let expected = format!("s3://{}/", config.bucket.trim());
    target_path
        .strip_prefix(&expected)
        .map(|value| value.to_string())
        .ok_or_else(|| AppError::InvalidInput("S3 备份路径与当前 Bucket 不匹配".to_string()))
}

fn system_time_to_rfc3339(value: SystemTime) -> String {
    DateTime::<Utc>::from(value).to_rfc3339()
}

fn now_rfc3339() -> String {
    Utc::now().to_rfc3339()
}

fn file_name_from_path(path: &str) -> String {
    path.trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or(path)
        .replace("%20", " ")
}

fn xml_blocks<'a>(input: &'a str, local_name: &str) -> Vec<&'a str> {
    let mut blocks = Vec::new();
    let mut offset = 0;
    while let Some((start, raw_name, open_end)) = find_open_tag(input, local_name, offset) {
        let close_tag = format!("</{}>", raw_name);
        let search_start = open_end + 1;
        if let Some(close_rel) = input[search_start..].find(&close_tag) {
            let close = search_start + close_rel + close_tag.len();
            blocks.push(&input[start..close]);
            offset = close;
        } else {
            break;
        }
    }
    blocks
}

fn xml_text(input: &str, local_name: &str) -> Option<String> {
    let (start, raw_name, open_end) = find_open_tag(input, local_name, 0)?;
    // 自闭合标签（如 WebDAV <getcontentlength/>）视为无内容，避免向后错吞其他节点文本。
    if input[start + 1..open_end].trim_end().ends_with('/') {
        return Some(String::new());
    }
    let body_start = open_end + 1;
    let close_tag = format!("</{}>", raw_name);
    let close = input[body_start..]
        .find(&close_tag)
        .or_else(|| input[body_start..].find("</"))?
        + body_start;
    Some(xml_unescape(input[body_start..close].trim()))
}

fn find_open_tag(input: &str, local_name: &str, from: usize) -> Option<(usize, String, usize)> {
    let mut offset = from;
    while let Some(rel_start) = input[offset..].find('<') {
        let start = offset + rel_start;
        if input[start + 1..].starts_with('/') || input[start + 1..].starts_with('?') {
            offset = start + 1;
            continue;
        }
        let open_end = input[start..].find('>')? + start;
        let raw = input[start + 1..open_end]
            .split_whitespace()
            .next()
            .unwrap_or_default()
            .trim_end_matches('/');
        let name = raw.rsplit(':').next().unwrap_or(raw);
        if name.eq_ignore_ascii_case(local_name) {
            return Some((start, raw.to_string(), open_end));
        }
        offset = open_end + 1;
    }
    None
}

fn xml_unescape(value: &str) -> String {
    // 必须最后还原 &amp;，避免将 &amp;quot; 等实体二次反转义。
    value
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn joins_backup_urls_and_keys() {
        assert_eq!(
            join_remote_url("https://dav.example/root/", "/helm", "a.rpvault").unwrap(),
            "https://dav.example/root/helm/a.rpvault"
        );
        assert_eq!(
            join_object_key("/helm/backups/", "a.rpvault"),
            "helm/backups/a.rpvault"
        );
    }

    #[test]
    fn builds_path_style_s3_url() {
        let config = S3BackupConfig {
            endpoint: "https://s3.example.com".to_string(),
            region: "us-east-1".to_string(),
            bucket: "helm".to_string(),
            access_key_id: "ak".to_string(),
            secret_access_key: "sk".to_string(),
            prefix: "backup".to_string(),
            path_style: true,
        };
        let (url, canonical, host) = s3_url(&config, "backup/a b.rpvault").unwrap();
        assert_eq!(
            url.as_str(),
            "https://s3.example.com/helm/backup/a%20b.rpvault"
        );
        assert_eq!(canonical, "/helm/backup/a%20b.rpvault");
        assert_eq!(host, "s3.example.com");

        let (bucket_url, bucket_canonical, bucket_host) = s3_bucket_url(&config).unwrap();
        assert_eq!(bucket_url.as_str(), "https://s3.example.com/helm");
        assert_eq!(bucket_canonical, "/helm");
        assert_eq!(bucket_host, "s3.example.com");
    }

    #[test]
    fn builds_virtual_hosted_s3_urls_and_headers() {
        let config = S3BackupConfig {
            endpoint: "https://s3.example.com/root".to_string(),
            region: "us-east-1".to_string(),
            bucket: "helm".to_string(),
            access_key_id: "ak".to_string(),
            secret_access_key: "sk".to_string(),
            prefix: "backup".to_string(),
            path_style: false,
        };
        let (url, canonical, host) = s3_url(&config, "backup/a.rpvault").unwrap();
        assert_eq!(
            url.as_str(),
            "https://helm.s3.example.com/root/backup/a.rpvault"
        );
        assert_eq!(canonical, "/root/backup/a.rpvault");
        assert_eq!(host, "helm.s3.example.com");

        let (bucket_url, bucket_canonical, _) = s3_bucket_url(&config).unwrap();
        assert_eq!(bucket_url.as_str(), "https://helm.s3.example.com/root");
        assert_eq!(bucket_canonical, "/root");

        let payload_hash = hex::encode(Sha256::digest([]));
        let headers =
            s3_signed_headers(&config, "GET", &canonical, "", &host, &payload_hash).unwrap();
        assert_eq!(headers.get(HOST).unwrap(), "helm.s3.example.com");
        assert_eq!(
            headers
                .get("x-amz-content-sha256")
                .unwrap()
                .to_str()
                .unwrap(),
            payload_hash
        );
        assert!(headers
            .get(AUTHORIZATION)
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("AWS4-HMAC-SHA256 Credential=ak/"));
    }

    #[test]
    fn recognizes_zip_and_legacy_backup_files() {
        assert!(is_backup_file("HelM-backup-20260508-153012-BJT.zip"));
        assert!(is_backup_file("helm-backup-20260508-153012.rpvault"));
        assert!(!is_backup_file("notes.zip"));
    }

    #[test]
    fn generated_backup_names_are_unique_and_match_the_scanner() {
        let names = (0..128)
            .map(|_| backup_file_name())
            .collect::<std::collections::HashSet<_>>();
        assert_eq!(names.len(), 128);
        assert!(names.iter().all(|name| is_backup_file(name)));
        assert!(names.iter().all(|name| name.ends_with("-BJT.zip")));
    }

    #[test]
    fn local_backup_deletion_stays_inside_the_configured_directory() {
        let dir = tempdir().unwrap();
        let backup_dir = dir.path().join("backups");
        let file_name = "HelM-backup-20260508-153012-BJT.zip";
        let settings = BackupSettings {
            local_directory: Some(backup_dir.to_string_lossy().to_string()),
            ..BackupSettings::default()
        };
        let valid = BackupRecord::success(
            file_name.to_string(),
            "local",
            backup_dir.join(file_name).to_string_lossy().to_string(),
            1,
        );
        assert_eq!(
            local_backup_delete_path(&settings, &valid),
            normalize_absolute_path(&backup_dir.join(file_name))
        );

        let escaped = BackupRecord {
            target_path: backup_dir
                .join("..")
                .join(file_name)
                .to_string_lossy()
                .to_string(),
            ..valid.clone()
        };
        assert!(local_backup_delete_path(&settings, &escaped).is_none());

        let unrelated = BackupRecord {
            file_name: "notes.zip".to_string(),
            target_path: backup_dir.join("notes.zip").to_string_lossy().to_string(),
            ..valid
        };
        assert!(local_backup_delete_path(&settings, &unrelated).is_none());
    }

    #[test]
    fn cloud_backup_deletion_requires_exact_configured_object() {
        let settings = BackupSettings {
            cloud: CloudBackupSettings {
                kind: "webdav".to_string(),
                webdav: WebdavBackupConfig {
                    endpoint: "https://dav.example/root".to_string(),
                    remote_path: "helm".to_string(),
                    ..WebdavBackupConfig::default()
                },
                s3: S3BackupConfig {
                    endpoint: "https://s3.example.com".to_string(),
                    bucket: "helm".to_string(),
                    prefix: "backups".to_string(),
                    ..S3BackupConfig::default()
                },
                ..CloudBackupSettings::default()
            },
            ..BackupSettings::default()
        };
        let file_name = "HelM-backup-20260508-153012-BJT.zip";
        let webdav = BackupRecord::success(
            file_name.to_string(),
            "webdav",
            format!("https://dav.example/root/helm/{file_name}"),
            1,
        );
        assert!(matches!(
            backup_cleanup_target(&settings, &webdav),
            Some(BackupCleanupTarget::Webdav { .. })
        ));
        let tampered_webdav = BackupRecord {
            target_path: format!("https://dav.example/other/{file_name}"),
            ..webdav
        };
        assert!(backup_cleanup_target(&settings, &tampered_webdav).is_none());

        let s3 = BackupRecord::success(
            file_name.to_string(),
            "s3",
            format!("s3://helm/backups/{file_name}"),
            1,
        );
        assert!(matches!(
            backup_cleanup_target(&settings, &s3),
            Some(BackupCleanupTarget::S3 { .. })
        ));
        let tampered_s3 = BackupRecord {
            target_path: format!("s3://helm/other/{file_name}"),
            ..s3
        };
        assert!(backup_cleanup_target(&settings, &tampered_s3).is_none());
    }

    #[test]
    fn packages_backup_payload_as_zip() {
        let payload = br#"{"magic":"RPVAULT"}"#.to_vec();
        let package = build_backup_package_sync(&payload).unwrap();
        assert!(package.len() > payload.len());
        assert_eq!(extract_backup_payload(&package).unwrap(), payload);
    }

    #[test]
    fn automatic_backup_tracks_destination_changes() {
        let mut settings = BackupSettings {
            auto_enabled: true,
            local_directory: Some("backups/./current".into()),
            cloud: CloudBackupSettings {
                auto_enabled: true,
                enabled: true,
                kind: "webdav".into(),
                webdav: WebdavBackupConfig {
                    endpoint: "https://dav.example/".into(),
                    remote_path: "/current/".into(),
                    ..Default::default()
                },
                s3: S3BackupConfig {
                    endpoint: "https://s3.example".into(),
                    region: "region".into(),
                    bucket: "bucket".into(),
                    prefix: "current".into(),
                    access_key_id: "test".into(),
                    secret_access_key: "test".into(),
                    ..Default::default()
                },
            },
            ..Default::default()
        };
        let records = [
            BackupRecord::success("a.zip".into(), "local", "backups/current/a.zip".into(), 1),
            BackupRecord::success(
                "a.zip".into(),
                "webdav",
                "https://dav.example/current/a.zip".into(),
                1,
            ),
            BackupRecord {
                s3_endpoint_id: Some(s3_endpoint_id(&settings.cloud.s3)),
                ..BackupRecord::success("a.zip".into(), "s3", "s3://bucket/current/a.zip".into(), 1)
            },
        ];
        let due = |settings: &BackupSettings| auto_backup_due_target_kinds(settings, &records);
        assert!(due(&settings).is_empty());
        settings.local_directory = Some("backups/new".into());
        settings.cloud.webdav.remote_path = "new".into();
        assert_eq!(due(&settings), ["local", "webdav"]);
        settings.auto_enabled = false;
        settings.cloud.webdav.remote_path = "current".into();
        settings.cloud.webdav.endpoint = "https://other.example".into();
        assert_eq!(due(&settings), ["webdav"]);
        settings.cloud.kind = "s3".into();
        assert!(due(&settings).is_empty());
        settings.cloud.s3.prefix = "new".into();
        assert_eq!(due(&settings), ["s3"]);
        settings.cloud.s3.prefix = "current".into();
        settings.cloud.s3.bucket = "new".into();
        assert_eq!(due(&settings), ["s3"]);
        settings.cloud.s3.bucket = "bucket".into();
        settings.cloud.s3.endpoint = "https://other.example".into();
        assert_eq!(due(&settings), ["s3"]);
        assert!(s3_backup_delete_key(&settings.cloud.s3, &records[2]).is_none());
        let mut legacy = records[2].clone();
        legacy.s3_endpoint_id = None;
        assert!(auto_backup_due_target_kinds(&settings, &[legacy]).is_empty());
    }

    #[test]
    fn auto_backup_due_target_kinds_are_per_target() {
        let old = (Utc::now() - ChronoDuration::days(2)).to_rfc3339();
        let recent = Utc::now().to_rfc3339();
        let settings = BackupSettings {
            local_directory: Some("C:/backups".to_string()),
            auto_enabled: true,
            cloud: CloudBackupSettings {
                auto_enabled: true,
                kind: "webdav".to_string(),
                webdav: WebdavBackupConfig {
                    endpoint: "https://dav.example".to_string(),
                    ..WebdavBackupConfig::default()
                },
                ..CloudBackupSettings::default()
            },
            ..BackupSettings::default()
        };
        let due = auto_backup_due_target_kinds(
            &settings,
            &[
                BackupRecord {
                    created_at: recent,
                    ..BackupRecord::success(
                        "webdav.zip".to_string(),
                        "webdav",
                        "https://dav.example/webdav.zip".to_string(),
                        1,
                    )
                },
                BackupRecord {
                    created_at: old,
                    ..BackupRecord::success(
                        "local-old.zip".to_string(),
                        "local",
                        "C:/backups/local-old.zip".to_string(),
                        1,
                    )
                },
            ],
        );
        assert_eq!(due, vec!["local".to_string()]);
    }

    #[tokio::test]
    async fn rejects_backup_without_any_target() {
        let dir = tempdir().unwrap();
        let vault_path = dir.path().join("vault.rpvault");
        tokio::fs::write(&vault_path, b"vault").await.unwrap();
        let settings = BackupSettings {
            local_directory: None,
            cloud: CloudBackupSettings::default(),
            ..BackupSettings::default()
        };
        let plan = BackupRunPlan {
            settings,
            vault_path,
            file_name: "HelM-backup-test-BJT.zip".to_string(),
            existing_records: Vec::new(),
        };

        assert!(matches!(
            run_configured_backup(&plan).await,
            Err(AppError::InvalidInput(_))
        ));
    }

    #[tokio::test]
    async fn writes_local_backup_record() {
        let dir = tempdir().unwrap();
        let vault_path = dir.path().join("vault.rpvault");
        let backup_dir = dir.path().join("backups");
        tokio::fs::write(&vault_path, b"vault").await.unwrap();
        let settings = BackupSettings {
            local_directory: Some(backup_dir.to_string_lossy().to_string()),
            ..BackupSettings::default()
        };
        let plan = BackupRunPlan {
            settings,
            vault_path,
            file_name: "HelM-backup-test-BJT.zip".to_string(),
            existing_records: Vec::new(),
        };

        let records = run_configured_backup(&plan).await.unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].target_kind, "local");
        assert_eq!(records[0].status, "success");
        assert!(backup_dir.join("HelM-backup-test-BJT.zip").exists());
    }

    #[tokio::test]
    async fn auto_backup_respects_local_switch() {
        let dir = tempdir().unwrap();
        let vault_path = dir.path().join("vault.rpvault");
        let backup_dir = dir.path().join("backups");
        tokio::fs::write(&vault_path, b"vault").await.unwrap();
        let settings = BackupSettings {
            local_directory: Some(backup_dir.to_string_lossy().to_string()),
            auto_enabled: false,
            ..BackupSettings::default()
        };
        let mut plan = BackupRunPlan {
            settings,
            vault_path,
            file_name: "HelM-backup-test-BJT.zip".to_string(),
            existing_records: Vec::new(),
        };
        let targets = vec!["local".to_string()];

        assert!(matches!(
            run_auto_backup(&plan, &targets).await,
            Err(AppError::InvalidInput(_))
        ));

        plan.settings.auto_enabled = true;
        let records = run_auto_backup(&plan, &targets).await.unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].target_kind, "local");
    }

    #[tokio::test]
    async fn merge_configured_backup_records_skips_listed_successes() {
        let dir = tempdir().unwrap();
        let backup_dir = dir.path().join("backups");
        tokio::fs::create_dir_all(&backup_dir).await.unwrap();
        let existing_path = backup_dir.join("HelM-backup-old-BJT.zip");
        tokio::fs::write(
            &existing_path,
            build_backup_package(b"vault".to_vec()).await.unwrap(),
        )
        .await
        .unwrap();
        let settings = BackupSettings {
            local_directory: Some(backup_dir.to_string_lossy().to_string()),
            ..BackupSettings::default()
        };
        let duplicate = BackupRecord::success(
            "HelM-backup-old-BJT.zip".to_string(),
            "local",
            existing_path.to_string_lossy().to_string(),
            1,
        );
        let failed = BackupRecord::failed(
            "HelM-backup-new-BJT.zip".to_string(),
            "local",
            backup_dir
                .join("HelM-backup-new-BJT.zip")
                .to_string_lossy()
                .to_string(),
            "disk full".to_string(),
        );

        let plan = BackupRunPlan {
            settings,
            vault_path: dir.path().join("vault.rpvault"),
            file_name: "unused.zip".to_string(),
            existing_records: Vec::new(),
        };
        let merged = merge_configured_backup_records(&plan, vec![duplicate, failed]).await;
        assert_eq!(
            merged
                .iter()
                .filter(|record| record.file_name == "HelM-backup-old-BJT.zip")
                .count(),
            1
        );
        assert!(merged.iter().any(|record| record.status == "failed"));
    }

    #[tokio::test]
    async fn repeated_cloud_failures_survive_refresh_and_listing_errors() {
        let dir = tempdir().unwrap();
        let invalid = dir.path().join("file");
        tokio::fs::write(&invalid, b"fixture").await.unwrap();
        for (kind, target) in [("webdav", "https://example.com"), ("s3", "bucket")] {
            let old = BackupRecord::failed("old.zip".into(), kind, target.into(), "timeout".into());
            let new = BackupRecord::failed("new.zip".into(), kind, target.into(), "offline".into());
            for directory in [dir.path(), invalid.as_path()] {
                let plan = BackupRunPlan {
                    settings: BackupSettings {
                        local_directory: Some(directory.to_string_lossy().into_owned()),
                        ..Default::default()
                    },
                    vault_path: dir.path().join("vault.rpvault"),
                    file_name: "new.zip".into(),
                    existing_records: vec![old.clone()],
                };
                let merged =
                    merge_configured_backup_records(&plan, vec![old.clone(), new.clone()]).await;
                assert_eq!(merged.len(), 2);
                assert_eq!(merged[0].id, old.id);
                assert_eq!(merged[1].id, new.id);
            }
        }
    }

    #[tokio::test]
    async fn backup_refresh_failure_preserves_existing_restore_points() {
        let dir = tempdir().unwrap();
        let not_a_directory = dir.path().join("not-a-directory");
        tokio::fs::write(&not_a_directory, b"fixture")
            .await
            .unwrap();
        let existing = BackupRecord::success(
            "HelM-backup-existing.zip".to_string(),
            "local",
            dir.path()
                .join("HelM-backup-existing.zip")
                .to_string_lossy()
                .to_string(),
            1,
        );
        let failed = BackupRecord::failed(
            "HelM-backup-failed.zip".to_string(),
            "local",
            dir.path()
                .join("HelM-backup-failed.zip")
                .to_string_lossy()
                .to_string(),
            "disk full".to_string(),
        );
        let plan = BackupRunPlan {
            settings: BackupSettings {
                // read_dir on a missing path is intentionally treated as an
                // empty backup directory. A regular file reliably exercises
                // the actual refresh-error fallback instead.
                local_directory: Some(not_a_directory.to_string_lossy().to_string()),
                ..BackupSettings::default()
            },
            vault_path: dir.path().join("vault.rpvault"),
            file_name: "unused.zip".to_string(),
            existing_records: vec![existing.clone()],
        };

        let merged = merge_configured_backup_records(&plan, vec![failed]).await;

        assert!(merged.iter().any(|record| record.id == existing.id));
        assert!(merged.iter().any(|record| record.status == "failed"));
    }
}
