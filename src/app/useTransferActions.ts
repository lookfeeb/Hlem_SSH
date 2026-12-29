import { useRef, type MutableRefObject } from "react";
import { confirmOverwrite } from "./confirmOverwrite";
import { remoteApi } from "../api/remoteApi";
import { getErrorCode, getErrorMessage } from "../lib/configMapping";
import { useMountedRef } from "../lib/reactLifecycle";
import { mergeTransferInfo, replaceRetriedTransfer } from "../lib/transferRecords";
import type { RemoteSession, TransferInfo } from "../types";

type TransferStateApi = {
  transfersRef: MutableRefObject<TransferInfo[]>;
  setPersistedTransfers: (updater: TransferInfo[] | ((current: TransferInfo[]) => TransferInfo[])) => void;
};

type UseTransferActionsOptions = TransferStateApi & {
  sessionsRef: MutableRefObject<RemoteSession[]>;
  activeSessionId: string;
  appendTerminal: (sessionId: string, kind: "error", content: string) => void;
};

export function useTransferActions({
  sessionsRef,
  transfersRef,
  setPersistedTransfers,
  activeSessionId,
  appendTerminal,
}: UseTransferActionsOptions) {
  const mountedRef = useMountedRef();
  const retryingRef = useRef(new Set<string>());

  function upsertTransfer(payload: TransferInfo) {
    if (!mountedRef.current) return;
    setPersistedTransfers((current) => {
      const existing = current.findIndex((transfer) => transfer.transferId === payload.transferId);
      if (existing === -1) return [payload, ...current];
      const next = [...current];
      const merged = mergeTransferInfo(next[existing], payload);
      if (merged === next[existing]) return current;
      next[existing] = merged;
      return next;
    });
  }

  function sessionForTransfer(transfer: TransferInfo) {
    return (
      sessionsRef.current.find((session) => session.sftpId === transfer.sftpId) ??
      sessionsRef.current.find((session) => session.id === transfer.sessionId) ??
      null
    );
  }

  async function pauseTransfer(transferId: string) {
    const previous = transfersRef.current.find((transfer) => transfer.transferId === transferId);
    if (!previous) return;
    setPersistedTransfers((current) =>
      current.map((transfer) =>
        transfer.transferId === transferId ? { ...transfer, status: "paused", speedKbps: 0 } : transfer,
      ),
    );
    try {
      const transfer = await remoteApi.pauseTransfer(transferId);
      if (mountedRef.current) upsertTransfer(transfer);
    } catch (error) {
      if (!mountedRef.current) return;
      setPersistedTransfers((current) =>
        current.map((transfer) =>
          transfer.transferId === transferId && transfer.status === "paused" ? previous : transfer,
        ),
      );
      appendTransferError(previous, error);
    }
  }

  async function resumeTransfer(transferId: string) {
    const previous = transfersRef.current.find((transfer) => transfer.transferId === transferId);
    if (!previous) return;
    setPersistedTransfers((current) =>
      current.map((transfer) =>
        transfer.transferId === transferId ? { ...transfer, status: "running" } : transfer,
      ),
    );
    try {
      const transfer = await remoteApi.resumeTransfer(transferId);
      if (mountedRef.current) upsertTransfer(transfer);
    } catch (error) {
      if (!mountedRef.current) return;
      setPersistedTransfers((current) =>
        current.map((transfer) =>
          transfer.transferId === transferId && transfer.status === "running" ? previous : transfer,
        ),
      );
      appendTransferError(previous, error);
    }
  }

  async function cancelTransfer(transferId: string) {
    const transfer = transfersRef.current.find((item) => item.transferId === transferId);
    try {
      await remoteApi.cancelTransfer(transferId);
    } catch (error) {
      if (mountedRef.current) appendTransferError(transfer, error);
    }
  }

  async function retryTransfer(transferId: string) {
    const transfer = transfersRef.current.find((item) => item.transferId === transferId);
    if (!transfer) return;
    const targetSession = sessionForTransfer(transfer);
    if (!targetSession?.sftpId || targetSession.state !== "connected") {
      appendTerminal(targetSession?.id ?? activeSessionId, "error", "目标终端未连接，无法重试传输");
      return;
    }
    if (retryingRef.current.has(transferId)) return;
    retryingRef.current.add(transferId);
    const sftpId = targetSession.sftpId;
    try {
      let next: TransferInfo;
      try {
        next = await remoteApi.retryTransfer(transferId, sftpId);
      } catch (error) {
        if (getErrorCode(error) !== "transferNeedsOverwrite" || !mountedRef.current) throw error;
        const target = transfer.direction === "upload" ? transfer.remotePath : transfer.localPath;
        const location = transfer.direction === "upload" ? "远端" : "本地";
        if (!(await confirmOverwrite(location + "文件已存在，是否覆盖？\n" + target))) return;
        if (!mountedRef.current || !transfersRef.current.some((item) => item.transferId === transferId)) return;
        const current = sessionForTransfer(transfer);
        if (current?.sftpId !== sftpId || current.state !== "connected") {
          throw new Error("当前 SFTP 会话已变化，请重新确认");
        }
        next = await remoteApi.retryTransfer(transferId, sftpId, true);
      }
      if (mountedRef.current) {
        setPersistedTransfers((current) => replaceRetriedTransfer(current, transferId, next));
      }
    } catch (error) {
      if (mountedRef.current) appendTerminal(targetSession.id, "error", getErrorMessage(error));
    } finally {
      retryingRef.current.delete(transferId);
    }
  }

  async function removeTransfer(transferId: string) {
    const previous = transfersRef.current.find((transfer) => transfer.transferId === transferId);
    if (!previous) return;
    setPersistedTransfers((current) => current.filter((transfer) => transfer.transferId !== transferId));
    try {
      // Only this ID was removed. A returned history snapshot can predate newer events.
      await remoteApi.removeTransfer(transferId);
      if (mountedRef.current) {
        setPersistedTransfers((current) => current.filter((item) => item.transferId !== transferId));
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setPersistedTransfers((current) =>
        current.some((transfer) => transfer.transferId === transferId) ? current : [previous, ...current],
      );
      appendTransferError(previous, error);
    }
  }

  function appendTransferError(transfer: TransferInfo | undefined, error: unknown) {
    const sessionId = transfer ? sessionForTransfer(transfer)?.id : null;
    appendTerminal(sessionId ?? activeSessionId, "error", getErrorMessage(error));
  }

  return {
    upsertTransfer,
    pauseTransfer,
    resumeTransfer,
    cancelTransfer,
    retryTransfer,
    removeTransfer,
  };
}
