import "../styles/modals/modal-settings.css";
import {
  ApartmentOutlined,
  AppstoreOutlined,
  BgColorsOutlined,
  CheckCircleOutlined,
  ExportOutlined,
  GlobalOutlined,
  InfoCircleOutlined,
  MoonOutlined,
  RightOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
  SunOutlined,
  ThunderboltOutlined,
} from "@ant-design/icons";
import { App as AntdApp, Button, Form, Modal } from "antd";
import { memo, useEffect, useRef, useState } from "react";
import { useAppTheme } from "../app/themeMode";
import type { AppInfo, AppProxyOptions, AppSettings, ConfigSnapshot, UpdateInfo } from "../types";
import { getErrorMessage } from "../lib/configMapping";
import { useMountedRef } from "../lib/reactLifecycle";

import { ProxyForm } from "./settings/ProxyForm";
import { AiApiPanel } from "./settings/AiApiPanel";
import { AboutModal } from "./settings/AboutModal";
import { ReleaseNotesModal } from "./settings/ReleaseNotesModal";

interface SettingsModalProps {
  open: boolean;
  initialValue: AppSettings;
  onClose: () => void;
  onSubmit: (proxy: AppProxyOptions | null) => Promise<void>;
  onBackupOpen: () => void;
  onTunnelOpen: () => void;
  onApiServerChange: (info: import("../api/appApi").ApiServerInfo) => void;
  onSettingsChange: (snapshot: ConfigSnapshot) => void;
  aiApiOpen: boolean;
  onAiApiOpenChange: (open: boolean) => void;
  appInfo: AppInfo | null;
  updateInfo: UpdateInfo | null;
  updateError: string | null;
  updateChecking: boolean;
  updateDownloading: boolean;
  downloadedUpdatePath: string | null;
  updateRepo: string;
  onCheckUpdate: (manual?: boolean) => Promise<void>;
  onDownloadUpdate: () => Promise<void>;
  onInstallUpdate: () => Promise<void>;
  onIgnoreUpdate: () => Promise<void>;
  onOpenDatabaseDir: () => Promise<void>;
  onOpenPathDir: (path: string) => Promise<void>;
  onOpenExternalUrl: (url: string) => Promise<void>;
}

interface SettingsFormValues {
  enabled: boolean;
  kind: "socks5" | "httpConnect";
  host: string;
  port: number;
}

export const SettingsModal = memo(function SettingsModal({
  open, initialValue, onClose, onSubmit, onBackupOpen, onTunnelOpen,
  onApiServerChange, onSettingsChange, aiApiOpen, onAiApiOpenChange,
  appInfo, updateInfo, updateError, updateChecking, updateDownloading,
  downloadedUpdatePath, updateRepo, onCheckUpdate, onDownloadUpdate, onInstallUpdate,
  onIgnoreUpdate, onOpenDatabaseDir, onOpenPathDir, onOpenExternalUrl,
}: SettingsModalProps) {
  const { message } = AntdApp.useApp();
  const { mode: themeMode, setMode: setThemeMode } = useAppTheme();
  const [form] = Form.useForm<SettingsFormValues>();
  const [aboutOpen, setAboutOpen] = useState(false);
  const [releaseNotesOpen, setReleaseNotesOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const mountedRef = useMountedRef();
  const initializedForOpenRef = useRef(false);
  const openCycleRef = useRef(0);
  const openRef = useRef(open);
  if (openRef.current !== open) {
    openRef.current = open;
    openCycleRef.current += 1;
  }
  const initialProxyEnabled = initialValue.proxy?.enabled ?? false;
  const initialProxyKind = initialValue.proxy?.kind ?? "socks5";
  const initialProxyHost = initialValue.proxy?.host ?? "127.0.0.1";
  const initialProxyPort = initialValue.proxy?.port ?? 1080;
  const enabled = Form.useWatch("enabled", form) ?? false;
  const proxyKind = Form.useWatch("kind", form) ?? initialProxyKind;
  const proxyHost = Form.useWatch("host", form) ?? initialProxyHost;
  const proxyPort = Form.useWatch("port", form) ?? initialProxyPort;
  const proxyKindLabel = proxyKind === "httpConnect" ? "HTTP CONNECT" : "SOCKS5";

  useEffect(() => {
    if (!open) {
      initializedForOpenRef.current = false;
      setSaving(false);
      setAboutOpen(false);
      setReleaseNotesOpen(false);
      return;
    }
    if (initializedForOpenRef.current) return;
    initializedForOpenRef.current = true;
    setSaving(savingRef.current);
    form.setFieldsValue({
      enabled: initialProxyEnabled,
      kind: initialProxyKind,
      host: initialProxyHost,
      port: initialProxyPort,
    });
  }, [form, initialProxyEnabled, initialProxyHost, initialProxyKind, initialProxyPort, open]);

  async function submit() {
    if (savingRef.current) return;
    const openCycle = openCycleRef.current;
    savingRef.current = true;
    setSaving(true);
    try {
      const values = await form.validateFields();
      await onSubmit(values.enabled
        ? { enabled: true, kind: values.kind, host: values.host.trim(), port: values.port }
        : null);
      if (openRef.current && openCycleRef.current === openCycle) onClose();
    } catch (error) {
      if (!(error && typeof error === "object" && "errorFields" in error)) {
        if (openRef.current && openCycleRef.current === openCycle) {
          message.error(getErrorMessage(error));
        }
      }
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }

  function close() {
    if (!saving) onClose();
  }

  return (
    <>
      <Modal
        open={open}
        className="settingsModal"
        title={
          <div className="settingsModalTitlebar">
            <span className="settingsModalTitleIcon" aria-hidden="true"><SettingOutlined /></span>
            <div className="settingsModalTitleCopy">
              <strong>全局设置</strong>
              <span>管理本机数据、连接能力与应用网络路径</span>
            </div>
            <span className={`settingsModalHeaderStatus ${enabled ? "is-enabled" : ""}`}>
              <GlobalOutlined />
              {enabled ? "全局代理已启用" : "当前直接连接"}
            </span>
          </div>
        }
        footer={null}
        onCancel={close}
        destroyOnHidden
        width={900}
        centered
        closable={!saving}
        keyboard={!saving}
        mask={{ closable: !saving }}
      >
        <div className="settingsModalLayout">
          <aside className="settingsModalSidebar">
            <div className="settingsSidebarLabel">设置概览</div>
            <div className="settingsOverviewCard">
              <div className="settingsOverviewHead">
                <span aria-hidden="true"><SettingOutlined /></span>
                <div>
                  <strong>本机工作区</strong>
                  <small>所有设置仅应用于当前设备</small>
                </div>
              </div>
              <div className="settingsOverviewDivider" />
              <div className="settingsOverviewRow">
                <span>功能入口</span>
                <strong>4 项</strong>
              </div>
              <div className="settingsOverviewRow">
                <span>界面主题</span>
                <strong>{themeMode === "dark" ? "曜石深色" : "晴空浅色"}</strong>
              </div>
              <div className="settingsOverviewRow">
                <span>网络路径</span>
                <strong className={enabled ? "is-enabled" : ""}>{enabled ? "代理连接" : "直接连接"}</strong>
              </div>
              <div className="settingsOverviewRoute" title={enabled ? `${proxyKindLabel} · ${proxyHost}:${proxyPort}` : "未启用应用内全局代理"}>
                <GlobalOutlined />
                <span>{enabled ? `${proxyKindLabel} · ${proxyHost}:${proxyPort}` : "未启用应用内全局代理"}</span>
              </div>
            </div>

            <div className="settingsSidebarLabel">配置区域</div>
            <div className="settingsSidebarSections">
              <div className="settingsSidebarSection is-services">
                <span className="settingsSidebarStep">01</span>
                <div><strong>外观与主题</strong><small>{themeMode === "dark" ? "曜石深色 · 多窗同步" : "晴空浅色 · 多窗同步"}</small></div>
                <BgColorsOutlined />
              </div>
              <div className="settingsSidebarSection is-services">
                <span className="settingsSidebarStep">02</span>
                <div><strong>应用与服务</strong><small>备份、隧道、AI 与版本</small></div>
                <AppstoreOutlined />
              </div>
              <div className={`settingsSidebarSection is-proxy ${enabled ? "is-active" : ""}`}>
                <span className="settingsSidebarStep">03</span>
                <div><strong>网络代理</strong><small>{enabled ? "已配置应用代理路径" : "当前保持直接连接"}</small></div>
                <GlobalOutlined />
              </div>
            </div>

            <div className="settingsSecurityNote">
              <SafetyCertificateOutlined />
              <p>设置及代理信息保存在本机，不会同步到远程服务。</p>
            </div>
          </aside>

          <main className="settingsModalWorkspace">
            <div className="settingsModalScroll">
              <section className="settingsWorkspacePanel settingsAppearancePanel">
                <div className="settingsPanelHeader">
                  <span className="settingsPanelIcon is-appearance" aria-hidden="true"><BgColorsOutlined /></span>
                  <div className="settingsPanelHeading">
                    <strong>外观与主题</strong>
                    <span>切换界面视觉风格，主窗口、终端、编辑器与日志窗口实时同步</span>
                  </div>
                  <span className="settingsPanelBadge">{themeMode === "dark" ? "曜石深色" : "晴空浅色"}</span>
                </div>

                <div className="settingsThemeGrid" role="radiogroup" aria-label="选择界面主题">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={themeMode === "light"}
                    className={`settingsThemeCard${themeMode === "light" ? " is-selected" : ""}`}
                    onClick={() => setThemeMode("light")}
                  >
                    <span className="settingsThemePreview settingsThemePreview-light" aria-hidden="true">
                      <i className="previewSidebar" />
                      <span className="previewMain">
                        <i className="previewTop" />
                        <i className="previewBottom" />
                      </span>
                    </span>
                    <span className="settingsThemeMeta">
                      <strong><SunOutlined /> 晴空浅色</strong>
                      <small>Porcelain Light · 高亮清晰白昼工作台</small>
                    </span>
                  </button>

                  <button
                    type="button"
                    role="radio"
                    aria-checked={themeMode === "dark"}
                    className={`settingsThemeCard${themeMode === "dark" ? " is-selected" : ""}`}
                    onClick={() => setThemeMode("dark")}
                  >
                    <span className="settingsThemePreview settingsThemePreview-dark" aria-hidden="true">
                      <i className="previewSidebar" />
                      <span className="previewMain">
                        <i className="previewTop" />
                        <i className="previewBottom" />
                      </span>
                    </span>
                    <span className="settingsThemeMeta">
                      <strong><MoonOutlined /> 曜石深色</strong>
                      <small>Obsidian Dark · 夜间低眩光专注护眼</small>
                    </span>
                  </button>
                </div>
              </section>

              <section className="settingsWorkspacePanel settingsServicesPanel">
                <div className="settingsPanelHeader">
                  <span className="settingsPanelIcon is-services" aria-hidden="true"><AppstoreOutlined /></span>
                  <div className="settingsPanelHeading">
                    <strong>应用与服务</strong>
                    <span>集中进入常用的数据、连接和本机能力</span>
                  </div>
                  <span className="settingsPanelBadge">4 个入口</span>
                </div>

                <div className="settingsShortcutGrid">
                  <Button block className="settingsShortcutCard is-backup" onClick={onBackupOpen}>
                    <span className="settingsShortcutIcon" aria-hidden="true"><ExportOutlined /></span>
                    <span className="settingsShortcutCopy"><strong>数据备份与恢复</strong><small>导出、恢复并管理自动备份</small></span>
                    <span className="settingsShortcutArrow" aria-hidden="true"><RightOutlined /></span>
                  </Button>
                  <Button block className="settingsShortcutCard is-tunnel" onClick={onTunnelOpen}>
                    <span className="settingsShortcutIcon" aria-hidden="true"><ApartmentOutlined /></span>
                    <span className="settingsShortcutCopy"><strong>SSH 隧道管理</strong><small>配置端口转发与动态代理</small></span>
                    <span className="settingsShortcutArrow" aria-hidden="true"><RightOutlined /></span>
                  </Button>
                  <Button block className="settingsShortcutCard is-ai" onClick={() => onAiApiOpenChange(true)}>
                    <span className="settingsShortcutIcon" aria-hidden="true"><ThunderboltOutlined /></span>
                    <span className="settingsShortcutCopy"><strong>AI API 控制</strong><small>管理本地接口与访问能力</small></span>
                    <span className="settingsShortcutArrow" aria-hidden="true"><RightOutlined /></span>
                  </Button>
                  <Button block className="settingsShortcutCard is-about" onClick={() => setAboutOpen(true)}>
                    <span className="settingsShortcutIcon" aria-hidden="true"><InfoCircleOutlined /></span>
                    <span className="settingsShortcutCopy"><strong>关于版本</strong><small>查看版本、更新和运行环境</small></span>
                    <span className="settingsShortcutArrow" aria-hidden="true"><RightOutlined /></span>
                  </Button>
                </div>
              </section>

              <ProxyForm form={form} enabled={enabled} />
            </div>

            <div className="settingsModalFooter">
              <div className={`settingsFooterState ${enabled ? "is-enabled" : ""}`}>
                <CheckCircleOutlined />
                <span>{enabled ? "保存后，新连接将使用全局代理" : "保存后，应用将继续直接连接"}</span>
              </div>
              <div className="settingsFooterActions">
                <Button disabled={saving} onClick={close}>取消</Button>
                <Button type="primary" loading={saving} onClick={() => void submit()}>保存设置</Button>
              </div>
            </div>
          </main>
        </div>

        <AboutModal
          open={aboutOpen}
          onClose={() => setAboutOpen(false)}
          appInfo={appInfo}
          updateInfo={updateInfo}
          updateError={updateError}
          updateChecking={updateChecking}
          updateDownloading={updateDownloading}
          downloadedUpdatePath={downloadedUpdatePath}
          updateRepo={updateRepo}
          onCheckUpdate={onCheckUpdate}
          onDownloadUpdate={onDownloadUpdate}
          onInstallUpdate={onInstallUpdate}
          onOpenDatabaseDir={onOpenDatabaseDir}
          onOpenPathDir={onOpenPathDir}
          onOpenExternalUrl={onOpenExternalUrl}
          onShowReleaseNotes={() => setReleaseNotesOpen(true)}
        />

        <ReleaseNotesModal
          open={releaseNotesOpen}
          onClose={() => setReleaseNotesOpen(false)}
          updateInfo={updateInfo}
          updateDownloading={updateDownloading}
          onDownloadUpdate={onDownloadUpdate}
          onIgnoreUpdate={onIgnoreUpdate}
        />
      </Modal>

      <AiApiPanel
        open={aiApiOpen}
        onClose={() => onAiApiOpenChange(false)}
        initialValue={initialValue}
        onApiServerChange={onApiServerChange}
        onSettingsChange={onSettingsChange}
      />
    </>
  );
}, (prev, next) => {
  // 设置弹窗与 AI API 弹窗均关闭时直接跳过重渲染，避免后台每秒重算表单与子弹窗
  if (!prev.open && !next.open && !prev.aiApiOpen && !next.aiApiOpen) return true;
  return (
    prev.open === next.open
    && prev.aiApiOpen === next.aiApiOpen
    && prev.initialValue === next.initialValue
    && prev.appInfo === next.appInfo
    && prev.updateInfo === next.updateInfo
    && prev.updateError === next.updateError
    && prev.updateChecking === next.updateChecking
    && prev.updateDownloading === next.updateDownloading
    && prev.downloadedUpdatePath === next.downloadedUpdatePath
  );
});
