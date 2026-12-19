import { DisconnectOutlined, LinkOutlined } from "@ant-design/icons";
import { Dropdown, Tooltip, message } from "antd";
import type { MenuProps } from "antd";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal as XtermTerminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { appApi } from "../api/appApi";
import { getTerminalXtermTheme, useAppTheme } from "../app/appTheme";
import { SPLIT_RESIZE_END_EVENT } from "./SplitPane";
import { readClipboardText, writeClipboardText } from "../lib/clipboard";
import { getErrorMessage } from "../lib/configMapping";
import { useAnimationFrameRegistry } from "../lib/reactLifecycle";
import { registerTerminalSink } from "../lib/terminalRegistry";
import { TerminalViewportFollower } from "../lib/terminalViewportFollow";
import { TerminalInputHighlight } from "../lib/terminalInputHighlight";
import { TerminalPromptHighlight } from "../lib/terminalPromptHighlight";
import { TerminalRenderer } from "../lib/terminalRenderer";
import { extractPromptCwd } from "../app/appHelpers";
import { recordPerformance } from "../lib/performanceMetrics";
import type { RemoteSession, TerminalEntry } from "../types";

interface TerminalPanelProps {
  session: RemoteSession;
  active: boolean;
  scrollback: number;
  webglEnabled: boolean;
  onSendData: (data: string) => void;
  onResize: (cols: number, rows: number) => void;
  onClear: () => void;
  onCwd: (cwd: string) => void;
}

type AppliedTerminalState = {
  sessionKey: string;
  offsets: Map<string, number>;
};

function TerminalPanelView({ session, active, scrollback, webglEnabled, onSendData, onResize, onClear, onCwd }: TerminalPanelProps) {
  const { mode: themeMode } = useAppTheme();
  const [contextMenu, setContextMenu] = useState<{ selectedText: string } | null>(null);
  const [commandInputValue, setCommandInputValue] = useState("");
  const [followCwd, setFollowCwd] = useState(true);
  const requestSafeAnimationFrame = useAnimationFrameRegistry();
  const commandInputRef = useRef<HTMLInputElement>(null);
  const terminalHostRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<XtermTerminal | null>(null);
  const viewportFollowerRef = useRef<TerminalViewportFollower | null>(null);
  const rendererRef = useRef<TerminalRenderer | null>(null);
  const inputHighlightRef = useRef<TerminalInputHighlight | null>(null);
  const promptHighlightRef = useRef<TerminalPromptHighlight | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const appliedRef = useRef<AppliedTerminalState | null>(null);
  const layoutScheduledRef = useRef(false);
  const refreshAfterLayoutRef = useRef(false);
  const focusAfterLayoutRef = useRef(false);
  const lastSizeRef = useRef<{ terminalId: string | null; cols: number; rows: number }>({ terminalId: null, cols: 0, rows: 0 });
  const terminalIdRef = useRef<string | null>(session.terminalId ?? null);
  const activeRef = useRef(active);
  const sendDataRef = useRef(onSendData);
  const resizeRef = useRef(onResize);
  const clearRef = useRef(onClear);
  const cwdContextRef = useRef({ username: session.username, loginPath: session.loginPath, onCwd, followCwd });
  cwdContextRef.current = { username: session.username, loginPath: session.loginPath, onCwd, followCwd };
  const inputStartedRef = useRef<number | null>(null);
  const pendingConsumptionRef = useRef(new Set<() => void>());
  const terminalAvailable = session.state === "connected" && Boolean(session.terminalId);
  const terminalAvailableRef = useRef(terminalAvailable);

  terminalIdRef.current = session.terminalId ?? null;
  activeRef.current = active;
  terminalAvailableRef.current = terminalAvailable;

  useEffect(() => {
    sendDataRef.current = onSendData;
  }, [onSendData]);

  useEffect(() => {
    resizeRef.current = onResize;
  }, [onResize]);

  useEffect(() => {
    clearRef.current = onClear;
  }, [onClear]);

  function fitAndResizeTerminal() {
    const terminal = terminalRef.current;
    const fitAddon = fitAddonRef.current;
    const host = terminalHostRef.current;
    if (!terminal || !fitAddon || !host || !activeRef.current) return;
    if (host.clientWidth <= 1 || host.clientHeight <= 1) return;
    try {
      fitAddon.fit();
    } catch (error) {
      console.debug("[helm] failed to fit terminal:", error);
      return;
    }
    const { cols, rows } = terminal;
    const terminalId = terminalIdRef.current;
    if (!terminalId || cols <= 0 || rows <= 0) return;
    const last = lastSizeRef.current;
    if (cols !== last.cols || rows !== last.rows || terminalId !== last.terminalId) {
      lastSizeRef.current = { terminalId, cols, rows };
      resizeRef.current(cols, rows);
    }
  }

  function scheduleTerminalLayout(options: { refresh?: boolean; focus?: boolean } = {}) {
    refreshAfterLayoutRef.current ||= options.refresh ?? false;
    focusAfterLayoutRef.current ||= options.focus ?? false;
    if (layoutScheduledRef.current) return;
    layoutScheduledRef.current = true;
    requestSafeAnimationFrame(() => {
      layoutScheduledRef.current = false;
      const shouldRefresh = refreshAfterLayoutRef.current;
      const shouldFocus = focusAfterLayoutRef.current;
      refreshAfterLayoutRef.current = false;
      focusAfterLayoutRef.current = false;
      if (!activeRef.current) return;
      fitAndResizeTerminal();
      const terminal = terminalRef.current;
      if (!terminal) return;
      if (shouldRefresh && terminal.rows > 0) terminal.refresh(0, terminal.rows - 1);
      viewportFollowerRef.current?.handleLayoutComplete(terminalIdRef.current);
      // 仅当当前无弹窗打开且焦点不在其他表单输入元素时才自动聚焦终端，避免抢走模态框或命令栏焦点。
      const activeElement = document.activeElement;
      const focusBusy = Boolean(
        document.querySelector(".ant-modal-wrap:not([style*='display: none']), .ant-drawer-open")
        || (activeElement instanceof HTMLElement
          && activeElement !== document.body
          && !terminalHostRef.current?.contains(activeElement)
          && activeElement.matches("input, textarea, select, [contenteditable='true']")),
      );
      if (shouldFocus && terminalAvailableRef.current && !focusBusy) terminal.focus();
    });
  }

  function prepareTerminalForInput() {
    inputStartedRef.current = performance.now();
    viewportFollowerRef.current?.detach(terminalIdRef.current);
    terminalRef.current?.scrollToBottom();
  }

  function writeOutputToTerminal(terminal: XtermTerminal, content: TerminalWriteData, onConsumed?: () => void, bareCarriageReturn?: boolean) {
    const terminalId = terminalIdRef.current;
    const received = performance.now();
    const consume = () => {
      if (pendingConsumptionRef.current.delete(consume)) onConsumed?.();
    };
    if (onConsumed) pendingConsumptionRef.current.add(consume);
    writeTerminalData(terminal, content, {
      bareCarriageReturn,
      shouldForceFollow: () => viewportFollowerRef.current?.shouldFollow(terminalId) ?? false,
      onWriteComplete: () => {
        consume();
        recordPerformance("terminal:parse", received);
        if (inputStartedRef.current !== null) {
          recordPerformance("terminal:input-to-next-output", inputStartedRef.current);
          inputStartedRef.current = null;
        }
        viewportFollowerRef.current?.handleWriteComplete(terminalId);
      },
    });
  }

  function detachViewportFollow() {
    viewportFollowerRef.current?.detach(terminalIdRef.current);
  }

  useEffect(() => {
    const host = terminalHostRef.current;
    if (!host) return;

    const terminal = new XtermTerminal({
      allowProposedApi: true,
      allowTransparency: false,
      convertEol: false,
      cursorBlink: true,
      cursorStyle: "block",
      disableStdin: !activeRef.current || !terminalAvailableRef.current,
      fontFamily: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', Consolas, monospace",
      fontSize: 13,
      lineHeight: 1.35,
      scrollback,
      macOptionIsMeta: true,
      theme: getTerminalXtermTheme(themeMode),
    });
    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.loadAddon(new WebLinksAddon((_event, url) => {
      void appApi.openExternalUrl(url).catch((error) => {
        console.warn("[helm] failed to open terminal link:", getErrorMessage(error));
      });
    }));
    terminal.open(host);
    const renderer = new TerminalRenderer(terminal);
    rendererRef.current = renderer;
    const inputHighlight = new TerminalInputHighlight(terminal);
    inputHighlightRef.current = inputHighlight;
    const promptHighlight = new TerminalPromptHighlight(terminal);
    promptHighlightRef.current = promptHighlight;
    const eraseScreen = terminal.parser.registerCsiHandler({ final: "J" }, () => { inputHighlight.clear(); promptHighlight.clear(); return false; });
    const resetScreen = terminal.parser.registerEscHandler({ final: "c" }, () => { inputHighlight.clear(); promptHighlight.clear(); return false; });
    const promptResize = terminal.onResize(() => promptHighlight.readback());
    const cwdMarker = terminal.parser.registerOscHandler(777, (data) => {
      if (!data.startsWith("cwd=")) return false;
      if (cwdContextRef.current.followCwd) {
        cwdContextRef.current.onCwd(data.slice(4));
      }
      return true;
    });
    let readbackTimer: ReturnType<typeof setTimeout> | undefined;
    let lastReadback = -Infinity;
    let lastCwd = "";
    let lastCwdTerminalId: string | null | undefined = terminalIdRef.current;
    const readback = () => {
      readbackTimer = undefined;
      lastReadback = performance.now();
      const tail = promptHighlight.readback();
      if (terminal.buffer.active.type === "alternate") return;
      if (lastCwdTerminalId !== terminalIdRef.current) {
        lastCwdTerminalId = terminalIdRef.current;
        lastCwd = "";
      }
      const context = cwdContextRef.current;
      if (!context.followCwd) return;
      const cwd = extractPromptCwd(tail, context.username, context.loginPath);
      if (cwd && cwd !== lastCwd) { lastCwd = cwd; context.onCwd(cwd); }
    };
    const parsed = terminal.onWriteParsed(() => {
      inputHighlight.parsed();
      if (terminal.buffer.active.type === "alternate") {
        promptHighlight.clear();
        return;
      }
      // Read the decoded screen at most 20 Hz (5 Hz in background), once for
      // both prompt detection and viewport heuristics, never per byte chunk.
      const remaining = (activeRef.current ? 50 : 200) - (performance.now() - lastReadback);
      if (remaining <= 0) {
        if (readbackTimer !== undefined) clearTimeout(readbackTimer);
        readback();
      } else if (readbackTimer === undefined) readbackTimer = setTimeout(readback, remaining);
    });
    const viewportFollower = new TerminalViewportFollower(
      () => terminalRef.current?.scrollToBottom(),
      {
        setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
        clearTimeout: (handle) => window.clearTimeout(handle),
        requestAnimationFrame: (callback) => window.requestAnimationFrame(callback),
        cancelAnimationFrame: (handle) => window.cancelAnimationFrame(handle),
      },
    );
    viewportFollowerRef.current = viewportFollower;
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;
      const key = event.key.toLowerCase();
      if (key === "pageup" || key === "pagedown" || key === "home" || key === "end") {
        detachViewportFollow();
      }
      if (event.ctrlKey && event.shiftKey && key === "c") {
        event.preventDefault();
        void copySelection();
        return false;
      }
      if (event.ctrlKey && event.shiftKey && key === "v") {
        event.preventDefault();
        void pasteToTerminal();
        return false;
      }
      if (event.ctrlKey && !event.shiftKey && !event.altKey && key === "l") {
        // 备用屏幕（vim/tmux/htop 等）下把 Ctrl+L 透传给远端程序重绘，不本地清屏。
        if (terminal.buffer.active.type === "alternate") return true;
        event.preventDefault();
        clearTerminal();
        return false;
      }
      return true;
    });
    const dataDisposable = terminal.onData((data) => {
      if (!activeRef.current || !terminalAvailableRef.current) return;
      inputHighlight.input(data, pendingConsumptionRef.current.size === 0);
      prepareTerminalForInput();
      sendDataRef.current(data);
    });

    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;

    const handleViewportWheel = () => detachViewportFollow();
    const handleViewportPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest(".xterm-scrollable-element > .scrollbar")) {
        detachViewportFollow();
      }
    };
    host.addEventListener("wheel", handleViewportWheel, { passive: true });
    host.addEventListener("pointerdown", handleViewportPointerDown);

    const resizeObserver = new ResizeObserver(() => {
      // 分割条拖拽期间暂缓终端重算与远端 PTY resize，松手后通过 SPLIT_RESIZE_END_EVENT 一次性适配，避免卡顿。
      if (document.body.classList.contains("isResizing")) return;
      scheduleTerminalLayout({ refresh: true });
    });
    const handleSplitResizeEnd = () => scheduleTerminalLayout({ refresh: true });
    window.addEventListener(SPLIT_RESIZE_END_EVENT, handleSplitResizeEnd);
    resizeObserver.observe(host);
    scheduleTerminalLayout({ refresh: true, focus: activeRef.current });

    return () => {
      window.removeEventListener(SPLIT_RESIZE_END_EVENT, handleSplitResizeEnd);
      resizeObserver.disconnect();
      dataDisposable.dispose();
      cwdMarker.dispose();
      parsed.dispose();
      if (readbackTimer !== undefined) clearTimeout(readbackTimer);
      inputHighlight.clear();
      promptHighlight.clear();
      promptResize.dispose();
      eraseScreen.dispose();
      resetScreen.dispose();
      inputHighlightRef.current = null;
      promptHighlightRef.current = null;
      renderer.dispose();
      rendererRef.current = null;
      host.removeEventListener("wheel", handleViewportWheel);
      host.removeEventListener("pointerdown", handleViewportPointerDown);
      viewportFollower.dispose();
      // The replay registry owns these bytes after the renderer goes away.
      // Release its outstanding credit even if xterm drops queued callbacks.
      for (const consume of pendingConsumptionRef.current) consume();
      terminal.dispose();
      terminalRef.current = null;
      viewportFollowerRef.current = null;
      fitAddonRef.current = null;
      appliedRef.current = null;
      layoutScheduledRef.current = false;
      refreshAfterLayoutRef.current = false;
      focusAfterLayoutRef.current = false;
    };
  }, []);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    terminal.options.scrollback = Math.max(500, Math.min(50_000, scrollback));
  }, [scrollback]);

  // 在浏览器绘制前同步更新 xterm 配色方案，确保终端与界面同帧毫秒级瞬切，无半帧残留
  useLayoutEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    terminal.options.theme = getTerminalXtermTheme(themeMode);
    if (terminal.rows > 0) terminal.refresh(0, terminal.rows - 1);
  }, [themeMode]);

  useEffect(() => {
    rendererRef.current?.update(webglEnabled, active);
  }, [webglEnabled, active]);

  useEffect(() => {
    if (!active) {
      setContextMenu(null);
      return;
    }
    scheduleTerminalLayout({ refresh: true, focus: terminalAvailable });
  }, [active, session.terminalId, terminalAvailable]);

  useEffect(() => {
    viewportFollowerRef.current?.attach(session.terminalId ?? null);
  }, [session.terminalId]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;

    const sessionKey = session.id;
    if (appliedRef.current?.sessionKey !== sessionKey) {
      inputHighlightRef.current?.clear();
      promptHighlightRef.current?.clear();
      terminal.reset();
      appliedRef.current = { sessionKey, offsets: new Map() };
    }

    const applied = appliedRef.current;
    if (!applied) return;

    if (session.terminal.length === 0 && applied.offsets.size > 0) {
      inputHighlightRef.current?.clear();
      promptHighlightRef.current?.clear();
      terminal.clear();
      applied.offsets.clear();
      return;
    }

    for (const entry of session.terminal) {
      const content = terminalEntryData(entry);
      const contentLength = content.length;
      const previousLength = applied.offsets.get(entry.id) ?? 0;
      if (previousLength < contentLength) {
        const nextContent = sliceTerminalEntryData(content, previousLength);
        writeOutputToTerminal(terminal, nextContent);
        applied.offsets.set(entry.id, contentLength);
      }
    }
  }, [session.id, session.terminalId, session.terminal]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal || !session.terminalId) return;
    return registerTerminalSink(session.terminalId, {
      writeEntry: (entry, onConsumed) => writeOutputToTerminal(terminal, terminalEntryData(entry), onConsumed, entry.hasBareCarriageReturn),
      clear: () => { inputHighlightRef.current?.clear(); promptHighlightRef.current?.clear(); terminal.clear(); },
      reset: () => { inputHighlightRef.current?.clear(); promptHighlightRef.current?.clear(); terminal.reset(); },
    });
  }, [session.terminalId]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    terminal.options.disableStdin = !active || !terminalAvailable;
  }, [active, terminalAvailable]);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const closeOnClick = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest(".ant-dropdown")) return;
      close();
    };
    const closeOnKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("click", closeOnClick);
    window.addEventListener("blur", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", closeOnKey);
    return () => {
      window.removeEventListener("click", closeOnClick);
      window.removeEventListener("blur", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("keydown", closeOnKey);
    };
  }, [contextMenu]);

  const menuItems: MenuProps["items"] = [
    { key: "copy", label: "复制选中", disabled: !contextMenu?.selectedText },
    { key: "copyAll", label: "复制全部" },
    { key: "paste", label: "粘贴", disabled: !terminalAvailable },
    { type: "divider" },
    { key: "selectAll", label: "全选输出" },
    { key: "clear", label: "清空输出" },
  ];

  async function pasteToTerminal() {
    if (!activeRef.current || !terminalAvailableRef.current) return;
    const terminal = terminalRef.current;
    const terminalId = terminalIdRef.current;
    try {
      const text = await readClipboardText();
      if (
        !activeRef.current || !terminalAvailableRef.current ||
        terminalRef.current !== terminal || terminalIdRef.current !== terminalId
      ) return;
      // Use xterm's paste handling for newline normalization and bracketed paste.
      if (text) terminal?.paste(text);
    } catch (error) {
      message.error(`粘贴失败：${getErrorMessage(error)}`);
    } finally {
      if (activeRef.current && terminalRef.current === terminal) terminal?.focus();
    }
  }

  async function copySelection() {
    const text = terminalRef.current?.getSelection() ?? "";
    if (text) await writeClipboardText(text);
  }

  async function copyAll() {
    const terminal = terminalRef.current;
    if (!terminal) return;
    await writeClipboardText(terminalBufferText(terminal));
  }

  function selectAll() {
    terminalRef.current?.selectAll();
    terminalRef.current?.focus();
  }

  function clearTerminal() {
    terminalRef.current?.clear();
    clearRef.current();
    terminalRef.current?.focus();
  }

  async function handleMenuClick(key: string) {
    setContextMenu(null);
    if (key === "copy") await copySelection();
    else if (key === "copyAll") await copyAll();
    else if (key === "paste") await pasteToTerminal();
    else if (key === "selectAll") selectAll();
    else if (key === "clear") clearTerminal();
  }

  function leaveCommandInput() {
    commandInputRef.current?.blur();
    terminalRef.current?.focus();
  }

  function submitCommandInput() {
    if (!activeRef.current || !terminalAvailableRef.current) return;
    const command = commandInputValue.trim();
    if (command) {
      terminalRef.current?.input(`${command}\r`, true);
    }
    setCommandInputValue("");
    requestSafeAnimationFrame(leaveCommandInput);
  }

  function handleCommandInputKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      submitCommandInput();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setCommandInputValue("");
      leaveCommandInput();
      return;
    }
    if ((event.key === "ArrowUp" || event.key === "ArrowDown") && commandInputValue.length === 0) {
      event.preventDefault();
      if (activeRef.current && terminalAvailableRef.current) {
        terminalRef.current?.input(event.key === "ArrowUp" ? "\x1b[A" : "\x1b[B", true);
      }
      leaveCommandInput();
    }
  }

  return (
    <section className="terminalPanel">
      <Dropdown
        open={Boolean(contextMenu)}
        trigger={["contextMenu"]}
        menu={{ items: menuItems, onClick: ({ key }) => void handleMenuClick(String(key)) }}
        onOpenChange={(open) => {
          if (!open) setContextMenu(null);
        }}
      >
        <div
          className="terminalOutput"
          onClick={() => {
            setContextMenu(null);
            if (activeRef.current) terminalRef.current?.focus();
          }}
          onContextMenu={() => {
            setContextMenu({ selectedText: terminalRef.current?.getSelection() ?? "" });
          }}
        >
          <div ref={terminalHostRef} className="terminalHost" />
          {session.connectionNotice && (
            <div
              className={`terminalConnectionNotice terminalConnectionNotice-${session.state}`}
              role="status"
            >
              {session.connectionNotice}
            </div>
          )}
        </div>
      </Dropdown>
      <div className="terminalToolbar">
        <span className="terminalToolbarPrompt" aria-hidden="true">&gt;_</span>
        <input
          ref={commandInputRef}
          className="terminalToolbarInput"
          type="text"
          spellCheck={false}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          placeholder={terminalAvailable ? "输入命令，回车发送" : session.state === "connected" ? "终端已关闭" : "未连接"}
          disabled={!active || !terminalAvailable}
          value={commandInputValue}
          onChange={(event) => setCommandInputValue(event.currentTarget.value)}
          onKeyDown={handleCommandInputKeyDown}
        />
        <Tooltip title={followCwd ? "文件列表自动跟随终端当前目录" : "文件列表目录已锁定，不跟随终端切换"}>
          <button
            type="button"
            className={`terminalFollowToggle${followCwd ? " is-active" : ""}`}
            aria-pressed={followCwd}
            onClick={() => setFollowCwd((prev) => !prev)}
          >
            {followCwd ? <LinkOutlined /> : <DisconnectOutlined />}
            <span>{followCwd ? "跟随目录" : "目录锁定"}</span>
          </button>
        </Tooltip>
      </div>
    </section>
  );
}

export const TerminalPanel = memo(TerminalPanelView, (previous, next) => (
  previous.active === next.active &&
  previous.scrollback === next.scrollback &&
  previous.webglEnabled === next.webglEnabled &&
  previous.session.id === next.session.id &&
  previous.session.state === next.session.state &&
  previous.session.terminalId === next.session.terminalId &&
  previous.session.username === next.session.username &&
  previous.session.loginPath === next.session.loginPath &&
  previous.session.connectionNotice === next.session.connectionNotice &&
  previous.session.terminal === next.session.terminal
));

type TerminalWriteOptions = {
  bareCarriageReturn?: boolean;
  shouldForceFollow?: () => boolean;
  onWriteComplete?: () => void;
};

function writeTerminalData(terminal: XtermTerminal, content: TerminalWriteData, options: TerminalWriteOptions = {}) {
  // 仅当视口本身位于底部时跟随滚底，避免进度条裸 CR 覆盖行时把用户向上翻阅的历史强行拽回底部。
  const shouldStickToBottom = isTerminalAtBottom(terminal);
  terminal.write(content, () => {
    if (shouldStickToBottom || terminal.buffer.active.type === "alternate" || options.shouldForceFollow?.()) terminal.scrollToBottom();
    options.onWriteComplete?.();
  });
}

type TerminalWriteData = string | Uint8Array;

function terminalEntryData(entry: TerminalEntry): TerminalWriteData {
  if (entry.dataBytes) return entry.dataBytes;
  if (entry.kind === "system") {
    if (entry.content === "连接已断开") {
      return `\r\n\x1b[31m${entry.timestamp} ${entry.content}\x1b[0m\r\n`;
    }
    return `\r\n${entry.timestamp} ${entry.content}\r\n`;
  }
  if (entry.kind === "input") {
    return `${entry.content}\r\n`;
  }
  if (entry.kind === "error" && !hasTerminalControl(entry.content)) {
    return `${entry.content}\r\n`;
  }
  return entry.content;
}

function sliceTerminalEntryData(value: TerminalWriteData, start: number): TerminalWriteData {
  return typeof value === "string" ? value.slice(start) : value.subarray(start);
}

function isTerminalAtBottom(terminal: XtermTerminal) {
  const buffer = terminal.buffer.active;
  return buffer.viewportY >= Math.max(0, buffer.baseY - 1);
}





function hasTerminalControl(content: string) {
  return /[\x1b\r\n]/.test(content);
}

function terminalBufferText(terminal: XtermTerminal) {
  const buffer = terminal.buffer.active;
  const lines: string[] = [];
  for (let index = 0; index < buffer.length; index += 1) {
    lines.push(buffer.getLine(index)?.translateToString(true) ?? "");
  }
  return lines.join("\n").replace(/\s+$/g, "");
}
