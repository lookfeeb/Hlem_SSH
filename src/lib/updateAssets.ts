import type { UpdateInfo } from "../types";

export function normalizeUpdateVersion(latestVersion: string | undefined, tagName: string | undefined) {
  const candidate = (latestVersion || tagName || "").trim();
  if (!candidate) return "";
  return candidate.replace(/^v/i, "");
}

export function canAutoInstallUpdate(update: UpdateInfo | null | undefined) {
  return update?.hasUpdate === true && update.signatureVerified === true
    && /^[a-f0-9]{64}$/i.test(update.asset?.sha256 ?? "");
}

export function updateAssetKey(update: UpdateInfo | null | undefined) {
  if (!update?.hasUpdate || !update.asset) return null;
  return [
    normalizeUpdateVersion(update.latestVersion, update.tagName),
    update.asset.downloadUrl,
    update.asset.sha256 ?? "",
    canAutoInstallUpdate(update),
  ].join("\u0000");
}
