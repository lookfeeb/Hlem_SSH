import { useSyncExternalStore } from "react";

/** 应用主题模式：晴空浅色 / 曜石深色 */
export type AppThemeMode = "light" | "dark";

export const THEME_STORAGE_KEY = "helm:theme";
export const THEME_CHANGE_EVENT = "helm:theme-change";

const listeners = new Set<() => void>();
let currentMode: AppThemeMode = "light";
let initialized = false;
let switchCleanupRaf1 = 0;
let switchCleanupRaf2 = 0;

function readStoredThemeMode(): AppThemeMode {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === "dark" || raw === "light") {
      return raw;
    }
  } catch {
    // 忽略受限存储环境下的读取异常
  }
  return "light";
}

function applyThemeToDocument(mode: AppThemeMode): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = mode;
  document.documentElement.style.colorScheme = mode;
}

/**
 * 冻结切换当帧的全部 CSS transition，避免不同组件以 150ms~300ms 错峰渐变造成“半黑半白”撕裂。
 * 在浏览器完成本次单帧原子绘制后（双 rAF），立即恢复正常交互动画。
 */
function runAtomicThemeSwap(work: () => void): void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    work();
    return;
  }
  if (switchCleanupRaf1) window.cancelAnimationFrame(switchCleanupRaf1);
  if (switchCleanupRaf2) window.cancelAnimationFrame(switchCleanupRaf2);
  switchCleanupRaf1 = 0;
  switchCleanupRaf2 = 0;

  const root = document.documentElement;
  root.classList.add("theme-switching");
  try {
    work();
  } finally {
    switchCleanupRaf1 = window.requestAnimationFrame(() => {
      switchCleanupRaf1 = 0;
      switchCleanupRaf2 = window.requestAnimationFrame(() => {
        switchCleanupRaf2 = 0;
        root.classList.remove("theme-switching");
      });
    });
  }
}

function notifyListeners(): void {
  listeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // 防止单个监听异常中断其他订阅者
    }
  });
}

function syncFromExternal(mode: AppThemeMode): void {
  if (mode === currentMode) {
    applyThemeToDocument(mode);
    return;
  }
  runAtomicThemeSwap(() => {
    currentMode = mode;
    applyThemeToDocument(mode);
    notifyListeners();
  });
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<AppThemeMode>(THEME_CHANGE_EVENT, { detail: mode }));
  }
}

/**
 * 同步初始化主题模式（在 React 挂载前调用，避免首屏闪烁且严格遵守 CSP 策略）。
 */
export function initAppTheme(): AppThemeMode {
  const mode = readStoredThemeMode();
  currentMode = mode;
  applyThemeToDocument(mode);

  if (!initialized && typeof window !== "undefined") {
    initialized = true;
    // 监听其他窗口（独立编辑器/日志窗口/主窗口）的主题切换并实时同步
    window.addEventListener("storage", (event) => {
      if (event.key !== THEME_STORAGE_KEY) return;
      const next: AppThemeMode = event.newValue === "dark" ? "dark" : "light";
      syncFromExternal(next);
    });
  }

  return mode;
}

export function getAppThemeMode(): AppThemeMode {
  if (!initialized && typeof window !== "undefined") {
    return initAppTheme();
  }
  return currentMode;
}

export function setAppThemeMode(mode: AppThemeMode): void {
  if (!initialized && typeof window !== "undefined") {
    initAppTheme();
  }
  if (mode === currentMode) {
    applyThemeToDocument(mode);
    return;
  }
  runAtomicThemeSwap(() => {
    currentMode = mode;
    applyThemeToDocument(mode);
    notifyListeners();
  });
  // 将磁盘持久化与跨组件事件放到当前帧更新之后，避免阻塞首帧原子绘制
  queueMicrotask(() => {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, mode);
    } catch {
      // 忽略存储写入异常
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent<AppThemeMode>(THEME_CHANGE_EVENT, { detail: mode }));
    }
  });
}

export function toggleAppThemeMode(): AppThemeMode {
  const next: AppThemeMode = getAppThemeMode() === "dark" ? "light" : "dark";
  setAppThemeMode(next);
  return next;
}

export function subscribeAppTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 在 React 组件中订阅并切换全局主题 */
export function useAppTheme() {
  const mode = useSyncExternalStore<AppThemeMode>(subscribeAppTheme, getAppThemeMode, () => "light");
  return {
    mode,
    isDark: mode === "dark",
    setMode: setAppThemeMode,
    toggleMode: toggleAppThemeMode,
  };
}
