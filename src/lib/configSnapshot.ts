import type { ConfigSnapshot } from "../types";

// 严格要求新版本大于当前 revision，避免同一变更的 IPC 返回值与 config://changed 广播重复触发全量会话重建。
export function isConfigSnapshotCurrent(
  current: ConfigSnapshot | undefined,
  candidate: ConfigSnapshot,
) {
  return !current || candidate.revision > current.revision;
}
