import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as paths from "../src/lib/path.ts";
import * as stateRef from "../src/lib/stateRef.ts";

// Load the actual hook functions without a WebView. Only React state and IPC are simulated.
function loadModule(name, imports) {
  const source = readFileSync(new URL("../src/" + name + ".ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const result = {};
  const resolve = (id) => {
    assert.ok(Object.hasOwn(imports, id), "Unexpected import " + id);
    return imports[id];
  };
  new Function("require", "exports", outputText)(resolve, result);
  return result;
}

const records = loadModule("lib/transferRecords", { "./path": paths, "./format": {} });
const common = {
  "../lib/transferRecords": records,
  "../lib/configMapping": { getErrorCode: (error) => error.code, getErrorMessage: String },
};
const useRef = (current) => ({ current });

function editor(writeRemoteTextRaw) {
  let history = [];
  const { useFileSaveRecords } = loadModule("app/useFileSaveRecords", {
    ...common,
    react: { useRef, useState: () => [history, (value) => { history = value; }] },
    "../lib/stateRef": stateRef,
    "../lib/path": paths,
  });
  return {
    ...useFileSaveRecords({
      writeRemoteTextRaw,
      sessionConfigId: (id) => id.split("::")[0],
      onSaveFailed: () => {},
    }),
    history: () => history,
  };
}

test("a later save supersedes failed writes across tabs even after deleting the success record", async () => {
  const writes = [];
  const app = editor(async (_, value) => {
    writes.push(value);
    if (writes.length === 1) throw Error("disconnected");
  });
  await assert.rejects(app.writeRemoteText("/tmp/./a", "old", "server::1"));
  const old = app.history()[0].id;
  await app.writeRemoteText("/tmp/a", "new", "server::2");
  assert.equal(app.history()[1].superseded, true);
  app.removeFileSaveRecord(app.history()[0].id);
  await app.retryFileSaveRecord(old);
  assert.deepEqual(writes, ["old", "new"]);
});

test("a retry blocks concurrent writes to the same file but leaves other servers independent", async () => {
  const gate = Promise.withResolvers();
  let attempts = 0;
  const app = editor(async (_, value) => {
    if (++attempts === 1) throw Error("disconnected");
    if (value === "old") await gate.promise;
  });
  await assert.rejects(app.writeRemoteText("/a", "old", "A"));
  const id = app.history()[0].id;
  await app.writeRemoteText("/a", "other", "B");
  const pending = app.retryFileSaveRecord(id);
  await app.retryFileSaveRecord(id);
  await assert.rejects(app.writeRemoteText("/a", "new", "A"), /正在保存/);
  gate.resolve();
  await pending;
  await app.retryFileSaveRecord(id);
  assert.equal(attempts, 3);
  assert.equal(app.history().find((item) => item.id === id).status, "success");
});

function transfers(remoteApi, confirmOverwrite, direction = "download") {
  const state = useRef([{
    transferId: "old", sessionId: "server", sftpId: "before",
    status: "failed", localPath: "C:/test", remotePath: "/test", direction,
  }]);
  const sessionsRef = useRef([{ id: "server", sftpId: "after", state: "connected" }]);
  const errors = [];
  const { useTransferActions } = loadModule("app/useTransferActions", {
    ...common,
    react: { useRef },
    "../api/remoteApi": { remoteApi },
    "../lib/reactLifecycle": { useMountedRef: () => useRef(true) },
    "./confirmOverwrite": { confirmOverwrite },
  });
  const actions = useTransferActions({
    transfersRef: state, sessionsRef,
    setPersistedTransfers: (update) => { state.current = update(state.current); },
    appendTerminal: (_, __, error) => errors.push(error),
  });
  return { ...actions, state, sessionsRef, errors };
}

for (const direction of ["upload", "download"]) {
  test(direction + " retries on the new connection only overwrite after explicit confirmation", async () => {
    const requests = [];
    let approved = false;
    const app = transfers({
      async retryTransfer(id, connection, overwrite = false) {
        requests.push([id, connection, overwrite]);
        if (!overwrite) throw { code: "transferNeedsOverwrite" };
        return { transferId: "new", status: "queued" };
      },
    }, async () => approved, direction);
    await app.retryTransfer("old");
    assert.equal(app.state.current[0].transferId, "old");
    approved = true;
    await Promise.all([app.retryTransfer("old"), app.retryTransfer("old")]);
    assert.deepEqual(requests, [
      ["old", "after", false], ["old", "after", false], ["old", "after", true],
    ]);
    assert.deepEqual(app.state.current.map((t) => t.transferId), ["new"]);
    assert.deepEqual(app.errors, []);
  });
}

test("a connection change during confirmation invalidates overwrite approval", async () => {
  let calls = 0;
  const app = transfers({
    async retryTransfer() {
      calls++;
      throw { code: "transferNeedsOverwrite" };
    },
  }, async () => {
    app.sessionsRef.current[0].sftpId = "another";
    return true;
  });
  await app.retryTransfer("old");
  assert.equal(calls, 1);
  assert.equal(app.errors.length, 1);
  assert.equal(app.state.current[0].transferId, "old");
});

test("a delayed removal snapshot cannot undo a completion or hide a new transfer", async () => {
  const gate = Promise.withResolvers();
  const app = transfers({ removeTransfer: () => gate.promise });
  const running = { transferId: "b", status: "running" };
  app.upsertTransfer(running);
  const pending = app.removeTransfer("old");
  app.upsertTransfer({ ...running, status: "completed" });
  app.upsertTransfer({ transferId: "c", status: "queued" });
  gate.resolve({ transfers: [running] });
  await pending;
  assert.deepEqual(app.state.current.map((item) => [item.transferId, item.status]), [
    ["c", "queued"], ["b", "completed"],
  ]);
});

test("log IDs preserve independent calls while deduplicating snapshots and live events", () => {
  const { mergeApiLogEntries } = loadModule("lib/apiLogEntries", {});
  const a = { id: "a", timestamp: "2026-01-01 12:00:00", action: "exec", success: true, detail: "test", durationMs: 10, response: "x".repeat(120) };
  const b = { ...a, id: "b" };
  const c = { ...a, id: "c", response: "x".repeat(59) + "y" + "x".repeat(60) };
  assert.deepEqual(mergeApiLogEntries([a], [a, b, c]).map((item) => item.id), ["a", "b", "c"]);
});

for (const kind of ["copy", "move", "rename"]) {
  test(kind + " only overwrites after confirmation for the same connection and resolved path", async () => {
    for (const choice of ["cancel", "reconnect", "confirm"]) {
      const session = { id: "s", sftpId: "initial" };
      const calls = [];
      const execute = async (...args) => {
        calls.push(args);
        if (!args[3]) throw { code: "transferNeedsOverwrite" };
      };
      const { useSftpFiles } = loadModule("app/useSftpFiles", {
        ...common,
        react: { useRef },
        "../lib/path": paths,
        "../lib/reactLifecycle": { useMountedRef: () => useRef(true) },
        "../api/appApi": {},
        "../api/remoteApi": { remoteApi: { [kind === "copy" ? "copy" : "rename"]: execute, resolveTarget: async () => "/dest/file" } },
        "./appHelpers": { remoteSessionPath: () => "/" },
        "./sftpSessionState": { resolveSftpSessionTarget: () => session },
        "./remoteDownloadPlan": {},
        "./confirmOverwrite": { confirmOverwrite: async () => {
          if (choice === "reconnect") session.sftpId = "new";
          return choice !== "cancel";
        } },
      });
      const hook = useSftpFiles({ activeSession: session, sessionsRef: useRef([session]) });
      const target = kind === "rename" ? "/dest" : "/dest/file";
      const dirs = await hook.runFileOperation("s", { kind, sourcePath: "/source", targetPath: "/dest" });
      const expected = [["initial", "/source", target, false]];
      if (choice === "confirm") expected.push(["initial", "/source", target, true]);
      assert.deepEqual(calls, expected);
      assert.equal(dirs.length > 0, choice === "confirm");
    }
  });
}

test("manual backup applies the latest records even when one or all targets failed", async () => {
  for (const failures of [[], ["local"], ["local", "s3"]]) {
    const snapshot = { data: { backupRecords: [] } };
    let applied;
    const { useBackupWorkflow } = loadModule("app/useBackupWorkflow", {
      react: { useRef, useState: (value) => [value, () => {}] },
      "../api/vaultApi": { vaultApi: { backupRunNow: async () => [snapshot, failures] } },
      "../lib/reactLifecycle": { useMountedRef: () => useRef(true) },
      "../lib/exclusiveAsync": { createExclusiveAsyncRunner: () => ({ run: (work) => work() }) },
    });
    const hook = useBackupWorkflow({ applyConfigSnapshot: (value) => { applied = value; } });
    if (failures.length) await assert.rejects(hook.runConfiguredBackup(), /备份失败/);
    else await hook.runConfiguredBackup();
    assert.equal(applied, snapshot);
  }
});

test("transfer timestamps update on change and fall back to creation time", () => {
  const transfer = { updatedAt: "", createdAt: "2026-01-01T00:00:00Z" };
  assert.equal(records.transferUpdatedAt(transfer), Date.parse(transfer.createdAt));
  assert.equal(records.transferUpdatedAt(transfer), Date.parse(transfer.createdAt));
  transfer.updatedAt = "2026-01-01T00:01:00Z";
  assert.equal(records.transferUpdatedAt(transfer), Date.parse(transfer.updatedAt));
  transfer.updatedAt = "invalid";
  assert.equal(records.transferUpdatedAt(transfer), 0);
});

function fileSession({ listFiles, remoteApi = {}, expanded = [], confirmOverwrite, sftpId = "f" } = {}) {
  const sessionsRef = useRef([{
    id: "s", connectionId: "c", state: "connected", sftpId,
    currentPath: "/a", filesPath: sftpId ? "/a" : null, loginPath: "/a", files: [{ name: "a.txt" }],
  }]);
  const helpers = loadModule("app/appHelpers", {
    ...common, "../lib/path": paths, "../lib/editorChannel": {},
  });
  const { useSftpFiles } = loadModule("app/useSftpFiles", {
    ...common, react: { useRef }, "../lib/path": paths,
    "../lib/reactLifecycle": { useMountedRef: () => useRef(true) },
    "../api/appApi": { appApi: { expandLocalPaths: async () => expanded } },
    "../api/remoteApi": { remoteApi },
    "./appHelpers": { ...helpers, notifyEditorSessionReconnected() {} },
    "./sftpSessionState": loadModule("app/sftpSessionState", {}),
    "./remoteDownloadPlan": {},
    "./confirmOverwrite": { confirmOverwrite },
  });
  let loading = 0;
  const errors = [];
  const hook = useSftpFiles({
    sessionsRef, listFiles, formatSessionError: String,
    setSessionFilesLoading: (_, pending) => { loading += pending ? 1 : -1; },
    updateSession: (_, update) => { sessionsRef.current[0] = update(sessionsRef.current[0]); },
    appendTerminal: (_, __, error) => errors.push(error),
    upsertTransfer() {}, openTransferCenter() {},
  });
  return { ...hook, session: () => sessionsRef.current[0], loading: () => loading, errors };
}

test("upload rejects ambiguous targets before probing or modifying any remote paths", async () => {
  for (const relativePath of ["a.txt", "nested/../a.txt", "a.txt/child.txt"]) {
    const calls = [];
    const app = fileSession({
      expanded: [
        { entryType: "file", localPath: "C:/one/a.txt", relativePath: "a.txt" },
        { entryType: "file", localPath: "D:/two/a.txt", relativePath },
      ],
      remoteApi: { pathExists: async (path) => calls.push(path) },
      confirmOverwrite: async () => calls.push("confirm"),
    });
    await assert.rejects(app.uploadLocalFiles("s", ["one", "two"], "/remote"), /改名或分批上传/);
    assert.deepEqual(calls, []);
  }
});

test("only previously confirmed targets are allowed to overwrite during a mixed upload", async () => {
  for (const approved of [false, true]) {
    const uploaded = [];
    let prompts = 0;
    const app = fileSession({
      expanded: ["a.txt", "b.txt"].map((name) => ({ entryType: "file", localPath: name, relativePath: name })),
      remoteApi: {
        pathExists: async (_, target) => target === "/remote/a.txt",
        upload: async (_, __, path, overwrite) => uploaded.push([path, overwrite]),
      },
      confirmOverwrite: async () => { prompts++; return approved; },
    });
    assert.equal(await app.uploadLocalFiles("s", ["a.txt", "b.txt"], "/remote"), approved);
    assert.equal(prompts, 1);
    assert.deepEqual(uploaded, approved ? [["/remote/a.txt", true], ["/remote/b.txt", false]] : []);
  }
});

test("failed navigation goes back to the last listed path and ignores the previous late response", async () => {
  const b = Promise.withResolvers();
  const c = Promise.withResolvers();
  const app = fileSession({ listFiles: (_, path) => path === "/b" ? b.promise : c.promise });
  const old = app.changePath("s", "/b");
  const last = app.changePath("s", "/c");
  c.reject(Error("denied"));
  await last;
  b.resolve([{ name: "b.txt" }]);
  await old;
  assert.equal(app.loading(), 0);
  assert.equal(app.session().currentPath, "/a");
  assert.equal(app.session().filesPath, "/a");
  assert.equal(app.session().files[0].name, "a.txt");
  assert.equal(app.errors.length, 1);
});

test("initial listing errors end loading, retain the open channel and allow a successful refresh", async () => {
  let attempts = 0;
  const app = fileSession({
    sftpId: null, remoteApi: { openSftp: async () => ({ sftpId: "new" }) },
    listFiles: async () => {
      if (++attempts < 3) throw Error("denied");
      return [{ name: "updated" }];
    },
  });
  for (let i = 0; i < 2; ++i) {
    await assert.rejects(app.refreshSessionFiles("s"), /denied/);
    assert.equal(app.loading(), 0);
    assert.equal(app.session().sftpId, "new");
    assert.equal(app.session().filesPath, null);
  }
  await app.refreshSessionFiles("s");
  assert.equal(app.session().filesPath, "/a");
  assert.equal(app.session().files[0].name, "updated");
});

function historyHook(remoteApi) {
  const { useTransferHistory } = loadModule("app/useTransferHistory", {
    ...common, react: { useRef, useState: (value) => [value, () => {}] },
    "../lib/reactLifecycle": { useMountedRef: () => useRef(true) },
    "../api/remoteApi": { remoteApi },
  });
  return useTransferHistory();
}

test("clearing history preserves new and newly completed tasks without reviving deleted IDs", async () => {
  const pending = Promise.withResolvers();
  const app = historyHook({ clearFinishedTransferHistory: () => pending.promise });
  const old = { transferId: "old", status: "completed" };
  const running = { transferId: "running", status: "running" };
  const removed = { transferId: "removed", status: "failed" };
  app.setPersistedTransfers([old, running, removed]);
  const clear = app.clearFinishedTransferHistory();
  const finished = { ...running, status: "completed" };
  const recent = { transferId: "new", status: "completed" };
  app.setPersistedTransfers([old, recent, finished]);
  pending.resolve({ transfers: [removed] });
  await clear;
  assert.deepEqual(app.transfersRef.current, [recent, finished]);
});

test("a single history request merges progress under load and keeps deleted records out", async () => {
  const pending = Promise.withResolvers();
  let queries = 0;
  const app = historyHook({ transferHistorySnapshot: () => { queries++; return pending.promise; } });
  const old = { transferId: "old", status: "completed" };
  const removed = { transferId: "removed", status: "failed" };
  const live = { transferId: "live", status: "running", bytesDone: 0 };
  app.setPersistedTransfers([removed]);
  const refresh = app.refreshTransferHistory();
  for (let i = 1; i <= 100; ++i) app.setPersistedTransfers([{ ...live, bytesDone: i }]);
  pending.resolve({ transfers: [old, removed, live] });
  await refresh;
  assert.equal(queries, 1);
  assert.deepEqual(app.transfersRef.current, [{ ...live, bytesDone: 100 }, old]);
});

test("late history responses cannot restore cleared or reset records", async () => {
  const loading = Promise.withResolvers();
  const clearing = Promise.withResolvers();
  const app = historyHook({
    transferHistorySnapshot: () => loading.promise,
    clearFinishedTransferHistory: () => clearing.promise,
  });
  const old = { transferId: "old", status: "completed" };
  const refresh = app.refreshTransferHistory();
  const clear = app.clearFinishedTransferHistory();
  loading.resolve({ transfers: [old] });
  await Promise.resolve();
  assert.deepEqual(app.transfersRef.current, []);
  app.resetTransferHistory();
  clearing.resolve({ transfers: [old] });
  await Promise.all([clear, refresh]);
  assert.deepEqual(app.transfersRef.current, []);
});

test("same-second live logs survive a late full snapshot, with overlap deduplicated", async () => {
  const pending = Promise.withResolvers();
  const entry = (id) => ({ id: String(id), timestamp: "2026-12-29 11:11:11" });
  let receive;
  let logs = [];
  const { useApiLogs } = loadModule("app/useApiLogs", {
    ...common,
    react: {
      useRef, useCallback: (fn) => fn, useEffect: (fn) => fn(),
      useState: (value) => [value, (update) => {
        if (Array.isArray(value)) logs = typeof update === "function" ? update(logs) : update;
      }],
    },
    "../lib/reactLifecycle": { useMountedRef: () => useRef(true) },
    "../lib/apiLogEntries": loadModule("lib/apiLogEntries", {}),
    "../api/appApi": { appApi: { apiServerLogs: () => pending.promise } },
    "../api/appEvents": { appEvents: { onApiLog: async (fn) => { receive = fn; return () => {}; } } },
  });
  useApiLogs();
  await Promise.resolve();
  receive(entry(99));
  receive(entry(100));
  pending.resolve(Array.from({ length: 100 }, (_, i) => entry(i)));
  await pending.promise;
  assert.deepEqual(logs.map((item) => item.id), Array.from({ length: 100 }, (_, i) => String(i + 1)));
  receive(entry(101));
  assert.equal(logs.at(-1).id, "101");
  assert.equal(logs.length, 100);
});

test("a failed clear does not discard the initial history and repeated clears share one request", async () => {
  const old = { transferId: "old", status: "completed" };
  const pending = Promise.withResolvers();
  let clears = 0;
  const app = historyHook({
    transferHistorySnapshot: async () => ({ transfers: [old] }),
    clearFinishedTransferHistory: () => { clears++; return pending.promise; },
  });
  const refresh = app.refreshTransferHistory();
  const first = assert.rejects(app.clearFinishedTransferHistory(), /failed/);
  const second = assert.rejects(app.clearFinishedTransferHistory(), /failed/);
  await Promise.resolve();
  pending.reject(Error("failed"));
  await Promise.all([refresh, first, second]);
  assert.equal(clears, 1);
  assert.deepEqual(app.transfersRef.current, [old]);
});

test("successful clear wins over an overlapping startup snapshot in either response order", async () => {
  for (const clearFirst of [true, false]) {
    const loading = Promise.withResolvers();
    const clearing = Promise.withResolvers();
    const app = historyHook({
      transferHistorySnapshot: () => loading.promise,
      clearFinishedTransferHistory: () => clearing.promise,
    });
    const refresh = app.refreshTransferHistory();
    const clear = app.clearFinishedTransferHistory();
    if (clearFirst) clearing.resolve({ transfers: [] });
    loading.resolve({ transfers: [{ transferId: "old", status: "completed" }] });
    await Promise.resolve();
    if (!clearFirst) clearing.resolve({ transfers: [] });
    await Promise.all([clear, refresh]);
    assert.deepEqual(app.transfersRef.current, []);
  }
});
