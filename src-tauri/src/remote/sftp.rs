use super::*;

pub(super) const REMOTE_TARGET_EXISTS_MARKER: &str = "__HELM_TARGET_EXISTS__";

pub(super) async fn search_remote_file_with_find(
    handle: &SshHandle,
    base_path: &str,
    keyword: &str,
) -> AppResult<Option<String>> {
    let command = build_remote_find_command(base_path, keyword);
    let result = exec_with_handle(handle, command, SFTP_REMOTE_SEARCH_TIMEOUT_MS).await?;
    if result.timed_out {
        return Ok(None);
    }
    Ok(first_find_match(&result.stdout))
}

fn first_find_match(output: &str) -> Option<String> {
    // Require a complete NUL-delimited path, including any embedded newlines.
    let (path, _) = output.split_once('\0')?;
    (!path.is_empty()).then(|| path.to_owned())
}

pub(super) fn build_remote_find_command(base_path: &str, keyword: &str) -> String {
    let mut pattern = String::with_capacity(keyword.len() + 2);
    pattern.push('*');
    for ch in keyword.chars() {
        if matches!(ch, '\\' | '*' | '?' | '[' | ']') {
            pattern.push('\\');
        }
        pattern.push(ch);
    }
    pattern.push('*');
    format!(
        "command -v find >/dev/null 2>&1 && find {} -mindepth 1 -iname {} -print0 -quit 2>/dev/null",
        shell_quote(&normalize_remote_path(base_path)),
        shell_quote(&pattern)
    )
}

#[test]
fn find_matches_literal_patterns_and_preserves_whitespace() {
    let command = build_remote_find_command("/tmp/app", r"[a]*?\file");
    assert!(command.contains(r"-iname '*\[a\]\*\?\\file*'"));
    assert_eq!(
        first_find_match("/dir/a\nb \0").as_deref(),
        Some("/dir/a\nb ")
    );
    assert_eq!(first_find_match("/dir/incomplete"), None);
}

pub(super) fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub(super) fn build_remote_mkdir_command(path: &str) -> String {
    remote_file_command(r#"mkdir -p -- "$1""#, &[normalize_remote_path(path)])
}

pub(super) fn build_remote_delete_command(path: &str, recursive: bool) -> String {
    let script = if recursive {
        r#"[ -e "$1" ] || [ -L "$1" ] || { printf "%s\n" "路径不存在: $1" >&2; exit 1; }; rm -rf -- "$1""#
    } else {
        r#"[ -e "$1" ] || [ -L "$1" ] || { printf "%s\n" "路径不存在: $1" >&2; exit 1; }; if [ -d "$1" ] && [ ! -L "$1" ]; then rmdir -- "$1"; else rm -f -- "$1"; fi"#
    };
    remote_file_command(script, &[normalize_remote_path(path)])
}

pub(super) fn build_remote_replace_command(from: &str, to: &str, overwrite: bool) -> String {
    // 使用远端时钟在原子提交前更新修改时间，覆盖和续传都反映本次上传完成时间。
    let script = if overwrite {
        r#"[ -f "$1" ] && [ ! -L "$1" ] || { printf "%s\n" "临时文件不存在或不是普通文件: $1" >&2; exit 1; }; if [ -L "$2" ]; then printf "%s\n" "目标是软链接，拒绝替换: $2" >&2; exit 1; fi; if [ -e "$2" ]; then [ -f "$2" ] || { printf "%s\n" "目标不是普通文件: $2" >&2; exit 1; }; chmod --reference="$2" "$1" 2>/dev/null || true; chown --reference="$2" "$1" 2>/dev/null || true; if command -v getfacl >/dev/null 2>&1 && command -v setfacl >/dev/null 2>&1; then getfacl -cp -- "$2" 2>/dev/null | setfacl --set-file=- -- "$1" 2>/dev/null || true; fi; cp --attributes-only --preserve=xattr -- "$2" "$1" 2>/dev/null || true; fi; touch -m -- "$1" && mv -f -- "$1" "$2""#
    } else {
        r#"[ -f "$1" ] && [ ! -L "$1" ] || { printf "%s\n" "临时文件不存在或不是普通文件: $1" >&2; exit 1; }; if [ -L "$2" ]; then printf "%s\n" "目标是软链接，拒绝替换: $2" >&2; exit 1; fi; if [ -e "$2" ]; then printf "%s\n%s\n" "目标已存在: $2" "__HELM_TARGET_EXISTS__" >&2; exit 17; fi; touch -m -- "$1" || exit 1; if ln -- "$1" "$2" 2>/dev/null; then rm -f -- "$1"; exit 0; fi; if [ -L "$2" ]; then printf "%s\n" "目标是软链接，拒绝替换: $2" >&2; exit 1; fi; if [ -e "$2" ]; then printf "%s\n%s\n" "目标已存在: $2" "__HELM_TARGET_EXISTS__" >&2; exit 17; fi; printf "%s\n" "无法原子提交临时文件: $1" >&2; exit 1"#
    };
    remote_file_command(
        script,
        &[normalize_remote_path(from), normalize_remote_path(to)],
    )
}

pub(super) fn build_remote_file_operation(
    from: &str,
    to: &str,
    copy: bool,
    overwrite: bool,
) -> String {
    // -T keeps the last operand a path even if a directory appears after validation.
    // -n can silently skip a collision. Check the move source or verbose copy output.
    let operation = match (copy, overwrite) {
        (false, false) => {
            r#"mv -nT -- "$1" "$2" || exit 1
if [ -e "$1" ] || [ -L "$1" ]; then conflict; fi"#
        }
        (false, true) => r#"mv -fT -- "$1" "$2""#,
        (true, false) => {
            r#"if [ -d "$1" ] && [ ! -L "$1" ]; then
    mkdir -- "$2" || exit 1
    cp -anT -- "$1" "$2"
else
    copied=$(cp -anTv -- "$1" "$2") || exit 1
    [ -n "$copied" ] || conflict
fi"#
        }
        (true, true) => r#"cp -aT -- "$1" "$2""#,
    };
    let script = format!(
        r#"conflict() {{ printf '%s\n' '{REMOTE_TARGET_EXISTS_MARKER}' >&2; exit 17; }}
[ -e "$1" ] || [ -L "$1" ] || {{ echo "路径不存在: $1" >&2; exit 1; }}
if [ -L "$2" ]; then echo "目标是软链接，拒绝替换: $2" >&2; exit 1; fi
if [ -e "$2" ]; then
    if [ -d "$2" ]; then
        [ "$3" = copy ] && [ -d "$1" ] && [ ! -L "$1" ] || {{ echo "目标已存在且是目录: $2" >&2; exit 1; }}
    elif [ ! -f "$2" ] || {{ [ -d "$1" ] && [ ! -L "$1" ]; }}; then
        echo "目标类型不匹配: $2" >&2; exit 1
    fi
    [ "$4" = overwrite ] || conflict
fi
{operation}"#
    );
    remote_file_command(
        &script,
        &[
            normalize_remote_path(from),
            normalize_remote_path(to),
            if copy { "copy" } else { "move" }.into(),
            if overwrite { "overwrite" } else { "exclusive" }.into(),
        ],
    )
}

fn remote_file_command(script: &str, args: &[String]) -> String {
    let mut command = format!("sh -lc {} sh", shell_quote(script));
    for arg in args {
        command.push(' ');
        command.push_str(&shell_quote(arg));
    }
    command
}

pub(super) fn ensure_remote_file_command_success(
    result: ExecResult,
    action: &str,
) -> AppResult<()> {
    if result.timed_out {
        return Err(AppError::Remote(format!("{action}超时")));
    }
    if result.exit_status.unwrap_or(1) == 0 {
        return Ok(());
    }
    let detail = result
        .stderr
        .trim()
        .lines()
        .next()
        .or_else(|| result.stdout.trim().lines().next())
        .filter(|line| !line.is_empty())
        .unwrap_or("命令执行失败");
    Err(AppError::Remote(format!("{action}失败：{detail}")))
}

pub(super) fn remote_entry(
    parent: &str,
    name: String,
    metadata: FileAttributes,
) -> RemoteFileEntry {
    let file_type = sftp_file_type(metadata.file_type());
    let permissions = format!(
        "{}{}",
        match file_type {
            RemoteFileType::Directory => "d",
            RemoteFileType::Symlink => "l",
            _ => "-",
        },
        metadata.permissions()
    );
    let user = metadata
        .user
        .clone()
        .unwrap_or_else(|| metadata.uid.map_or("-".to_string(), |uid| uid.to_string()));
    let group = metadata
        .group
        .clone()
        .unwrap_or_else(|| metadata.gid.map_or("-".to_string(), |gid| gid.to_string()));
    let owner = format!("{user}/{group}");
    RemoteFileEntry {
        key: join_remote_path(parent, &name),
        path: join_remote_path(parent, &name),
        name,
        file_type,
        size: metadata.len(),
        modified_at: metadata
            .modified()
            .ok()
            .map(system_time_rfc3339)
            .unwrap_or_default(),
        permissions,
        owner,
    }
}

pub(super) struct SearchEntry {
    pub(super) name: String,
    pub(super) path: String,
    pub(super) is_directory: bool,
}

pub(super) fn search_entry(parent: &str, name: String, metadata: FileAttributes) -> SearchEntry {
    let path = join_remote_path(parent, &name);
    let is_directory = matches!(
        sftp_file_type(metadata.file_type()),
        RemoteFileType::Directory
    );
    SearchEntry {
        name,
        path,
        is_directory,
    }
}

pub(super) fn sftp_file_type(kind: SftpFileType) -> RemoteFileType {
    match kind {
        SftpFileType::Dir => RemoteFileType::Directory,
        SftpFileType::File => RemoteFileType::File,
        SftpFileType::Symlink => RemoteFileType::Symlink,
        SftpFileType::Other => RemoteFileType::Other,
    }
}

pub(super) fn system_time_rfc3339(time: SystemTime) -> String {
    let datetime: DateTime<Utc> = time.into();
    datetime.to_rfc3339()
}

pub(super) fn normalize_remote_path(path: &str) -> String {
    let mut parts = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            _ => parts.push(part),
        }
    }
    if parts.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", parts.join("/"))
    }
}

pub(super) fn ensure_not_root_path(path: &str, message: &str) -> AppResult<()> {
    if normalize_remote_path(path) == "/" {
        Err(AppError::InvalidInput(message.to_string()))
    } else {
        Ok(())
    }
}

pub(super) fn is_same_or_child_remote_path(parent: &str, candidate: &str) -> bool {
    let parent = normalize_remote_path(parent);
    let candidate = normalize_remote_path(candidate);
    parent == candidate || (parent != "/" && candidate.starts_with(&format!("{parent}/")))
}

pub(super) fn ensure_not_same_or_child_path(
    source: &str,
    target: &str,
    message: &str,
) -> AppResult<()> {
    if is_same_or_child_remote_path(source, target) {
        Err(AppError::InvalidInput(message.to_string()))
    } else {
        Ok(())
    }
}

pub(super) fn join_remote_path(parent: &str, name: &str) -> String {
    if parent == "/" {
        format!("/{name}")
    } else {
        format!("{}/{}", parent.trim_end_matches('/'), name)
    }
}

pub(super) fn remote_base_name(path: &str) -> String {
    normalize_remote_path(path)
        .split('/')
        .rfind(|part| !part.is_empty())
        .unwrap_or_default()
        .to_string()
}

pub(super) fn resolve_remote_target_path(current_path: &str, value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return normalize_remote_path(current_path);
    }
    if trimmed.starts_with('/') {
        normalize_remote_path(trimmed)
    } else {
        normalize_remote_path(&join_remote_path(
            &normalize_remote_path(current_path),
            trimmed,
        ))
    }
}
