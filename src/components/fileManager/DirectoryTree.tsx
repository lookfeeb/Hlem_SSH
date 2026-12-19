import { FolderOutlined, LoadingOutlined } from "@ant-design/icons";
import type { DataNode } from "antd/es/tree";
import { memo, useEffect, useMemo, useRef } from "react";
import { comparePathName } from "../../lib/fileClassify";
import { getParentPath, getPathSegments, joinPath, normalizePath } from "../../lib/path";
import type { RemoteFileEntry } from "../../types";
import { uniqueKeys } from "./directoryViewState";

interface FlatDirectoryRow {
  key: string;
  title: string;
  depth: number;
  isLeaf: boolean;
  isLoading: boolean;
  isExpanded: boolean;
}

export interface DirectoryTreeProps {
  canUseFiles: boolean;
  path: string;
  directoryEntries: Record<string, RemoteFileEntry[]>;
  directoryExpandedKeys: string[];
  directoryLoadingKeys: string[];
  onPathChange: (path: string) => void;
  onLoadDirectory: (path: string) => void;
  onExpandChange: (keys: string[]) => void;
}

export const DirectoryTree = memo(function DirectoryTree({
  canUseFiles,
  path,
  directoryEntries,
  directoryExpandedKeys,
  directoryLoadingKeys,
  onPathChange,
  onLoadDirectory,
  onExpandChange,
}: DirectoryTreeProps) {
  const treeRootRef = useRef<HTMLDivElement | null>(null);
  const normalizedPath = normalizePath(path);
  const expandedKeySet = useMemo(() => new Set(directoryExpandedKeys), [directoryExpandedKeys]);
  const loadingKeySet = useMemo(() => new Set(directoryLoadingKeys), [directoryLoadingKeys]);
  const treeData = useMemo(
    () => {
      const nodes = buildTreeData(directoryEntries, normalizedPath, loadingKeySet);
      // 主目录树已经用独立按钮表示根目录。空根目录时 buildTreeData 会为
      // 复制/移动弹窗保留一个 `/` 回退节点，这里过滤掉以免显示两个根目录。
      return nodes.length === 1 && String(nodes[0]?.key) === "/" ? [] : nodes;
    },
    [directoryEntries, normalizedPath, loadingKeySet],
  );
  const visibleRows = useMemo(
    () => flattenVisibleTreeRows(treeData, expandedKeySet, loadingKeySet),
    [treeData, expandedKeySet, loadingKeySet],
  );
  const currentTreePathVisible = useMemo(
    () => visibleRows.some((row) => row.key === normalizedPath),
    [visibleRows, normalizedPath],
  );

  // 展开或折叠其他目录时不要把滚动位置强制拉回当前路径；仅在选中路径
  // 改变，或选中路径从不可见恢复为可见时重新定位。
  useEffect(() => {
    if (!canUseFiles || normalizedPath === "/" || !currentTreePathVisible) return;
    const scrollToCurrentPath = () => scrollSelectedDirectoryIntoView(treeRootRef.current);
    let secondFrame = 0;
    const firstFrame = window.requestAnimationFrame(() => {
      scrollToCurrentPath();
      secondFrame = window.requestAnimationFrame(scrollToCurrentPath);
    });
    const retry = window.setTimeout(scrollToCurrentPath, 120);
    return () => {
      window.cancelAnimationFrame(firstFrame);
      if (secondFrame) window.cancelAnimationFrame(secondFrame);
      window.clearTimeout(retry);
    };
  }, [canUseFiles, normalizedPath, currentTreePathVisible]);

  function toggleExpand(key: string, currentlyExpanded: boolean) {
    if (currentlyExpanded) {
      onExpandChange(directoryExpandedKeys.filter((item) => item !== key));
    } else {
      onExpandChange(uniqueKeys([...directoryExpandedKeys, key]));
      onLoadDirectory(key);
    }
  }

  if (!canUseFiles) {
    return (
      <div className="pathTree">
        <div className="pathTreeUnavailable">
          <FolderOutlined />
          <span>SFTP 未连接</span>
        </div>
      </div>
    );
  }

  return (
    <div className="pathTree" ref={treeRootRef}>
      <button
        type="button"
        className={`pathTreeRoot${normalizedPath === "/" ? " pathTreeRoot-selected" : ""}`}
        onClick={() => {
          onPathChange("/");
          onExpandChange(uniqueKeys(["/", ...directoryExpandedKeys]));
          onLoadDirectory("/");
        }}
      >
        <FolderOutlined />
        <span>/</span>
      </button>
      {/* 采用原生滚动容器替代 rc-tree/rc-virtual-list，彻底消除非被动 wheel 监听对浏览器 GPU 平滑滚动的阻塞 */}
      <div className="pathTreeList nativePathTree" role="tree" aria-label="远端目录树" tabIndex={0}>
        {visibleRows.map((row) => {
          const isSelected = row.key === normalizedPath;
          return (
            <div
              key={row.key}
              role="treeitem"
              aria-expanded={row.isLeaf ? undefined : row.isExpanded}
              aria-selected={isSelected}
              className={`nativeTreeRow${isSelected ? " is-selected" : ""}`}
              style={{ paddingLeft: 6 + row.depth * 16 }}
              onClick={() => onPathChange(row.key)}
            >
              {row.isLeaf ? (
                <span className="nativeTreeSwitcher is-leaf" aria-hidden="true" />
              ) : (
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={row.isExpanded ? `折叠 ${row.title}` : `展开 ${row.title}`}
                  className={`nativeTreeSwitcher${row.isExpanded ? " is-open" : ""}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    toggleExpand(row.key, row.isExpanded);
                  }}
                >
                  <span className="pathTreeChevron" />
                </button>
              )}
              <span className="nativeTreeIcon" aria-hidden="true">
                {row.isLoading ? <LoadingOutlined spin /> : <FolderOutlined />}
              </span>
              <span className="nativeTreeTitle" title={row.title}>{row.title}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
});

export function buildTreeData(
  entriesByPath: Record<string, RemoteFileEntry[]>,
  currentPath: string,
  loadingKeys: Set<string>,
): DataNode[] {
  const normalizedCurrentPath = normalizePath(currentPath);
  const rootChildren = buildDirectoryChildren("/", entriesByPath, normalizedCurrentPath, loadingKeys, new Set(["/"]));
  if (rootChildren.length > 0) return rootChildren;
  return [buildDirectoryNode("/", entriesByPath, normalizedCurrentPath, loadingKeys, new Set())];
}

function flattenVisibleTreeRows(
  nodes: DataNode[],
  expandedKeys: Set<string>,
  loadingKeys: Set<string>,
): FlatDirectoryRow[] {
  const rows: FlatDirectoryRow[] = [];
  const walk = (items: DataNode[], depth: number) => {
    for (const node of items) {
      const key = String(node.key);
      const isExpanded = expandedKeys.has(key);
      rows.push({
        key,
        title: typeof node.title === "string" ? node.title : getDirectoryTitle(key),
        depth,
        isLeaf: Boolean(node.isLeaf),
        isLoading: loadingKeys.has(key),
        isExpanded,
      });
      if (isExpanded && Array.isArray(node.children)) {
        walk(node.children as DataNode[], depth + 1);
      }
    }
  };
  walk(nodes, 0);
  return rows;
}

function scrollSelectedDirectoryIntoView(root: HTMLElement | null) {
  const scrollContainer = root?.querySelector<HTMLElement>(".pathTreeList");
  if (!scrollContainer) return;
  const selectedNode = scrollContainer.querySelector<HTMLElement>(".nativeTreeRow.is-selected");
  if (!selectedNode) return;
  const containerRect = scrollContainer.getBoundingClientRect();
  const nodeRect = selectedNode.getBoundingClientRect();
  if (nodeRect.top >= containerRect.top + 4 && nodeRect.bottom <= containerRect.bottom - 4) return;
  scrollContainer.scrollTop += nodeRect.top - containerRect.top - 6;
}

function buildDirectoryNode(
  directoryPath: string,
  entriesByPath: Record<string, RemoteFileEntry[]>,
  currentPath: string,
  loadingKeys: Set<string>,
  ancestors: Set<string>,
): DataNode {
  const normalizedPath = normalizePath(directoryPath);
  const entries = entriesByPath[normalizedPath];
  const loading = loadingKeys.has(normalizedPath);
  const nextAncestors = new Set(ancestors);
  nextAncestors.add(normalizedPath);
  const children = buildDirectoryChildren(normalizedPath, entriesByPath, currentPath, loadingKeys, nextAncestors);
  return {
    title: getDirectoryTitle(normalizedPath),
    key: normalizedPath,
    icon: loading ? <LoadingOutlined /> : <FolderOutlined />,
    isLeaf: Boolean(entries) && children.length === 0,
    ...(children.length > 0 ? { children } : {}),
  };
}

function buildDirectoryChildren(
  directoryPath: string,
  entriesByPath: Record<string, RemoteFileEntry[]>,
  currentPath: string,
  loadingKeys: Set<string>,
  ancestors: Set<string>,
): DataNode[] {
  const childPaths = new Map<string, string>();
  const entries = entriesByPath[directoryPath] ?? [];
  for (const entry of entries) {
    if (entry.fileType !== "directory") continue;
    if (!entry.name || entry.name === "." || entry.name === "..") continue;
    const childPath = normalizePath(entry.path || joinPath(directoryPath, entry.name));
    if (getParentPath(childPath) !== directoryPath) continue;
    if (childPath === directoryPath || ancestors.has(childPath)) continue;
    childPaths.set(childPath, entry.name);
  }

  const activeChildPath = getActiveChildPath(directoryPath, currentPath);
  if (activeChildPath && activeChildPath !== directoryPath && !ancestors.has(activeChildPath) && !childPaths.has(activeChildPath)) {
    childPaths.set(activeChildPath, getDirectoryTitle(activeChildPath));
  }

  return Array.from(childPaths.keys())
    .sort(comparePathName)
    .map((childPath) => buildDirectoryNode(childPath, entriesByPath, currentPath, loadingKeys, ancestors));
}

function getActiveChildPath(directoryPath: string, currentPath: string) {
  const parentSegments = getPathSegments(directoryPath);
  const currentSegments = getPathSegments(currentPath);
  if (parentSegments.length >= currentSegments.length) return null;
  if (parentSegments.some((segment, index) => segment !== currentSegments[index])) return null;
  return joinPath(directoryPath, currentSegments[parentSegments.length]);
}

function getDirectoryTitle(path: string) {
  const segments = getPathSegments(path);
  return segments[segments.length - 1] ?? "/";
}
