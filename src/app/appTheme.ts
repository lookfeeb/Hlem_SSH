import { theme, type ThemeConfig } from "antd";
import type { ITheme } from "@xterm/xterm";
import type { AppThemeMode } from "./themeMode";

export {
  THEME_CHANGE_EVENT,
  THEME_STORAGE_KEY,
  getAppThemeMode,
  initAppTheme,
  setAppThemeMode,
  subscribeAppTheme,
  toggleAppThemeMode,
  useAppTheme,
  type AppThemeMode,
} from "./themeMode";

const FONT_FAMILY =
  "'Inter', 'PingFang SC', 'Microsoft YaHei UI', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";

const cachedAppThemes: Partial<Record<AppThemeMode, ThemeConfig>> = {};

/** 根据当前主题模式返回缓存的 Ant Design 6 主题配置（O(1) 复用，切主题零对象重分配） */
export function buildAppTheme(mode: AppThemeMode): ThemeConfig {
  const cached = cachedAppThemes[mode];
  if (cached) return cached;
  const config = createAppThemeConfig(mode);
  cachedAppThemes[mode] = config;
  return config;
}

function createAppThemeConfig(mode: AppThemeMode): ThemeConfig {
  const isDark = mode === "dark";

  if (isDark) {
    return {
      algorithm: theme.darkAlgorithm,
      // 为深浅主题分配独立 CSS 变量作用域，彻底避免 Antd 6 切换主题时同名 .css-var-root 样式表残留覆盖
      cssVar: { key: "helm-dark" },
      token: {
        colorPrimary: "#3b82f6",
        colorInfo: "#3b82f6",
        colorSuccess: "#10b981",
        colorWarning: "#f59e0b",
        colorError: "#ef4444",
        colorBgBase: "#090d16",
        colorBgContainer: "#0f1523",
        colorBgElevated: "#141c2e",
        colorBgLayout: "#090d16",
        colorBorder: "#222e44",
        colorBorderSecondary: "#182235",
        colorText: "#eef2f9",
        colorTextSecondary: "#9aa7bd",
        colorTextTertiary: "#64748b",
        colorTextDescription: "#94a3b8",
        colorTextPlaceholder: "#64748b",
        colorSplit: "rgba(148, 163, 184, 0.14)",
        colorFillSecondary: "rgba(148, 163, 184, 0.12)",
        colorFillTertiary: "rgba(148, 163, 184, 0.08)",
        borderRadius: 8,
        borderRadiusSM: 6,
        borderRadiusLG: 12,
        fontFamily: FONT_FAMILY,
        fontSize: 13,
        lineHeight: 1.55,
        controlHeight: 32,
        controlHeightSM: 28,
        // 缩短全局弹窗/抽屉/浮层动效时长，提供桌面原生级即时响应手感
        motionDurationFast: "0.08s",
        motionDurationMid: "0.12s",
        motionDurationSlow: "0.14s",
        boxShadow: "0 10px 28px -8px rgba(0, 0, 0, 0.55), 0 2px 6px rgba(0, 0, 0, 0.35)",
        boxShadowSecondary: "0 4px 12px rgba(0, 0, 0, 0.4)",
      },
      components: {
        Table: {
          headerBg: "#151d2e",
          headerColor: "#cbd5e1",
          headerSplitColor: "#1e293b",
          rowHoverBg: "rgba(59, 130, 246, 0.10)",
          rowSelectedBg: "rgba(59, 130, 246, 0.16)",
          rowSelectedHoverBg: "rgba(59, 130, 246, 0.22)",
          borderColor: "#1c2538",
          fontSize: 13,
        },
        Tabs: {
          cardBg: "transparent",
          itemColor: "#94a3b8",
          itemActiveColor: "#60a5fa",
          itemSelectedColor: "#60a5fa",
          itemHoverColor: "#93c5fd",
          inkBarColor: "#3b82f6",
          horizontalItemPadding: "10px 14px",
        },
        Input: {
          colorBgContainer: "#0f1522",
          activeBorderColor: "#3b82f6",
          hoverBorderColor: "#475569",
          paddingInline: 11,
        },
        Select: {
          colorBgContainer: "#0f1522",
          optionSelectedBg: "rgba(59, 130, 246, 0.18)",
          optionActiveBg: "rgba(148, 163, 184, 0.10)",
        },
        Button: {
          defaultBg: "#171f30",
          defaultBorderColor: "#26334c",
          defaultColor: "#cbd5e1",
          defaultHoverBg: "#1e293b",
          defaultHoverBorderColor: "#3b82f6",
          defaultHoverColor: "#f8fafc",
          fontWeight: 500,
          paddingInlineSM: 11,
        },
        Progress: {
          remainingColor: "#1e293b",
        },
        Tree: {
          nodeSelectedBg: "rgba(59, 130, 246, 0.18)",
          nodeHoverBg: "rgba(148, 163, 184, 0.10)",
          colorText: "#cbd5e1",
          fontSize: 13,
        },
        Breadcrumb: {
          itemColor: "#94a3b8",
          linkColor: "#94a3b8",
          linkHoverColor: "#60a5fa",
          separatorColor: "#475569",
          fontSize: 12,
        },
        Modal: {
          headerBg: "#121826",
          contentBg: "#121826",
          footerBg: "#121826",
          borderRadiusLG: 14,
        },
        Drawer: {
          colorBgElevated: "#121826",
        },
        Tooltip: {
          colorBgSpotlight: "#1e293b",
          colorTextLightSolid: "#f1f5f9",
          borderRadius: 8,
          fontSize: 12,
        },
        Alert: {
          borderRadiusLG: 10,
        },
        Segmented: {
          trackBg: "#0f1522",
          itemSelectedBg: "#1e293b",
          itemSelectedColor: "#f1f5f9",
        },
      },
    };
  }

  return {
    algorithm: theme.defaultAlgorithm,
    // 与深色主题严格隔离 CSS 变量类名，确保反复切换深浅主题时所有组件瞬时刷新
    cssVar: { key: "helm-light" },
    token: {
      colorPrimary: "#2563eb",
      colorInfo: "#2563eb",
      colorSuccess: "#059669",
      colorWarning: "#d97706",
      colorError: "#dc2626",
      colorBgBase: "#eef2f7",
      colorBgContainer: "#ffffff",
      colorBgElevated: "#ffffff",
      colorBgLayout: "#eef2f7",
      colorBorder: "#dbe3ee",
      colorBorderSecondary: "#edf2f7",
      colorText: "#0f172a",
      colorTextSecondary: "#475569",
      colorTextTertiary: "#8392a5",
      colorTextDescription: "#64748b",
      colorTextPlaceholder: "#94a3b8",
      colorSplit: "rgba(15, 23, 42, 0.08)",
      borderRadius: 8,
      borderRadiusSM: 6,
      borderRadiusLG: 12,
      fontFamily: FONT_FAMILY,
      fontSize: 13,
      lineHeight: 1.55,
      controlHeight: 32,
      controlHeightSM: 28,
      // 缩短全局弹窗/抽屉/浮层动效时长，提供桌面原生级即时响应手感
      motionDurationFast: "0.08s",
      motionDurationMid: "0.12s",
      motionDurationSlow: "0.14s",
      boxShadow: "0 8px 24px -6px rgba(15, 23, 42, 0.12), 0 2px 6px rgba(15, 23, 42, 0.05)",
      boxShadowSecondary: "0 2px 6px rgba(15, 23, 42, 0.06)",
    },
    components: {
      Table: {
        headerBg: "#f7f9fc",
        headerColor: "#334155",
        headerSplitColor: "#edf2f7",
        rowHoverBg: "rgba(37, 99, 235, 0.05)",
        rowSelectedBg: "rgba(37, 99, 235, 0.09)",
        rowSelectedHoverBg: "rgba(37, 99, 235, 0.13)",
        borderColor: "#edf2f7",
        fontSize: 13,
      },
      Tabs: {
        cardBg: "transparent",
        itemColor: "#64748b",
        itemActiveColor: "#2563eb",
        itemSelectedColor: "#2563eb",
        itemHoverColor: "#2563eb",
        inkBarColor: "#2563eb",
        horizontalItemPadding: "10px 14px",
      },
      Input: {
        colorBgContainer: "#ffffff",
        activeBorderColor: "#2563eb",
        hoverBorderColor: "#93c5fd",
        paddingInline: 11,
      },
      Button: {
        defaultBg: "#ffffff",
        defaultBorderColor: "#dbe3ee",
        defaultColor: "#334155",
        fontWeight: 500,
        paddingInlineSM: 11,
      },
      Progress: {
        remainingColor: "#edf2f7",
      },
      Tree: {
        nodeSelectedBg: "rgba(37, 99, 235, 0.10)",
        nodeHoverBg: "#f7f9fc",
        colorText: "#475569",
        fontSize: 13,
      },
      Breadcrumb: {
        itemColor: "#64748b",
        linkColor: "#64748b",
        linkHoverColor: "#2563eb",
        separatorColor: "#94a3b8",
        fontSize: 12,
      },
      Modal: {
        headerBg: "#ffffff",
        contentBg: "#ffffff",
        footerBg: "#ffffff",
        borderRadiusLG: 14,
      },
      Tooltip: {
        colorBgSpotlight: "#ffffff",
        colorTextLightSolid: "#0f172a",
        borderRadius: 8,
        fontSize: 12,
      },
      Alert: {
        borderRadiusLG: 10,
      },
    },
  };
}

/** 兼容既有静态导出 */
export const appTheme: ThemeConfig = buildAppTheme("light");

const DARK_XTERM_THEME: ITheme = {
  background: "#0b101b",
  foreground: "#e5ecf6",
  cursor: "#60a5fa",
  cursorAccent: "#0b101b",
  selectionBackground: "rgba(59, 130, 246, 0.34)",
  selectionForeground: "#f8fafc",
  black: "#0f172a",
  red: "#f87171",
  green: "#34d399",
  yellow: "#fbbf24",
  blue: "#60a5fa",
  magenta: "#c084fc",
  cyan: "#22d3ee",
  white: "#cbd5e1",
  brightBlack: "#52637c",
  brightRed: "#fca5a5",
  brightGreen: "#6ee7b7",
  brightYellow: "#fcd34d",
  brightBlue: "#93c5fd",
  brightMagenta: "#d8b4fe",
  brightCyan: "#67e8f9",
  brightWhite: "#f8fafc",
};

const LIGHT_XTERM_THEME: ITheme = {
  background: "#fbfdff",
  foreground: "#0f172a",
  cursor: "#2563eb",
  cursorAccent: "#ffffff",
  selectionBackground: "rgba(37, 99, 235, 0.18)",
  selectionForeground: "#0f172a",
  black: "#1e293b",
  red: "#dc2626",
  green: "#059669",
  yellow: "#d97706",
  blue: "#2563eb",
  magenta: "#7c3aed",
  cyan: "#0891b2",
  white: "#64748b",
  brightBlack: "#475569",
  brightRed: "#ef4444",
  brightGreen: "#10b981",
  brightYellow: "#f59e0b",
  brightBlue: "#3b82f6",
  brightMagenta: "#8b5cf6",
  brightCyan: "#06b6d4",
  brightWhite: "#0f172a",
};

/** 按主题模式返回缓存的 xterm.js 终端配色方案 */
export function getTerminalXtermTheme(mode: AppThemeMode): ITheme {
  return mode === "dark" ? DARK_XTERM_THEME : LIGHT_XTERM_THEME;
}
