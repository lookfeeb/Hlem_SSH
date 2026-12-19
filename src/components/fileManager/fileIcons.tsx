import Icon, {
  CodeOutlined, DatabaseOutlined, ExportOutlined,
  FileExcelOutlined, FileImageOutlined, FileMarkdownOutlined,
  FilePdfOutlined, FilePptOutlined, FileTextOutlined, FileWordOutlined,
  FileZipOutlined, FolderOutlined, LockOutlined, PlaySquareOutlined,
  ProfileOutlined, SettingOutlined,
} from "@ant-design/icons";
import type { ReactNode } from "react";
import type { RemoteFileEntry } from "../../types";
import { fileCategory, fileExtension, type FileCategory } from "../../lib/fileClassify";

function DatabaseFileGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" aria-hidden="true" focusable="false">
      <path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5" fill="currentColor" fillOpacity=".12" />
      <g stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        <ellipse cx="12" cy="5" rx="8" ry="3" />
        <path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3" />
      </g>
    </svg>
  );
}

export function documentIcon(name: string): ReactNode {
  const ext = fileExtension(name.toLowerCase());
  if (ext === "md" || ext === "markdown") return <FileMarkdownOutlined style={{ color: "#1890ff" }} />;
  if (ext === "pdf") return <FilePdfOutlined style={{ color: "#f5222d" }} />;
  if (["xls", "xlsx", "ods", "numbers", "csv"].includes(ext)) return <FileExcelOutlined style={{ color: "#52c41a" }} />;
  if (["ppt", "pptx", "odp", "key"].includes(ext)) return <FilePptOutlined style={{ color: "#fa541c" }} />;
  if (["doc", "docx", "odt", "pages", "rtf"].includes(ext)) return <FileWordOutlined style={{ color: "#1890ff" }} />;
  return <FileTextOutlined style={{ color: "#722ed1" }} />;
}

const FILE_CATEGORY_TEXT: Record<FileCategory, { label: string; description: string }> = {
  directory: { label: "文件夹", description: "目录" },
  archive: { label: "压缩包", description: "压缩包 / 归档文件" },
  script: { label: "脚本", description: "Shell / Python / Node / PowerShell 等脚本" },
  document: { label: "文档", description: "Markdown / PDF / Office / README 等文档" },
  log: { label: "日志", description: "日志文件" },
  text: { label: "文本", description: "纯文本文件" },
  media: { label: "媒体", description: "图片 / 音频 / 视频文件" },
  env: { label: "环境变量", description: "环境变量或 dotenv 配置" },
  config: { label: "配置", description: "配置文件" },
  data: { label: "数据", description: "JSON / YAML / CSV / SQL 等数据文件" },
  database: { label: "数据库", description: "数据库文件及 WAL 日志、SHM 共享内存、回滚日志" },
  cert: { label: "证书", description: "SSL/TLS 证书或密钥文件" },
  binary: { label: "可执行", description: "可执行程序或二进制文件" },
  symlink: { label: "链接", description: "符号链接" },
  other: { label: "文件", description: "普通文件" },
};

// 纯文本分类元信息，避免计算列宽与渲染类型标签时构造无用的 JSX 图标。
export function fileCategoryInfo(entry: RemoteFileEntry): { category: FileCategory; label: string; description: string } {
  const category = fileCategory(entry);
  return { category, ...FILE_CATEGORY_TEXT[category] };
}

function fileCategoryIcon(category: FileCategory, name: string): ReactNode {
  switch (category) {
    case "directory": return <FolderOutlined style={{ color: "#faad14" }} />;
    case "archive": return <FileZipOutlined style={{ color: "#fa8c16" }} />;
    case "script": return <CodeOutlined style={{ color: "#52c41a" }} />;
    case "document": return documentIcon(name);
    case "log": return <ProfileOutlined style={{ color: "#8c8c8c" }} />;
    case "text": return <FileTextOutlined style={{ color: "#595959" }} />;
    case "media": return <FileImageOutlined style={{ color: "#13c2c2" }} />;
    case "env": return <SettingOutlined style={{ color: "#fa8c16" }} />;
    case "config": return <SettingOutlined style={{ color: "#722ed1" }} />;
    case "data": return <DatabaseOutlined style={{ color: "#1890ff" }} />;
    case "database": return <Icon component={DatabaseFileGlyph} style={{ color: "#7c3aed" }} />;
    case "cert": return <LockOutlined style={{ color: "#d48806" }} />;
    case "binary": return <PlaySquareOutlined style={{ color: "#f5222d" }} />;
    case "symlink": return <ExportOutlined style={{ color: "#2f54eb" }} />;
    default: return <FileTextOutlined style={{ color: "#8c8c8c" }} />;
  }
}

export function fileCategoryMeta(entry: RemoteFileEntry): { category: FileCategory; label: string; description: string; icon: ReactNode } {
  const info = fileCategoryInfo(entry);
  return { ...info, icon: fileCategoryIcon(info.category, entry.name) };
}
