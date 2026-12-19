const MAX_STABLE_SNAPSHOT_ATTEMPTS = 5;

export async function loadStableSnapshot<T>(
  query: () => Promise<T>,
  readEventVersion: () => number,
  isCurrent: () => boolean,
): Promise<T | undefined> {
  // 限制最大重试次数，避免高频传输进度事件持续推进版本号时陷入无限 IPC 循环。
  let attempts = 0;
  while (isCurrent() && attempts < MAX_STABLE_SNAPSHOT_ATTEMPTS) {
    attempts += 1;
    const eventVersion = readEventVersion();
    const snapshot = await query();
    if (!isCurrent()) return undefined;
    if (eventVersion !== readEventVersion()) continue;
    return snapshot;
  }
  return undefined;
}
