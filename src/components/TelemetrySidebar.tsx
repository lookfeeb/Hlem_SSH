import {
  ApiOutlined,
  ArrowDownOutlined,
  ArrowUpOutlined,
  ClockCircleOutlined,
  FileSearchOutlined,
  LoadingOutlined,
  MonitorOutlined,
} from "@ant-design/icons";
import { Popover, message } from "antd";
import { forwardRef, memo, useEffect, useImperativeHandle, useRef, useState } from "react";
import { remoteApi } from "../api/remoteApi";
import { subscribeAppTheme } from "../app/themeMode";
import { writeClipboardText } from "../lib/clipboard";
import { getErrorMessage } from "../lib/configMapping";
import { formatElapsedSince, formatUptimeSeconds } from "../lib/duration";
import { formatBytes, percent } from "../lib/format";
import { createEmptyTelemetry } from "../lib/remoteDefaults";
import { useMountedRef, useTimeoutRegistry } from "../lib/reactLifecycle";
import type { DiskMetric, LatencyProbeResult, NetworkInterfaceMetric, RemoteSession } from "../types";

interface TelemetrySidebarProps {
  session: RemoteSession;
}

export interface TelemetrySidebarHandle {
  setActive: (active: boolean) => void;
}

function formatNetworkRate(value: number) {
  if (!Number.isFinite(value) || value <= 0) return "0 K/s";
  const units = ["K/s", "M/s", "G/s", "T/s", "P/s"];
  let scaled = value;
  let unitIndex = 0;
  while (scaled >= 1024 && unitIndex < units.length - 1) {
    scaled /= 1024;
    unitIndex += 1;
  }
  const digits = scaled >= 100 ? 0 : 1;
  return `${scaled.toFixed(digits)} ${units[unitIndex]}`;
}

function formatLinkSpeed(value?: number | null) {
  if (!value || !Number.isFinite(value) || value <= 0) return "";
  if (value >= 1000) {
    const gbps = value / 1000;
    return `${Number.isInteger(gbps) ? gbps.toFixed(0) : gbps.toFixed(1)} Gbps`;
  }
  return `${value} Mbps`;
}

function formatLatency(value: number) {
  if (!Number.isFinite(value) || value <= 0) return "- ms";
  if (value < 1) return "<1 ms";
  return `${Math.round(value)} ms`;
}

// 格式化为紧凑格式，例如 "254/962 MB" 或 "120/500 GB"
function formatCompactUsage(metric: { used: number; total: number }): string {
  const { used, total } = metric;
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return "-";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const unitIndex = Math.min(Math.floor(Math.log(total) / Math.log(1024)), units.length - 1);
  const div = 1024 ** unitIndex;
  const usedVal = Math.round(used / div);
  const totalVal = Math.round(total / div);
  return `${usedVal}/${totalVal} ${units[unitIndex]}`;
}

const TelemetrySidebarView = forwardRef<TelemetrySidebarHandle, TelemetrySidebarProps>(function TelemetrySidebarView(
  { session },
  ref,
) {
  const [copiedKey, setCopiedKey] = useState("");
  const [latencyProbe, setLatencyProbe] = useState<LatencyProbeResult | null>(null);
  const [latencyTesting, setLatencyTesting] = useState(false);
  const [networkPopoverOpen, setNetworkPopoverOpen] = useState(false);
  const mountedRef = useMountedRef();
  const setSafeTimeout = useTimeoutRegistry();
  const activeRef = useRef(false);
  const networkPopoverOpenRef = useRef(false);
  const networkChartRef = useRef<NetworkChartHandle>(null);
  const serverUptimeRef = useRef<HTMLSpanElement | null>(null);
  const connectedDurationRef = useRef<HTMLSpanElement | null>(null);
  const durationTimerRef = useRef<number | null>(null);
  const latencyRequestRef = useRef(0);
  const latencyTestingRef = useRef(false);
  const serverUptimeStateRef = useRef({ connected: false, seconds: null as number | null, sampledAt: Date.now() });
  const connectionDurationStateRef = useRef({ connected: false, connectedAt: null as string | null | undefined });
  const isConnected = session.state === "connected";
  const telemetry = isConnected ? session.telemetry : createEmptyTelemetry(session.host);
  const networkInterfaces = isConnected
    ? normalizedNetworkInterfaces(telemetry.network.interfaces, telemetry.network)
    : [];
  const diskUsage = aggregateDiskUsage(telemetry.disks);
  const cpuText = isConnected ? `${Math.round(telemetry.cpu)}%` : "-";
  const memoryText = isConnected ? formatCompactUsage(telemetry.memory) : "-";
  const swapVisible = isConnected && telemetry.swap.total > 0;
  const swapText = swapVisible ? formatCompactUsage(telemetry.swap) : "-";
  const diskText = isConnected && diskUsage.total > 0 ? formatCompactUsage(diskUsage) : "-";
  const uploadText = formatNetworkRate(isConnected ? telemetry.network.uploadKbps : 0);
  const downloadText = formatNetworkRate(isConnected ? telemetry.network.downloadKbps : 0);
  const activeLatencyProbe = latencyProbe && latencyProbe.connectionId === session.connectionId
    ? latencyProbe
    : null;
  const measuredLatency = activeLatencyProbe
    ? activeLatencyProbe.medianMs
    : telemetry.network.latencyMs;
  const latencyText = formatLatency(isConnected ? measuredLatency : 0);
  const operatingSystemText = isConnected ? session.systemInfo?.operatingSystem || "-" : "-";
  const kernelText = isConnected ? session.systemInfo?.kernel || "-" : "-";
  const ipv6Text = isConnected && telemetry.ipv6 && telemetry.ipv6 !== "//" ? telemetry.ipv6 : "//";
  const uptimeSeconds = isConnected && typeof telemetry.uptimeSeconds === "number" && Number.isFinite(telemetry.uptimeSeconds)
    ? Math.max(0, telemetry.uptimeSeconds)
    : null;
  connectionDurationStateRef.current = { connected: isConnected, connectedAt: session.connectedAt };

  useEffect(() => {
    updateDurationValues();
  }, [isConnected, session.connectedAt]);

  useEffect(() => {
    serverUptimeStateRef.current = {
      connected: isConnected,
      seconds: uptimeSeconds,
      sampledAt: Date.now(),
    };
    updateDurationValues();
  }, [isConnected, session.connectionId, uptimeSeconds]);

  useEffect(() => () => stopDurationTimer(), []);

  useImperativeHandle(ref, () => ({
    setActive(nextActive) {
      if (activeRef.current === nextActive) return;
      activeRef.current = nextActive;
      networkChartRef.current?.setActive(nextActive);
      if (nextActive) {
        updateDurationValues();
        startDurationTimer();
        return;
      }
      stopDurationTimer();
      if (networkPopoverOpenRef.current) {
        networkPopoverOpenRef.current = false;
        setNetworkPopoverOpen(false);
      }
    },
  }), []);

  useEffect(() => {
    latencyRequestRef.current += 1;
    latencyTestingRef.current = false;
    setLatencyProbe(null);
    setLatencyTesting(false);
  }, [session.connectionId]);

  async function testLatency() {
    if (!session.connectionId || latencyTestingRef.current) return;
    const connectionId = session.connectionId;
    const requestId = ++latencyRequestRef.current;
    latencyTestingRef.current = true;
    setLatencyTesting(true);
    try {
      const result = await remoteApi.probeLatency(connectionId, 5);
      if (!mountedRef.current || requestId !== latencyRequestRef.current) return;
      setLatencyProbe(result);
      message.success(
        `SSH 延迟 ${formatLatency(result.medianMs)}（最低 ${formatLatency(result.minMs)}，抖动 ${result.jitterMs.toFixed(1)} ms）`,
      );
    } catch (error) {
      if (mountedRef.current && requestId === latencyRequestRef.current) {
        message.error(`延迟测试失败：${getErrorMessage(error)}`);
      }
    } finally {
      if (requestId === latencyRequestRef.current) {
        latencyTestingRef.current = false;
        if (mountedRef.current) setLatencyTesting(false);
      }
    }
  }

  function latencyTitle() {
    if (!isConnected) return "连接后可测试 SSH 往返延迟";
    if (latencyTesting) return "正在进行 5 次 SSH 往返测试";
    if (activeLatencyProbe) {
      return `点击重新测试；最低 ${formatLatency(activeLatencyProbe.minMs)}，平均 ${formatLatency(activeLatencyProbe.averageMs)}，最高 ${formatLatency(activeLatencyProbe.maxMs)}，抖动 ${activeLatencyProbe.jitterMs.toFixed(1)} ms`;
    }
    return "点击测试 HelM 到 SSH 终端的真实往返延迟";
  }

  async function copyValue(key: string, value: string) {
    if (!value || value === "-" || value === "//") return;
    if (!(await writeClipboardText(value))) return;
    if (!mountedRef.current) return;
    setCopiedKey(key);
    setSafeTimeout(() => setCopiedKey(""), 900);
  }

  function updateDurationValues() {
    const now = Date.now();
    const connectionElement = connectedDurationRef.current;
    if (connectionElement) {
      const state = connectionDurationStateRef.current;
      const nextText = state.connected ? formatElapsedSince(state.connectedAt, now) : "-";
      if (connectionElement.textContent !== nextText) connectionElement.textContent = nextText;
    }

    const uptimeElement = serverUptimeRef.current;
    if (uptimeElement) {
      const state = serverUptimeStateRef.current;
      const elapsedSeconds = Math.max(0, Math.floor((now - state.sampledAt) / 1000));
      const nextText = state.connected && state.seconds !== null
        ? formatUptimeSeconds(state.seconds + elapsedSeconds)
        : "-";
      if (uptimeElement.textContent !== nextText) uptimeElement.textContent = nextText;
    }
  }

  function startDurationTimer() {
    if (durationTimerRef.current !== null) return;
    durationTimerRef.current = window.setInterval(updateDurationValues, 1000);
  }

  function stopDurationTimer() {
    if (durationTimerRef.current === null) return;
    window.clearInterval(durationTimerRef.current);
    durationTimerRef.current = null;
  }

  return (
    <aside className="telemetrySidebar">
      <section className="resourcePanel">
        <div className="sectionTitle">
          <MonitorOutlined />
          <span>系统监控</span>
        </div>
        <div className="metric-ring-grid">
          <RingGauge label="CPU" value={cpuText} percentValue={isConnected ? telemetry.cpu : 0} tone="green" />
          <RingGauge label="内存" value={memoryText} percentValue={isConnected ? percent(telemetry.memory) : 0} tone="purple" />
          {swapVisible ? (
            <RingGauge label="Swap" value={swapText} percentValue={percent(telemetry.swap)} tone="cyan" />
          ) : null}
          <RingGauge label="磁盘" value={diskText} percentValue={isConnected ? percent(diskUsage) : 0} tone="blue" />
        </div>
          <div className="network-chart-card">
            <div className="network-chart-header">
              <div className="network-chart-header-left">
                <span>网络</span>
                <button
                  type="button"
                  className={`networkLatencyBadge${latencyTesting ? " is-testing" : ""}`}
                  title={latencyTitle()}
                  disabled={!isConnected || !session.connectionId || latencyTesting}
                  onClick={() => void testLatency()}
                >
                  {latencyTesting ? <><LoadingOutlined /> 测试中</> : latencyText}
                </button>
              </div>
              <Popover
                open={networkPopoverOpen}
                onOpenChange={(open) => {
                  networkPopoverOpenRef.current = open;
                  setNetworkPopoverOpen(open);
                }}
                trigger="click"
                placement="bottomRight"
                classNames={{ root: "networkInterfacesPopover" }}
                title={(
                  <div className="networkInterfacesTitle">
                    <span>
                      <span className="networkInterfacesTitleIcon" aria-hidden="true"><ApiOutlined /></span>
                      网卡接口
                    </span>
                    <span className="networkInterfacesCount">{networkInterfaces.length} 个接口</span>
                  </div>
                )}
                content={(
                  <NetworkInterfacesPanel
                    interfaces={networkInterfaces}
                    primaryInterfaceName={telemetry.network.interfaceName}
                  />
                )}
              >
                <button
                  type="button"
                  className="metricNetworkButton"
                  disabled={!isConnected || networkInterfaces.length === 0}
                  aria-label="查看网卡接口"
                  aria-expanded={networkPopoverOpen}
                  title={telemetry.network.interfaceName || undefined}
                >
                  {telemetry.network.interfaceName || "-"}
                </button>
              </Popover>
            </div>
            <div className="networkRateList">
              <div className="rate-item rate-upload">
                <span className="rate-dot" />
                <span className="rate-label">上传</span>
                <span className="rate-value">{uploadText}</span>
              </div>
              <div className="rate-item rate-download">
                <span className="rate-dot" />
                <span className="rate-label">下载</span>
                <span className="rate-value">{downloadText}</span>
              </div>
            </div>
            <NetworkChart
              ref={networkChartRef}
              uploadKbps={isConnected ? telemetry.network.uploadKbps : 0}
              downloadKbps={isConnected ? telemetry.network.downloadKbps : 0}
              sampleKey={isConnected ? telemetry : null}
            />
          </div>
      </section>

      <section className="sidebarSection connectionInfoSection">
        <div className="connectionInfoHeader">
          <div className="sectionTitle">
            <FileSearchOutlined />
            <span>连接信息</span>
          </div>
          <span className="connectionInfoDuration" title="当前 SSH 连接持续时间">
            <ClockCircleOutlined />
            <span ref={connectedDurationRef}>
              {isConnected ? formatElapsedSince(session.connectedAt, Date.now()) : "-"}
            </span>
          </span>
        </div>
        <div className="connectionInfoList">
          <div className="connectionInfoItem">
            <span className="connection-node-dot" />
            <span className="connectionInfoLabel">主机地址</span>
            <button
              type="button"
              className="connectionInfoCopyValue"
              title={session.host}
              onClick={() => void copyValue("host", session.host)}
            >
              {copiedKey === "host" ? "已复制" : session.host}
            </button>
          </div>
          <div className="connectionInfoItem">
            <span className="connection-node-dot" />
            <span className="connectionInfoLabel">IPv6</span>
            <button
              type="button"
              className="connectionInfoCopyValue"
              title={ipv6Text}
              disabled={ipv6Text === "//"}
              onClick={() => void copyValue("ipv6", ipv6Text)}
            >
              {copiedKey === "ipv6" ? "已复制" : ipv6Text}
            </button>
          </div>
          <div className="connectionInfoItem">
            <span className="connection-node-dot" />
            <span className="connectionInfoLabel">系统版本</span>
            <span className="connectionInfoValue connectionInfoTextValue" title={operatingSystemText}>{operatingSystemText}</span>
          </div>
          <div className="connectionInfoItem">
            <span className="connection-node-dot" />
            <span className="connectionInfoLabel">内核版本</span>
            <span className="connectionInfoValue connectionInfoTextValue" title={kernelText}>{kernelText}</span>
          </div>
          <div className="connectionInfoItem">
            <span className="connection-node-dot" />
            <span className="connectionInfoLabel">运行时间</span>
            <span className="connectionInfoValue" title="服务器累计运行时间（实时）">
              <ClockCircleOutlined />
              <span ref={serverUptimeRef}>{uptimeSeconds === null ? "-" : formatUptimeSeconds(uptimeSeconds)}</span>
            </span>
          </div>
        </div>
      </section>
    </aside>
  );
});

export const TelemetrySidebar = memo(TelemetrySidebarView, (previous, next) => (
  previous.session.id === next.session.id
  && previous.session.state === next.session.state
  && previous.session.connectionId === next.session.connectionId
  && previous.session.connectedAt === next.session.connectedAt
  && previous.session.host === next.session.host
  && previous.session.systemInfo === next.session.systemInfo
  && previous.session.telemetry === next.session.telemetry
));

function normalizedNetworkInterfaces(
  interfaces: NetworkInterfaceMetric[] | undefined,
  primary: {
    interfaceName: string;
    uploadKbps: number;
    downloadKbps: number;
  },
) {
  if (interfaces && interfaces.length > 0) return interfaces;
  if (!primary.interfaceName || primary.interfaceName === "-") return [];
  return [
    {
      interfaceName: primary.interfaceName,
      uploadKbps: primary.uploadKbps,
      downloadKbps: primary.downloadKbps,
      rxBytes: 0,
      txBytes: 0,
      linkSpeedMbps: null,
    },
  ];
}

function NetworkInterfacesPanel({
  interfaces,
  primaryInterfaceName,
}: {
  interfaces: NetworkInterfaceMetric[];
  primaryInterfaceName?: string;
}) {
  if (interfaces.length === 0) {
    return <div className="networkInterfacesEmpty">暂无网卡数据</div>;
  }
  const total = interfaces.reduce(
    (sum, item) => ({
      rxBytes: sum.rxBytes + (item.rxBytes ?? 0),
      txBytes: sum.txBytes + (item.txBytes ?? 0),
    }),
    { rxBytes: 0, txBytes: 0 },
  );
  const activeCount = interfaces.filter((item) => item.uploadKbps > 0 || item.downloadKbps > 0).length;
  return (
    <div className="networkInterfacesPanel">
      <div className="networkInterfacesSummary" title="所有网卡累计流量，网卡计数器重置后重新累计">
        <div className="networkInterfaceSummaryItem networkInterfaceSummaryUpload">
          <span className="networkInterfaceSummaryLabel">
            <span className="networkInterfaceSummaryIcon" aria-hidden="true"><ArrowUpOutlined /></span>
            上传总量
          </span>
          <strong>{formatBytes(total.txBytes)}</strong>
        </div>
        <div className="networkInterfaceSummaryItem networkInterfaceSummaryDownload">
          <span className="networkInterfaceSummaryLabel">
            <span className="networkInterfaceSummaryIcon" aria-hidden="true"><ArrowDownOutlined /></span>
            下载总量
          </span>
          <strong>{formatBytes(total.rxBytes)}</strong>
        </div>
      </div>
      <div className="networkInterfacesListHeading">
        <span>实时速率</span>
        <span className={`networkInterfacesActiveMeta${activeCount > 0 ? " is-active" : ""}`}>
          {activeCount > 0 ? `${activeCount} 个活跃` : "暂无流量"}
        </span>
      </div>
      <div className="networkInterfacesList" role="region" aria-label="网卡接口列表" tabIndex={0}>
        {interfaces.map((item) => {
          const linkSpeed = formatLinkSpeed(item.linkSpeedMbps);
          const isPrimary = Boolean(primaryInterfaceName && item.interfaceName === primaryInterfaceName);
          const hasTraffic = item.uploadKbps > 0 || item.downloadKbps > 0;
          const hasTotals = (item.txBytes ?? 0) > 0 || (item.rxBytes ?? 0) > 0;
          const rowTitle = hasTotals
            ? `累计上传 ${formatBytes(item.txBytes ?? 0)} · 累计下载 ${formatBytes(item.rxBytes ?? 0)}`
            : undefined;
          return (
            <div
              className={`networkInterfaceRow${isPrimary ? " is-primary" : ""}${hasTraffic ? " is-active" : " is-idle"}`}
              key={item.interfaceName}
              title={rowTitle}
            >
              <div className="networkInterfaceHeader">
                <span className="networkInterfaceIdentity">
                  <span className={`networkInterfaceDot${hasTraffic ? " is-active" : ""}`} aria-hidden="true" />
                  <span className="networkInterfaceName" title={item.interfaceName}>{item.interfaceName}</span>
                  {isPrimary ? <span className="networkInterfacePrimaryBadge">主</span> : null}
                </span>
                {linkSpeed ? (
                  <span className="networkInterfaceSpeed" title="接口链路速率">
                    {linkSpeed}
                  </span>
                ) : null}
              </div>
              <div className="networkInterfaceMetrics">
                <div
                  className={`networkInterfaceRate networkInterfaceUpload${item.uploadKbps <= 0 ? " is-zero" : ""}`}
                  title="上传速率"
                >
                  <span><ArrowUpOutlined />上传</span>
                  <strong>{formatNetworkRate(item.uploadKbps)}</strong>
                </div>
                <div
                  className={`networkInterfaceRate networkInterfaceDownload${item.downloadKbps <= 0 ? " is-zero" : ""}`}
                  title="下载速率"
                >
                  <span><ArrowDownOutlined />下载</span>
                  <strong>{formatNetworkRate(item.downloadKbps)}</strong>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function aggregateDiskUsage(disks: DiskMetric[]) {
  return disks.reduce(
    (total, disk) => ({
      used: total.used + disk.used,
      total: total.total + disk.total,
    }),
    { used: 0, total: 0 },
  );
}

// 环形进度条组件，用于替代旧的条形进度条以展示系统指标（CPU、内存等）
function RingGauge({ percentValue, label, value, tone }: { percentValue: number; label: string; value: string; tone: string }) {
  const radius = 22;
  const strokeWidth = 3.5;
  const circumference = 2 * Math.PI * radius;
  const strokeDashoffset = circumference - (Math.min(100, Math.max(0, percentValue)) / 100) * circumference;

  return (
    <div className={`metric-ring-card metric-ring-${tone}`}>
      <div className="metric-ring-chart">
        <svg height={radius * 2 + strokeWidth * 2} width={radius * 2 + strokeWidth * 2} className="ring-svg-canvas">
          {/* 背景圆槽，赋予稍微粗一点的凹陷立体效果 */}
          <circle
            stroke="var(--ring-track-color, rgba(226, 232, 240, 0.6))"
            fill="transparent"
            strokeWidth={strokeWidth + 0.5}
            r={radius}
            cx={radius + strokeWidth}
            cy={radius + strokeWidth}
          />
          {/* 前景进度圆环，带高端的发光滤镜与圆角 */}
          <circle
            className="metric-ring-progress"
            fill="transparent"
            strokeWidth={strokeWidth}
            strokeDasharray={`${circumference} ${circumference}`}
            style={{ 
              strokeDashoffset, 
              strokeLinecap: "round",
              filter: `drop-shadow(0 0 3px var(--ring-glow-${tone}, rgba(99, 102, 241, 0.4)))`
            }}
            r={radius}
            cx={radius + strokeWidth}
            cy={radius + strokeWidth}
          />
        </svg>
        <span className="metric-ring-percent">{Math.round(percentValue)}%</span>
      </div>
      <div className="metric-ring-info">
        <span className="metric-ring-label">{label}</span>
        <strong className="metric-ring-value">{value}</strong>
      </div>
    </div>
  );
}

// 实时网络曲线图组件，用于缓存并绘制最近 60 次采样点的上传与下载速率
interface NetworkChartHandle {
  setActive: (active: boolean) => void;
}

const NetworkChart = forwardRef<NetworkChartHandle, {
  uploadKbps: number;
  downloadKbps: number;
  sampleKey?: object | null;
}>(function NetworkChart({ uploadKbps, downloadKbps, sampleKey }, ref) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const uploadHistory = useRef<number[]>(Array(60).fill(0));
  const downloadHistory = useRef<number[]>(Array(60).fill(0));
  const activeRef = useRef(false);

  useImperativeHandle(ref, () => ({
    setActive(nextActive) {
      activeRef.current = nextActive;
      if (nextActive) drawNetworkHistory(canvasRef.current, uploadHistory.current, downloadHistory.current);
    },
  }), []);

  // 依赖每次遥测对象引用 sampleKey，即使连续多次采样均为 0 KB/s 也持续推进曲线，断线时自动清零历史。
  useEffect(() => {
    if (!sampleKey) {
      uploadHistory.current.fill(0);
      downloadHistory.current.fill(0);
    } else {
      uploadHistory.current.push(uploadKbps);
      uploadHistory.current.shift();
      downloadHistory.current.push(downloadKbps);
      downloadHistory.current.shift();
    }

    if (activeRef.current) drawNetworkHistory(canvasRef.current, uploadHistory.current, downloadHistory.current);
  }, [uploadKbps, downloadKbps, sampleKey]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = canvas?.parentElement;
    if (!canvas || !container) return;
    const redraw = () => {
      if (activeRef.current) drawNetworkHistory(canvas, uploadHistory.current, downloadHistory.current);
    };
    const observer = new ResizeObserver(redraw);
    observer.observe(container);
    const unsubscribeTheme = subscribeAppTheme(redraw);
    return () => {
      observer.disconnect();
      unsubscribeTheme();
    };
  }, []);

  return (
    <div className="network-chart-container">
      <canvas ref={canvasRef} className="network-chart-canvas" width={240} height={80} />
    </div>
  );
});

function drawNetworkHistory(canvas: HTMLCanvasElement | null, uploads: number[], downloads: number[]) {
  if (!canvas) return;
  drawNetworkCanvas(canvas, uploads, downloads, Math.max(...uploads, ...downloads, 10));
}

// 高清晰度贝塞尔曲线网络 Canvas 渲染器
function drawNetworkCanvas(canvas: HTMLCanvasElement, ups: number[], dws: number[], max: number) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.parentElement?.clientWidth || 248;
  const h = 90;

  // 仅在画布尺寸或 DPR 变化时重设 backing store，避免每次遥测重绘重复分配像素缓冲。
  const targetWidth = Math.round(w * dpr);
  const targetHeight = Math.round(h * dpr);
  if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const isDark = document.documentElement.dataset.theme === "dark";
  const padTop = 10;
  const padBottom = 6;
  const baselineY = h - padBottom;
  const plotHeight = Math.max(12, baselineY - padTop);

  // 绘制柔和虚线参考网格
  ctx.save();
  ctx.strokeStyle = isDark ? "rgba(148, 163, 184, 0.14)" : "rgba(148, 163, 184, 0.24)";
  ctx.lineWidth = 0.75;
  ctx.setLineDash([2, 3]);
  ctx.beginPath();
  for (let i = 1; i <= 3; i++) {
    const y = Math.round(padTop + (plotHeight / 4) * i) + 0.5;
    ctx.moveTo(6, y);
    ctx.lineTo(w - 6, y);
  }
  ctx.stroke();
  ctx.restore();

  // 绘制平滑限幅曲线与渐变面积填充（杜绝下探基线畸变，末尾绘制实时光点）
  const drawSmoothSeries = (
    data: number[],
    strokeColor: string,
    fillTop: string,
    fillMid: string,
    glowColor: string,
  ) => {
    const len = data.length;
    if (len < 2) return;
    const stepX = (w - 8) / (len - 1);
    const pts = data.map((val, i) => ({
      x: 4 + stepX * i,
      y: baselineY - Math.min(1, Math.max(0, val / max)) * plotHeight,
    }));

    const traceCurve = () => {
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 0; i < len - 1; i++) {
        const p0 = pts[Math.max(0, i - 1)];
        const p1 = pts[i];
        const p2 = pts[i + 1];
        const p3 = pts[Math.min(len - 1, i + 2)];
        // Catmull-Rom 转三次贝塞尔并限制控制点纵坐标在 [padTop, baselineY] 内，兼顾流畅与精确
        const cp1x = p1.x + (p2.x - p0.x) / 6;
        const cp1y = Math.min(baselineY, Math.max(padTop, p1.y + (p2.y - p0.y) / 6));
        const cp2x = p2.x - (p3.x - p1.x) / 6;
        const cp2y = Math.min(baselineY, Math.max(padTop, p2.y - (p3.y - p1.y) / 6));
        ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, p2.x, p2.y);
      }
    };

    // 渐变面积填充
    const areaGrad = ctx.createLinearGradient(0, padTop, 0, baselineY);
    areaGrad.addColorStop(0, fillTop);
    areaGrad.addColorStop(0.55, fillMid);
    areaGrad.addColorStop(1, "rgba(0, 0, 0, 0)");

    ctx.save();
    traceCurve();
    ctx.lineTo(pts[len - 1].x, baselineY);
    ctx.lineTo(pts[0].x, baselineY);
    ctx.closePath();
    ctx.fillStyle = areaGrad;
    ctx.fill();
    ctx.restore();

    // 清晰柔和主折线
    ctx.save();
    traceCurve();
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = 1.65;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.shadowColor = glowColor;
    ctx.shadowBlur = isDark ? 6 : 2;
    ctx.stroke();
    ctx.restore();

    // 最新采样点光点提示
    const last = pts[len - 1];
    if (data[len - 1] > 0) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(last.x, last.y, 2.4, 0, Math.PI * 2);
      ctx.fillStyle = strokeColor;
      ctx.shadowColor = glowColor;
      ctx.shadowBlur = 6;
      ctx.fill();
      ctx.restore();
    }
  };

  // 上传：清雅青碧 Teal；下载：柔和靛蓝 Indigo（浅深双模式高质感协调配色）
  drawSmoothSeries(
    ups,
    isDark ? "#2dd4bf" : "#0d9488",
    isDark ? "rgba(45, 212, 191, 0.24)" : "rgba(13, 148, 136, 0.18)",
    isDark ? "rgba(45, 212, 191, 0.06)" : "rgba(13, 148, 136, 0.04)",
    isDark ? "rgba(45, 212, 191, 0.45)" : "rgba(13, 148, 136, 0.22)",
  );

  drawSmoothSeries(
    dws,
    isDark ? "#818cf8" : "#4f46e5",
    isDark ? "rgba(129, 140, 248, 0.26)" : "rgba(79, 70, 229, 0.18)",
    isDark ? "rgba(129, 140, 248, 0.07)" : "rgba(79, 70, 229, 0.04)",
    isDark ? "rgba(129, 140, 248, 0.48)" : "rgba(79, 70, 229, 0.24)",
  );
}
