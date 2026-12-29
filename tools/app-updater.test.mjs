import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as updateAssets from "../src/lib/updateAssets.ts";

const source = readFileSync(new URL("../src/app/useAppUpdater.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const release = {
  hasUpdate: true, latestVersion: "0.0.65", signatureVerified: true,
  asset: { name: "setup.exe", downloadUrl: "https://example.com/setup.exe", sha256: "ab".repeat(32) },
};

// Exercise the real updater without a WebView or launching an installer.
async function updater(target = release) {
  const calls = [];
  const errors = [];
  const appApi = {
    checkUpdate: async () => target,
    downloadSignedUpdate: async (...args) => { calls.push(args); return "downloads/setup.exe"; },
    installUpdate: async (path) => { calls.push(path); },
  };
  const noop = () => {};
  const imports = {
    antd: { Modal: { error: ({ title }) => errors.push(title) } },
    react: { useRef: (current) => ({ current }), useState: (v) => [v, noop], useEffect: noop },
    "../api/appApi": { appApi },
    "../api/vaultApi": { vaultApi: { settingsIgnoreUpdateVersion: async () => ({}) } },
    "../lib/configMapping": { getErrorMessage: String },
    "../lib/reactLifecycle": { useMountedRef: () => ({ current: true }) },
    "../lib/updateAssets": updateAssets,
  };
  const mod = {};
  new Function("require", "exports", outputText)((key) => imports[key], mod);
  const hook = mod.useAppUpdater({
    appReady: true, appInfo: { version: "0.0.63", arch: "x64" }, setAppInfo: noop,
    configSnapshotRef: { current: undefined }, applyConfigSnapshot: noop,
  });
  await hook.checkForUpdate(false);
  return { hook, calls, errors, appApi };
}

test("checking leaves sessions alone, double-clicking downloads and installs only once", async () => {
  const { hook, calls, errors } = await updater();
  assert.deepEqual(calls, []);
  await Promise.all([hook.downloadUpdate(release), hook.downloadUpdate(release)]);
  assert.deepEqual(calls, [[release.asset.downloadUrl, release.asset.name, release.asset.sha256], "downloads/setup.exe"]);
  assert.deepEqual(errors, []);
});

test("an unsigned release or invalid digest cannot start automatic installation", async () => {
  for (const target of [
    { ...release, signatureVerified: false },
    ...[undefined, " ", "x".repeat(64), "ab"].map((sha256) => ({ ...release, asset: { ...release.asset, sha256 } })),
  ]) {
    const { hook, calls } = await updater(target);
    await hook.downloadUpdate(target);
    assert.equal(calls.length, 1);
    assert.ok(Array.isArray(calls[0]));
  }
});

test("ignoring a version, changing releases or losing verification invalidates an active download", async () => {
  for (const next of [null, { ...release, latestVersion: "0.0.66" }, { ...release, signatureVerified: false }]) {
    const { hook, calls, appApi } = await updater();
    const download = Promise.withResolvers();
    appApi.downloadSignedUpdate = () => download.promise;
    const pending = hook.downloadUpdate(release);
    if (next) {
      appApi.checkUpdate = async () => next;
      await hook.checkForUpdate(false);
    } else {
      await hook.ignoreUpdateVersion(release);
    }
    download.resolve("stale.exe");
    await pending;
    assert.deepEqual(calls, []);
  }
});

test("a failed download never installs and the user can retry", async () => {
  const { hook, appApi, calls, errors } = await updater();
  appApi.downloadSignedUpdate = async () => { throw Error("checksum mismatch"); };
  await hook.downloadUpdate(release);
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, ["下载更新失败"]);
  appApi.downloadSignedUpdate = async () => "retry.exe";
  await hook.downloadUpdate(release);
  assert.deepEqual(calls, ["retry.exe"]);
});

test("installer launch errors are reported separately", async () => {
  const { hook, appApi, errors } = await updater();
  appApi.installUpdate = async () => { throw Error("launch failed"); };
  await hook.downloadUpdate(release);
  assert.deepEqual(errors, ["启动安装程序失败"]);
});
