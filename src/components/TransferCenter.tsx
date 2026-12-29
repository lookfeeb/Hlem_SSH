import {
  ClearOutlined,
  CloseOutlined,
  DeleteOutlined,
  FolderOpenOutlined,
  PauseOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  StopOutlined,
  UploadOutlined,
} from "@ant-design/icons";
import { App as AntdApp, Button, Drawer, Empty, Space, Tooltip } from "antd";
import { memo, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { appApi } from "../api/appApi";
import { useAppTheme } from "../app/themeMode";
import { getErrorMessage } from "../lib/configMapping";
import { formatBeijingDateTime, formatBytes } from "../lib/format";
import {
  backupKindText,
  backupStatusText,
  canRemoveTransfer,
  formatTransferSpeed,
  isActiveTransfer,
  isTransferDone,
  saveStatusText,
  transferName,
  transferProgressStatus,
  transferSourcePath,
  transferStatusText,
  transferStatusTone,
  transferTargetPath,
} from "../lib/transferRecords";
import type { BackupRecord, FileSaveRecord, RemoteSession, TransferInfo } from "../types";

type LocalPathExistsMap = Record<string, boolean | undefined>;
type TransferSessionLookup = {
  bySessionId: Map<string, RemoteSession>;
  bySftpId: Map<string, RemoteSession>;
};

interface TransferCenterProps {
  open: boolean;
  transfers: TransferInfo[];
  sessions: RemoteSession[];
  saveRecords: FileSaveRecord[];
  backupRecords: BackupRecord[];
  canUpload: boolean;
  onClose: () => void;
  onPause: (transferId: string) => void;
  onResume: (transferId: string) => void;
  onOpenDir: (path: string) => void;
  onCancel: (transferId: string) => void;
  onRetry: (transferId: string) => void;
  onRemove: (transferId: string) => void;
  onRetrySave: (recordId: string) => void;
  onRemoveSave: (recordId: string) => void;
  onRestoreBackup: (recordId: string) => Promise<void>;
  onRemoveBackup: (recordId: string) => Promise<void>;
  onClear: () => Promise<void> | void;
  onUploadFiles: (localPaths: string[]) => void;
}

type TransferFilterKey = "all" | "active" | "failed" | "save" | "backup";
const INITIAL_VISIBLE_RECORDS = 24;
const LOAD_MORE_STEP = 24;

export const TransferCenter = memo(function TransferCenter({
  open,
  transfers,
  sessions,
  saveRecords,
  backupRecords,
  canUpload,
  onClose,
  onPause,
  onResume,
  onCancel,
  onRetry,
  onRemove,
  onRetrySave,
  onRemoveSave,
  onRestoreBackup,
  onRemoveBackup,
  onClear,
  onUploadFiles,
  onOpenDir,
}: TransferCenterProps) {
  const { message, modal } = AntdApp.useApp();
  const { isDark } = useAppTheme();
  const total = transfers.length + saveRecords.length + backupRecords.length;
  const [filterKey, setFilterKey] = useState<TransferFilterKey>("all");
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_RECORDS);
  const [localPathExistsByTransferId, setLocalPathExistsByTransferId] = useState<LocalPathExistsMap>({});
  const [clearing, setClearing] = useState(false);
  const mountedRef = useRef(true);
  const openRef = useRef(open);
  const openCycleRef = useRef(0);
  if (openRef.current !== open) {
    openRef.current = open;
    openCycleRef.current += 1;
  }
  useEffect(() => () => {
    mountedRef.current = false;
  }, []);
  useEffect(() => {
    if (!open) {
      setClearing(false);
    }
  }, [open]);

  useEffect(() => {
    setVisibleCount(INITIAL_VISIBLE_RECORDS);
  }, [filterKey]);
  const sessionLookup = useMemo<TransferSessionLookup>(() => {
    const bySessionId = new Map<string, RemoteSession>();
    const bySftpId = new Map<string, RemoteSession>();
    for (const session of sessions) {
      bySessionId.set(session.id, session);
      if (session.sftpId) bySftpId.set(session.sftpId, session);
    }
    return { bySessionId, bySftpId };
  }, [sessions]);
  const localPathCheckKey = useMemo(
    () =>
      transfers
        .filter(shouldCheckTransferLocalPath)
        .map((transfer) => [transfer.transferId, transfer.localPath, transfer.status, transfer.updatedAt].join("\u0000"))
        .join("\u0001"),
    [transfers],
  );

  const localPathCheckedRef = useRef<Map<string, { path: string; status: string; updatedAt: string; exists: boolean }>>(new Map());

  useEffect(() => {
    let disposed = false;
    if (!open) {
      return () => {
        disposed = true;
      };
    }
    const targets = transfers
      .filter(shouldCheckTransferLocalPath)
      .map((transfer) => ({
        transferId: transfer.transferId,
        localPath: transfer.localPath,
        status: transfer.status,
        updatedAt: transfer.updatedAt,
      }));
    if (targets.length === 0) {
      localPathCheckedRef.current.clear();
      setLocalPathExistsByTransferId({});
      return () => {
        disposed = true;
      };
    }
    const targetIds = new Set(targets.map((target) => target.transferId));
    for (const id of localPathCheckedRef.current.keys()) {
      if (!targetIds.has(id)) localPathCheckedRef.current.delete(id);
    }
    // 仅对新增或状态变更的已完成记录执行本地存在性 IPC 检测，避免每完成一个文件重复查 100 次磁盘。
    const toCheck = targets.filter((target) => {
      const cached = localPathCheckedRef.current.get(target.transferId);
      return !cached || cached.path !== target.localPath || cached.status !== target.status || cached.updatedAt !== target.updatedAt;
    });
    if (toCheck.length === 0) {
      const snapshot: Record<string, boolean> = {};
      for (const target of targets) {
        const cached = localPathCheckedRef.current.get(target.transferId);
        if (cached) snapshot[target.transferId] = cached.exists;
      }
      setLocalPathExistsByTransferId(snapshot);
      return () => {
        disposed = true;
      };
    }
    const timer = window.setTimeout(() => {
      if (disposed) return;
      void Promise.all(
        toCheck.map(async (target) => ({
          target,
          exists: await appApi.localPathExists(target.localPath),
        })),
      )
        .then((results) => {
          if (disposed) return;
          for (const { target, exists } of results) {
            localPathCheckedRef.current.set(target.transferId, {
              path: target.localPath,
              status: target.status,
              updatedAt: target.updatedAt,
              exists,
            });
          }
          const snapshot: Record<string, boolean> = {};
          for (const target of targets) {
            const cached = localPathCheckedRef.current.get(target.transferId);
            if (cached) snapshot[target.transferId] = cached.exists;
          }
          setLocalPathExistsByTransferId(snapshot);
        })
        .catch((error) => {
          console.warn("[helm] failed to check local transfer paths:", getErrorMessage(error));
        });
    }, 180);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [localPathCheckKey, open]);

  async function handleFileSelect() {
    const openCycle = openCycleRef.current;
    try {
      const { open: openDialog } = await import("@tauri-apps/plugin-dialog");
      const selected = await openDialog({ title: "选择上传文件", multiple: true });
      if (!mountedRef.current || !openRef.current || openCycleRef.current !== openCycle || !selected) return;
      const paths = Array.isArray(selected) ? selected : [selected];
      if (paths.length > 0) onUploadFiles(paths);
    } catch (error) {
      if (mountedRef.current && openRef.current && openCycleRef.current === openCycle) {
        message.error(`选择上传文件失败：${getErrorMessage(error)}`);
      }
    }
  }

  function handleClear() {
    if (clearing) return;
    const openCycle = openCycleRef.current;
    // 清空记录会同时清理已完成传输、保存历史与备份记录，增加二次确认防止误触。
    modal.confirm({
      title: "清空全部历史记录？",
      content: "将清空所有已结束的传输记录、文件保存记录与备份记录（不会删除实际本地或远端文件）。",
      okText: "确认清空",
      cancelText: "取消",
      okButtonProps: { danger: true },
      onOk: async () => {
        if (!mountedRef.current || !openRef.current || openCycleRef.current !== openCycle) return;
        setClearing(true);
        try {
          await onClear();
        } catch (error) {
          if (mountedRef.current && openRef.current && openCycleRef.current === openCycle) {
            message.error(`清空任务记录失败：${getErrorMessage(error)}`);
          }
        } finally {
          if (mountedRef.current && openRef.current && openCycleRef.current === openCycle) {
            setClearing(false);
          }
        }
      },
    });
  }

  function restoreBackup(record: BackupRecord) {
    const openCycle = openCycleRef.current;
    modal.confirm({
      title: "恢复此备份",
      content: `将恢复 ${record.fileName}，并断开当前所有连接。`,
      okText: "恢复",
      cancelText: "取消",
      okButtonProps: { danger: true },
      onOk: async () => {
        if (!openRef.current || openCycleRef.current !== openCycle) return;
        await onRestoreBackup(record.id);
        if (mountedRef.current && openRef.current && openCycleRef.current === openCycle) {
          message.success("备份已恢复");
        }
      },
    });
  }

  function removeBackup(record: BackupRecord) {
    const openCycle = openCycleRef.current;
    modal.confirm({
      title: "删除备份记录",
      content: "仅删除记录，不会删除备份文件。",
      okText: "删除",
      cancelText: "取消",
      okButtonProps: { danger: true },
      onOk: async () => {
        if (!openRef.current || openCycleRef.current !== openCycle) return;
        await onRemoveBackup(record.id);
        if (mountedRef.current && openRef.current && openCycleRef.current === openCycle) {
          message.success("备份记录已删除");
        }
      },
    });
  }

  const filterCounts = useMemo(() => {
    const activeCount = transfers.filter(isActiveTransfer).length
      + saveRecords.filter((item) => item.status === "saving").length;
    const failedCount = transfers.filter((item) => item.status === "failed" || item.status === "canceled").length
      + saveRecords.filter((item) => item.status === "failed").length
      + backupRecords.filter((item) => item.status === "failed").length;
    return {
      all: total,
      active: activeCount,
      failed: failedCount,
      save: saveRecords.length,
      backup: backupRecords.length,
    };
  }, [backupRecords, saveRecords, total, transfers]);

  const filteredRecords = useMemo(() => {
    if (filterKey === "all") return { transfers, saveRecords, backupRecords };
    if (filterKey === "active") {
      return {
        transfers: transfers.filter(isActiveTransfer),
        saveRecords: saveRecords.filter((item) => item.status === "saving"),
        backupRecords: [] as BackupRecord[],
      };
    }
    if (filterKey === "failed") {
      return {
        transfers: transfers.filter((item) => item.status === "failed" || item.status === "canceled"),
        saveRecords: saveRecords.filter((item) => item.status === "failed"),
        backupRecords: backupRecords.filter((item) => item.status === "failed"),
      };
    }
    if (filterKey === "save") {
      return { transfers: [] as TransferInfo[], saveRecords, backupRecords: [] as BackupRecord[] };
    }
    return { transfers: [] as TransferInfo[], saveRecords: [] as FileSaveRecord[], backupRecords };
  }, [backupRecords, filterKey, saveRecords, transfers]);

  const unifiedRecords = useMemo(() => {
    const unified: UnifiedRecord[] = [];
    for (const record of filteredRecords.backupRecords) {
      unified.push({ type: "backup", timestamp: new Date(record.createdAt).getTime() || 0, record });
    }
    for (const record of filteredRecords.saveRecords) {
      unified.push({ type: "save", timestamp: new Date(record.savedAt).getTime() || 0, record });
    }
    for (const record of filteredRecords.transfers) {
      unified.push({ type: "transfer", timestamp: new Date(record.createdAt).getTime() || 0, record });
    }
    unified.sort((a, b) => {
      const aActive = isActiveRecord(a);
      const bActive = isActiveRecord(b);
      if (aActive !== bActive) return aActive ? -1 : 1;
      return b.timestamp - a.timestamp;
    });
    return unified;
  }, [filteredRecords]);

  const filteredTotal = unifiedRecords.length;
  const visibleRecords = useMemo(
    () => unifiedRecords.slice(0, visibleCount),
    [unifiedRecords, visibleCount],
  );
  const remainingCount = Math.max(0, filteredTotal - visibleRecords.length);

  return (
    <Drawer
      open={open}
      title={`任务记录${total ? ` · ${total} 条` : ""}`}
      placement="right"
      size={440}
      closable={false}
      className="transferDrawer"
      extra={
        <Space size={4}>
          <Tooltip title="上传文件">
            <Button
              aria-label="上传文件"
              icon={<UploadOutlined />}
              size="small"
              type="text"
              disabled={!canUpload}
              onClick={() => void handleFileSelect()}
            />
          </Tooltip>
          <Tooltip title="清空记录">
            <Button
              aria-label="清空记录"
              icon={<ClearOutlined />}
              size="small"
              type="text"
              disabled={total === 0 || clearing}
              loading={clearing}
              onClick={() => void handleClear()}
            />
          </Tooltip>
          <Tooltip title="关闭">
            <Button
              aria-label="关闭"
              icon={<CloseOutlined />}
              size="small"
              type="text"
              onClick={onClose}
            />
          </Tooltip>
        </Space>
      }
      onClose={onClose}
    >
      {total === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无任务记录" />
      ) : (
        <div className="transferDrawerBody">
          <div className="transferFilterBar" role="tablist" aria-label="任务筛选">
            {([
              { key: "all", label: "全部", count: filterCounts.all },
              { key: "active", label: "进行中", count: filterCounts.active },
              { key: "failed", label: "异常", count: filterCounts.failed },
              { key: "save", label: "保存", count: filterCounts.save },
              { key: "backup", label: "备份", count: filterCounts.backup },
            ] as const).map((pill) => (
              <button
                key={pill.key}
                type="button"
                role="tab"
                aria-selected={filterKey === pill.key}
                className={`transferFilterPill${filterKey === pill.key ? " is-active" : ""}${pill.key === "failed" && pill.count > 0 ? " is-danger" : ""}`}
                onClick={() => setFilterKey(pill.key)}
              >
                <span>{pill.label}</span>
                <em>{pill.count}</em>
              </button>
            ))}
          </div>
          {filteredTotal === 0 ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前筛选条件下暂无记录" />
          ) : (
            <div className="transferList">
              {renderUnifiedRecords(visibleRecords, {
                isDark,
                sessionLookup,
                localPathExistsByTransferId,
                onPause,
                onResume,
                onCancel,
                onRetry,
                onRemove,
                onRetrySave,
                onRemoveSave,
                onRestoreBackup: restoreBackup,
                onRemoveBackup: removeBackup,
                onOpenDir,
              })}
              {remainingCount > 0 && (
                <button
                  type="button"
                  className="transferLoadMoreBtn"
                  onClick={() => setVisibleCount((current) => current + LOAD_MORE_STEP)}
                >
                  加载更多记录（还有 {remainingCount} 条）
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </Drawer>
  );
}, (prev, next) => {
  // 抽屉关闭状态下完全跳过重渲染，避免遥测每秒刷新带动隐藏抽屉全量重算
  if (!prev.open && !next.open) return true;
  return (
    prev.open === next.open
    && prev.transfers === next.transfers
    && prev.sessions === next.sessions
    && prev.saveRecords === next.saveRecords
    && prev.backupRecords === next.backupRecords
    && prev.canUpload === next.canUpload
  );
});

interface RenderRecordContext {
  isDark: boolean;
  sessionLookup: TransferSessionLookup;
  localPathExistsByTransferId: LocalPathExistsMap;
  onPause: (id: string) => void;
  onResume: (id: string) => void;
  onCancel: (id: string) => void;
  onRetry: (id: string) => void;
  onRemove: (id: string) => void;
  onOpenDir: (path: string) => void;
  onRetrySave: (id: string) => void;
  onRemoveSave: (id: string) => void;
  onRestoreBackup: (record: BackupRecord) => void;
  onRemoveBackup: (record: BackupRecord) => void;
}

type UnifiedRecord =
  | { type: "backup"; timestamp: number; record: BackupRecord }
  | { type: "save"; timestamp: number; record: FileSaveRecord }
  | { type: "transfer"; timestamp: number; record: TransferInfo };

function renderUnifiedRecords(items: UnifiedRecord[], props: RenderRecordContext) {
  return items.map((item) => {
    switch (item.type) {
      case "backup":
        return renderBackupRecord(item.record, props);
      case "save":
        return renderSaveRecord(item.record, props);
      case "transfer":
        return renderTransferRecord(item.record, props);
    }
  });
}

function isActiveRecord(item: UnifiedRecord): boolean {
  if (item.type === "transfer") {
    return isActiveTransfer(item.record);
  }
  if (item.type === "save") {
    return item.record.status === "saving";
  }
  return false;
}

function renderBackupRecord(record: BackupRecord, props: RenderRecordContext) {
  const restorable = record.status === "success";
  return (
    <article className="transferListItem backupRecordItem" key={`backup-${record.id}`}>
      <div className="transferListHeader">
        <div className="transferListTitle">
          <strong title={record.fileName}>{record.fileName}</strong>
          <span>
            {backupKindText(record.targetKind)} 备份 ·{" "}
            <span className={`saveRecordInlineStatus saveRecordInlineStatus-${record.status}`}>
              {backupStatusText(record.status)}
            </span>
          </span>
        </div>
        <div className="transferCardActions">
          {restorable && (
            <button
              type="button"
              className="transferCardBtn"
              aria-label="恢复备份"
              title="恢复此备份"
              onClick={() => props.onRestoreBackup(record)}
            >
              <ReloadOutlined />
            </button>
          )}
          <button
            type="button"
            className="transferCardBtn is-danger"
            aria-label="删除备份记录"
            title="删除记录"
            onClick={() => props.onRemoveBackup(record)}
          >
            <DeleteOutlined />
          </button>
        </div>
      </div>
      <div className="transferListPaths">
        <span title={record.targetPath}>位置：{record.targetPath}</span>
        <span>大小：{formatBytes(record.size)}</span>
        <span>时间：{formatBeijingDateTime(record.createdAt)}</span>
      </div>
      {record.error && <div className="transferListError">{record.error}</div>}
    </article>
  );
}

function renderSaveRecord(record: FileSaveRecord, props: RenderRecordContext) {
  const retryable = record.status === "failed" && !record.superseded;
  const removable = record.status !== "saving";
  return (
    <article className="transferListItem saveRecordItem" key={`save-${record.id}`}>
      <div className="transferListHeader">
        <div className="transferListTitle">
          <strong title={record.path}>{record.name}</strong>
          <span>
            编辑保存 · <span className={`saveRecordInlineStatus saveRecordInlineStatus-${record.status}`}>{record.superseded ? "已有更新版本" : saveStatusText(record.status)}</span>
          </span>
        </div>
        <div className="transferCardActions">
          {retryable && (
            <button
              type="button"
              className="transferCardBtn"
              aria-label="重试保存"
              title="重试保存"
              onClick={() => props.onRetrySave(record.id)}
            >
              <ReloadOutlined />
            </button>
          )}
          {removable && (
            <button
              type="button"
              className="transferCardBtn is-danger"
              aria-label="删除保存记录"
              title="删除记录"
              onClick={() => props.onRemoveSave(record.id)}
            >
              <DeleteOutlined />
            </button>
          )}
        </div>
      </div>
      <div className="transferListPaths">
        <span title={record.directory}>目录：{record.directory}</span>
        <span>时间：{formatBeijingDateTime(record.savedAt)}</span>
      </div>
      {record.error && <div className="transferListError">{record.error}</div>}
    </article>
  );
}

function renderTransferRecord(transfer: TransferInfo, props: RenderRecordContext) {
  const percent = transfer.status === "completed"
    ? 100
    : transfer.bytesTotal
      ? Math.min(100, Math.round((transfer.bytesDone / transfer.bytesTotal) * 100))
      : 0;
  const running = transfer.status === "queued" || transfer.status === "running";
  const paused = transfer.status === "paused";
  const retryable = transfer.status === "failed" || transfer.status === "canceled";
  const targetSession = sessionForTransfer(transfer, props.sessionLookup);
  const targetConnected = Boolean(targetSession?.state === "connected" && targetSession.sftpId);
  const localMissing =
    shouldCheckTransferLocalPath(transfer) && props.localPathExistsByTransferId[transfer.transferId] === false;
  const retryDisabled = retryable && (!targetConnected || (transfer.direction === "upload" && localMissing));
  const retryTitle = retryDisabled
    ? localMissing && transfer.direction === "upload"
      ? "本地文件不存在"
      : "目标终端未连接"
    : transfer.direction === "upload" ? "重试上传" : "重新下载";
  const progressTone = transferProgressStatus(transfer) ?? (transfer.status === "completed" ? "success" : "normal");
  return (
    <TransferDetailTooltip
      key={`transfer-${transfer.transferId}`}
      isDark={props.isDark}
      status={transfer.status}
      renderTitle={() => transferDetailTooltip(transfer, targetSession, localMissing)}
    >
      <article className="transferListItem">
        <div className="transferListHeader">
          <div className="transferListTitle">
            <strong>{transferName(transfer)}</strong>
            <span>
              {transfer.direction === "upload" ? "上传" : "下载"} ·{" "}
              <span className={`transferInlineStatus transferInlineStatus-${transferStatusTone(transfer)}`}>
                {transferStatusText(transfer)}
              </span>
              {localMissing && (
                <>
                  {" · "}
                  <span className="transferInlineStatus transferInlineStatus-failed transferLocalMissingBadge">
                    本地文件不存在
                  </span>
                </>
              )}
            </span>
          </div>
          <div className="transferCardActions">
            {running && (
              <button
                type="button"
                className="transferCardBtn"
                aria-label="暂停传输"
                title="暂停"
                onClick={() => props.onPause(transfer.transferId)}
              >
                <PauseOutlined />
              </button>
            )}
            {paused && (
              <button
                type="button"
                className="transferCardBtn"
                aria-label="继续传输"
                title="继续"
                onClick={() => props.onResume(transfer.transferId)}
              >
                <PlayCircleOutlined />
              </button>
            )}
            {retryable && (
              <button
                type="button"
                className="transferCardBtn"
                aria-label="重试传输"
                title={retryTitle}
                disabled={retryDisabled}
                onClick={() => props.onRetry(transfer.transferId)}
              >
                <ReloadOutlined />
              </button>
            )}
            {(running || paused) && (
              <button
                type="button"
                className="transferCardBtn is-danger"
                aria-label="停止传输"
                title="停止"
                onClick={() => props.onCancel(transfer.transferId)}
              >
                <StopOutlined />
              </button>
            )}
            {transfer.direction === "download" && (
              <button
                type="button"
                className="transferCardBtn"
                aria-label="打开文件夹"
                title="打开文件夹"
                onClick={() => props.onOpenDir(transfer.localPath)}
              >
                <FolderOpenOutlined />
              </button>
            )}
            {canRemoveTransfer(transfer) && (
              <button
                type="button"
                className="transferCardBtn is-danger"
                aria-label="删除传输记录"
                title="删除记录"
                onClick={() => props.onRemove(transfer.transferId)}
              >
                <DeleteOutlined />
              </button>
            )}
          </div>
        </div>
        <div className="transferListPaths">
          <span>
            {transfer.direction === "upload" ? "目标终端" : "来源终端"}：{targetSession?.name ?? "未知终端"}
            {targetSession ? ` · ${targetConnected ? "已连接" : "未连接"}` : ""}
          </span>
          <span>来源：{transferSourcePath(transfer)}</span>
          <span>{transfer.direction === "upload" ? "目标" : "保存"}：{transferTargetPath(transfer)}</span>
        </div>
        <div
          className={`transferSlimProgress is-${progressTone}`}
          role="progressbar"
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <span style={{ width: `${percent}%` }} />
        </div>
        <div className="transferListMeta">
          <span>{formatBytes(transfer.bytesDone)} / {formatBytes(transfer.bytesTotal)}</span>
          <span>{formatTransferSpeed(transfer)}</span>
        </div>
        {transfer.error && !isTransferDone(transfer) && <div className="transferListError">{transfer.error}</div>}
      </article>
    </TransferDetailTooltip>
  );
}

interface TransferDetailTooltipProps {
  isDark: boolean;
  status: TransferInfo["status"];
  renderTitle: () => ReactNode;
  children: ReactElement;
}

function TransferDetailTooltip({ isDark, status, renderTitle, children }: TransferDetailTooltipProps) {
  const [armed, setArmed] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);

  useEffect(() => {
    setPreviewOpen(false);
  }, [status]);

  if (!armed) {
    return (
      <div
        className="transferDetailTrigger"
        onMouseEnter={() => {
          setArmed(true);
          setPreviewOpen(true);
        }}
      >
        {children}
      </div>
    );
  }

  return (
    <Tooltip
      open={previewOpen}
      onOpenChange={setPreviewOpen}
      title={previewOpen ? renderTitle : undefined}
      placement="left"
      color={isDark ? "#171f30" : "#ffffff"}
      mouseLeaveDelay={0}
      destroyOnHidden
      classNames={{ root: "detailHoverTooltip transferDetailHoverTooltip" }}
    >
      <div className="transferDetailTrigger">{children}</div>
    </Tooltip>
  );
}

function sessionForTransfer(
  transfer: TransferInfo,
  sessionLookup: TransferSessionLookup,
) {
  return (
    sessionLookup.bySftpId.get(transfer.sftpId) ??
    sessionLookup.bySessionId.get(transfer.sessionId) ??
    null
  );
}

function shouldCheckTransferLocalPath(transfer: TransferInfo) {
  return !isActiveTransfer(transfer) && transfer.localPath.trim().length > 0;
}

function transferDetailTooltip(
  transfer: TransferInfo,
  targetSession: RemoteSession | null,
  localMissing: boolean,
) {
  return (
    <div className="detailHoverPanel transferDetailHoverPanel">
      <div className="detailHoverHeader">
        <div className="detailHoverTitle">{transferName(transfer)}</div>
        <div className={`detailHoverBadge detailHoverBadge-${transferStatusTone(transfer)}`}>
          {transfer.direction === "upload" ? "上传" : "下载"} · {transferStatusText(transfer)}
        </div>
      </div>
      <div className="detailHoverGrid">
        <span>终端</span>
        <strong>{targetSession?.name ?? "未知终端"}</strong>
        <span>来源</span>
        <strong>{transferSourcePath(transfer)}</strong>
        <span>{transfer.direction === "upload" ? "目标" : "保存"}</span>
        <strong>{transferTargetPath(transfer)}</strong>
        {localMissing && (
          <>
            <span>本地文件</span>
            <strong className="detailHoverError">不存在：{transfer.localPath}</strong>
          </>
        )}
        <span>大小</span>
        <strong>{formatBytes(transfer.bytesDone)} / {formatBytes(transfer.bytesTotal)}</strong>
        <span>创建时间</span>
        <strong>{formatBeijingDateTime(transfer.createdAt)}</strong>
        <span>更新时间</span>
        <strong>{formatBeijingDateTime(transfer.updatedAt)}</strong>
        {transfer.error && !isTransferDone(transfer) && (
          <>
            <span>错误</span>
            <strong className="detailHoverError">{transfer.error}</strong>
          </>
        )}
      </div>
    </div>
  );
}
