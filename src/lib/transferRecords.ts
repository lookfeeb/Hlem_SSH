import type { BackupRecord, FileSaveRecord, TransferInfo } from "../types";
import { formatBytes } from "./format";
import { getAnyPathBaseName } from "./path";

export function transferName(transfer: TransferInfo) {
  return getAnyPathBaseName(transfer.localPath) || getAnyPathBaseName(transfer.remotePath) || transfer.remotePath;
}

export function transferSourcePath(transfer: TransferInfo) {
  return transfer.direction === "upload" ? parentPath(transfer.localPath) : parentPath(transfer.remotePath);
}

export function transferTargetPath(transfer: TransferInfo) {
  return transfer.direction === "upload" ? parentPath(transfer.remotePath) : parentPath(transfer.localPath);
}

function parentPath(path: string) {
  const normalized = path.replace(/\\/g, "/");
  const index = normalized.lastIndexOf("/");
  if (index <= 0) return normalized || "/";
  if (/^[A-Za-z]:$/.test(normalized.slice(0, index))) return `${normalized.slice(0, index)}/`;
  return normalized.slice(0, index);
}

export function isActiveTransfer(transfer: TransferInfo) {
  return transfer.status === "queued" || transfer.status === "running" || transfer.status === "paused";
}

export function canRemoveTransfer(transfer: TransferInfo) {
  return !isActiveTransfer(transfer);
}

// 仅以后端终态 completed 判定完成，避免校验或替换阶段失败但字节数已满时被误判为已完成。
export function isTransferDone(transfer: TransferInfo) {
  return transfer.status === "completed";
}

export function mergeTransferInfo(current: TransferInfo, incoming: TransferInfo) {
  if (current.transferId !== incoming.transferId) return incoming;

  // Tauri events can overtake the original invoke result for very small files.
  // Never let a late queued/running snapshot revive an already finished task.
  if (isTerminalTransferStatus(current.status) && !isTerminalTransferStatus(incoming.status)) {
    return current;
  }

  const currentUpdatedAt = transferUpdatedAt(current);
  const incomingUpdatedAt = transferUpdatedAt(incoming);
  if (incomingUpdatedAt < currentUpdatedAt) return current;
  if (incomingUpdatedAt === currentUpdatedAt) {
    if (incoming.bytesDone < current.bytesDone) return current;
    if (transferStatusRank(incoming.status) < transferStatusRank(current.status)) return current;
  }

  return incoming;
}

// 快照负责补齐历史。请求期间新增或变更的任务以实时进度为准，已移除的 ID 不再恢复。
export function mergeTransferSnapshot(
  before: readonly TransferInfo[],
  current: readonly TransferInfo[],
  snapshot: readonly TransferInfo[],
): TransferInfo[] {
  if (before === current) return [...snapshot];
  const baseline = new Map(before.map((item) => [item.transferId, item]));
  const merged = new Map(snapshot.map((item) => [item.transferId, item]));
  for (const item of current) {
    const id = item.transferId;
    const previous = baseline.get(id);
    baseline.delete(id);
    if (previous === item) continue;
    const saved = merged.get(id);
    merged.set(id, saved ? mergeTransferInfo(saved, item) : item);
  }
  for (const id of baseline.keys()) merged.delete(id);
  return [...merged.values()];
}

export function replaceRetriedTransfer(
  current: TransferInfo[],
  previousTransferId: string,
  next: TransferInfo,
): TransferInfo[] {
  const existing = current.find((transfer) => transfer.transferId === next.transferId);
  const merged = existing ? mergeTransferInfo(existing, next) : next;
  return [merged, ...current.filter((transfer) => (
    transfer.transferId !== previousTransferId && transfer.transferId !== next.transferId
  ))];
}

function isTerminalTransferStatus(status: TransferInfo["status"]) {
  return status === "completed" || status === "failed" || status === "canceled";
}

function transferStatusRank(status: TransferInfo["status"]) {
  if (isTerminalTransferStatus(status)) return 2;
  if (status === "running" || status === "paused") return 1;
  return 0;
}

const transferTimes = new WeakMap<TransferInfo, { source: string; time: number }>();

export function transferUpdatedAt(transfer: TransferInfo) {
  const source = transfer.updatedAt || transfer.createdAt;
  const cached = transferTimes.get(transfer);
  if (cached && cached.source === source) return cached.time;
  const value = Date.parse(source);
  const time = Number.isFinite(value) ? value : 0;
  transferTimes.set(transfer, { source, time });
  return time;
}

export function transferStatusText(transfer: TransferInfo) {
  if (isTransferDone(transfer)) return "已完成";
  const map: Record<TransferInfo["status"], string> = {
    queued: "等待中",
    running: "传输中",
    paused: "已暂停",
    completed: "已完成",
    failed: "失败",
    canceled: "已停止",
  };
  return map[transfer.status];
}

export function transferStatusTone(transfer: TransferInfo) {
  if (isTransferDone(transfer)) return "success";
  if (transfer.status === "failed" || transfer.status === "canceled") return "failed";
  return "warning";
}

export function transferProgressStatus(transfer: TransferInfo) {
  if (isTransferDone(transfer)) return "success";
  if (transfer.status === "failed" || transfer.status === "canceled") return "exception";
  return "active";
}

export function formatTransferSpeed(transfer: TransferInfo) {
  if (transfer.status !== "running" || transfer.speedKbps <= 0) return "0 KB/s";
  return `${formatBytes(transfer.speedKbps * 1024)}/s`;
}

export function saveStatusText(status: FileSaveRecord["status"]) {
  if (status === "saving") return "保存中";
  if (status === "success") return "保存成功";
  return "保存失败";
}

export function backupStatusText(status: BackupRecord["status"]) {
  return status === "success" ? "备份成功" : "备份失败";
}

export function backupKindText(kind: BackupRecord["targetKind"]) {
  if (kind === "local") return "本地";
  if (kind === "webdav") return "WebDAV";
  if (kind === "s3") return "S3";
  if (kind === "cloud") return "云端";
  return kind;
}

export function clearFinishedFileSaveRecords(records: FileSaveRecord[]) {
  return records.filter((record) => record.status === "saving");
}

export function applyFileSaveResult(
  records: FileSaveRecord[],
  recordId: string,
  attempt: number,
  patch: Partial<FileSaveRecord>,
) {
  return records.map((record) => (
    record.id === recordId && record.attempt === attempt
      ? { ...record, ...patch, content: patch.status === "success" ? "" : record.content }
      : record
  ));
}

export function beginFileSaveRetry(
  records: FileSaveRecord[],
  recordId: string,
  savedAt: string,
): { records: FileSaveRecord[]; retry: FileSaveRecord | null } {
  const index = records.findIndex((record) => record.id === recordId);
  const current = index >= 0 ? records[index] : undefined;
  if (!current || current.status !== "failed" || current.superseded ||
      records.some((item) => item.targetKey === current.targetKey && item.status === "saving")) {
    return { records, retry: null };
  }
  const retry: FileSaveRecord = {
    ...current,
    attempt: current.attempt + 1,
    status: "saving",
    error: null,
    savedAt,
  };
  const next = [...records];
  next[index] = retry;
  return { records: next, retry };
}
