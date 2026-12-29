import { useCallback, useEffect, useRef, useState } from "react";
import { appApi, type ApiLogEntry } from "../api/appApi";
import { appEvents } from "../api/appEvents";
import { API_LOG_LIMIT, mergeApiLogEntries } from "../lib/apiLogEntries";
import { getErrorMessage } from "../lib/configMapping";
import { useMountedRef } from "../lib/reactLifecycle";

export function useApiLogs() {
  const [logs, setLogs] = useState<ApiLogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const mountedRef = useMountedRef();
  // 查询期间的事件单独保留，避免同秒记录被较晚返回的旧快照挤出。
  const pendingLogsRef = useRef<ApiLogEntry[] | null>(null);

  const loadLogs = useCallback(async () => {
    if (pendingLogsRef.current) return;
    pendingLogsRef.current = [];
    setLoading(true);
    try {
      const items = await appApi.apiServerLogs();
      if (mountedRef.current) {
        setLogs(mergeApiLogEntries(items, pendingLogsRef.current));
        setError(null);
      }
    } catch (failure) {
      if (mountedRef.current) setError(getErrorMessage(failure));
    } finally {
      pendingLogsRef.current = null;
      if (mountedRef.current) setLoading(false);
    }
  }, [mountedRef]);

  useEffect(() => {
    let mounted = true;
    let unlisten: (() => void) | null = null;
    let pollingTimer: number | null = null;
    void appEvents.onApiLog((entry) => {
      if (!mounted) return;
      const pending = pendingLogsRef.current;
      if (pending) {
        pending.push(entry);
        if (pending.length > API_LOG_LIMIT) pending.shift();
      }
      setLogs((current) => mergeApiLogEntries(current, [entry]));
    }).then((unsubscribe) => {
      if (!mounted) { unsubscribe(); return; }
      unlisten = unsubscribe;
      setLive(true);
      // Merge after subscribing so events arriving during the snapshot are preserved.
      void loadLogs();
    }).catch((failure) => {
      console.warn("[helm] failed to subscribe api logs:", getErrorMessage(failure));
      if (mounted) {
        void loadLogs();
        pollingTimer = window.setInterval(() => void loadLogs(), 3000);
      }
    });
    return () => {
      mounted = false;
      unlisten?.();
      if (pollingTimer !== null) clearInterval(pollingTimer);
    };
  }, [loadLogs]);

  return { logs, loading, error, live, loadLogs };
}
