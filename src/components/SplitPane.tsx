import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { clamp } from "../lib/math";

interface SplitPaneProps {
  top: ReactNode;
  bottom: ReactNode;
  minTop: number;
  minBottom: number;
  defaultTopHeight?: number;
}

const SPLIT_HANDLE_HEIGHT = 10;
export const SPLIT_RESIZE_END_EVENT = "helm:split-resize-end";

export function SplitPane({
  top,
  bottom,
  minTop,
  minBottom,
  defaultTopHeight = 420,
}: SplitPaneProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [topHeight, setTopHeight] = useState(defaultTopHeight);
  const topHeightRef = useRef(defaultTopHeight);
  const initializedRef = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  topHeightRef.current = topHeight;

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const clampTopHeight = useCallback(
    (value: number, containerHeight: number) => {
      const available = Math.max(0, containerHeight - SPLIT_HANDLE_HEIGHT);
      if (available <= minTop + minBottom) {
        return Math.max(0, Math.round(available * 0.5));
      }
      const maxTop = available - minBottom;
      return clamp(Math.round(value), minTop, maxTop);
    },
    [minTop, minBottom],
  );

  const syncTopHeight = useCallback(() => {
    const container = containerRef.current;
    if (!container || document.body.classList.contains("isResizing")) return;
    const { height } = container.getBoundingClientRect();
    // 隐藏标签页高度为 0 时不锁死初始化状态，等首次可见时再按比例初始化。
    if (height <= 0) return;
    setTopHeight((current) => {
      if (initializedRef.current) return clampTopHeight(current, height);
      initializedRef.current = true;
      return clampTopHeight(Math.min(defaultTopHeight, Math.round(height * 0.55)), height);
    });
  }, [clampTopHeight, defaultTopHeight]);

  useLayoutEffect(() => {
    syncTopHeight();
    const container = containerRef.current;
    if (!container) return;
    const observer = new ResizeObserver(syncTopHeight);
    observer.observe(container);
    return () => observer.disconnect();
  }, [syncTopHeight]);

  const startDrag = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const container = containerRef.current;
    if (!container) return;
    dragCleanupRef.current?.();

    const bounds = container.getBoundingClientRect();
    let latestHeight = topHeightRef.current;
    let rafId = 0;

    // 拖拽期间仅在 rAF 中直接写 DOM gridTemplateRows，不触发 React 重渲染，保证 120fps 跟手流畅。
    const applyGridHeight = () => {
      rafId = 0;
      container.style.gridTemplateRows = `${latestHeight}px ${SPLIT_HANDLE_HEIGHT}px minmax(0, 1fr)`;
    };

    const onMouseMove = (moveEvent: MouseEvent) => {
      const next = clampTopHeight(moveEvent.clientY - bounds.top, bounds.height);
      if (next === latestHeight) return;
      latestHeight = next;
      if (!rafId) {
        rafId = window.requestAnimationFrame(applyGridHeight);
      }
    };

    const stopDrag = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
        container.style.gridTemplateRows = `${latestHeight}px ${SPLIT_HANDLE_HEIGHT}px minmax(0, 1fr)`;
      }
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", stopDrag);
      window.removeEventListener("blur", stopDrag);
      document.body.classList.remove("isResizing");
      dragCleanupRef.current = null;
      topHeightRef.current = latestHeight;
      setTopHeight(latestHeight);
      // 通知终端与文件面板执行一次性最终尺寸适配与 PTY resize，避免拖拽途中频繁重排卡顿。
      window.dispatchEvent(new CustomEvent(SPLIT_RESIZE_END_EVENT));
    };

    document.body.classList.add("isResizing");
    window.addEventListener("mousemove", onMouseMove, { passive: true });
    window.addEventListener("mouseup", stopDrag);
    window.addEventListener("blur", stopDrag);
    dragCleanupRef.current = stopDrag;
  }, [clampTopHeight]);

  return (
    <div className="splitPane" ref={containerRef} style={{ gridTemplateRows: `${topHeight}px ${SPLIT_HANDLE_HEIGHT}px minmax(0, 1fr)` }}>
      <div className="splitTop">
        {top}
      </div>
      <button
        type="button"
        role="separator"
        aria-orientation="horizontal"
        className="splitHandle"
        onMouseDown={startDrag}
        aria-label="拖动调整终端与文件面板高度"
      />
      <div className="splitBottom">{bottom}</div>
    </div>
  );
}
