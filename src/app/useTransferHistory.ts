import { useRef, useState } from "react";
import { remoteApi } from "../api/remoteApi";
import { useMountedRef } from "../lib/reactLifecycle";
import { isActiveTransfer, mergeTransferSnapshot, transferUpdatedAt } from "../lib/transferRecords";
import type { TransferInfo } from "../types";

const TRANSFER_HISTORY_LIMIT = 100;

export function useTransferHistory() {
  const [transfers, setTransfersState] = useState<TransferInfo[]>([]);
  const transfersRef = useRef(transfers);
  const mountedRef = useMountedRef();
  const historyRequestRef = useRef(0);
  const pendingClearRef = useRef<ReturnType<typeof remoteApi.clearFinishedTransferHistory> | null>(null);

  function setTransfers(nextTransfers: TransferInfo[]) {
    const next = limitTransferHistory(nextTransfers);
    transfersRef.current = next;
    if (!mountedRef.current) return;
    setTransfersState(next);
  }

  async function refreshTransferHistory() {
    const requestId = ++historyRequestRef.current;
    const before = transfersRef.current;
    const snapshot = await remoteApi.transferHistorySnapshot();
    // 清空失败时仍需显示启动时读取的历史。成功时由清空响应更新列表。
    const clearing = pendingClearRef.current;
    if (clearing) await clearing.catch(() => undefined);
    if (!mountedRef.current || requestId !== historyRequestRef.current) return;
    setTransfers(mergeTransferSnapshot(before, transfersRef.current, snapshot.transfers));
  }

  function setPersistedTransfers(updater: TransferInfo[] | ((current: TransferInfo[]) => TransferInfo[])) {
    setTransfers(typeof updater === "function" ? updater(transfersRef.current) : updater);
  }

  function resetTransferHistory(nextTransfers: TransferInfo[] = []) {
    historyRequestRef.current += 1;
    pendingClearRef.current = null;
    setTransfers(nextTransfers);
  }

  async function clearFinishedTransferHistory() {
    if (pendingClearRef.current) {
      await pendingClearRef.current;
      return;
    }
    const before = transfersRef.current;
    const clearing = remoteApi.clearFinishedTransferHistory();
    pendingClearRef.current = clearing;
    try {
      const snapshot = await clearing;
      if (!mountedRef.current || pendingClearRef.current !== clearing) return;
      historyRequestRef.current += 1;
      setTransfers(mergeTransferSnapshot(before, transfersRef.current, snapshot.transfers));
    } finally {
      if (pendingClearRef.current === clearing) pendingClearRef.current = null;
    }
  }

  return {
    transfers,
    transfersRef,
    setPersistedTransfers,
    resetTransferHistory,
    refreshTransferHistory,
    clearFinishedTransferHistory,
  };
}

function limitTransferHistory(transfers: TransferInfo[]) {
  const byUpdatedDesc = (left: TransferInfo, right: TransferInfo) =>
    transferUpdatedAt(right) - transferUpdatedAt(left);
  const active: TransferInfo[] = [];
  const finished: TransferInfo[] = [];
  for (const item of transfers) {
    if (isActiveTransfer(item)) {
      active.push(item);
    } else {
      finished.push(item);
    }
  }
  active.sort(byUpdatedDesc);
  finished.sort(byUpdatedDesc);
  // 活跃任务全量保留，仅对已完成/失败/取消的历史记录做 100 条上限裁剪。
  return [...active, ...finished.slice(0, TRANSFER_HISTORY_LIMIT)];
}
