import {
  BranchesOutlined,
  PlusOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
} from "@ant-design/icons";

type EmptyWorkspaceProps = {
  sessionCount: number;
  onAddSession: () => void;
  onOpenTunnel: () => void;
  onOpenAiApi: () => void;
  onOpenBackup: () => void;
};

/** 空工作区欢迎台：提供主机接入、隧道转发、AI API 网关与加密备份的快捷入口 */
export function EmptyWorkspace({
  sessionCount,
  onAddSession,
  onOpenTunnel,
  onOpenAiApi,
  onOpenBackup,
}: EmptyWorkspaceProps) {
  const hasSessions = sessionCount > 0;

  return (
    <section className="emptyWorkspace">
      <div className="emptyWorkbench">
        <div className="emptyWorkbenchHero">
          <img className="emptyWorkbenchLogo" src="./Helm_icon.svg" alt="" aria-hidden="true" />
          <div className="emptyWorkbenchHeading">
            <h2>{hasSessions ? "准备就绪，选择左侧主机开始工作" : "欢迎使用 HelM 运维工作台"}</h2>
            <p>
              {hasSessions
                ? `已安全托管 ${sessionCount} 个 SSH 会话配置，单击左侧卡片即可快速接入或双击多开终端。`
                : "新建第一台 SSH 主机连接，集成高速终端、SFTP 文件管理、端口隧道与本地 AI API 网关。"}
            </p>
          </div>
        </div>

        <div className="emptyWorkbenchGrid">
          <button
            type="button"
            className="emptyActionCard emptyActionCard-primary"
            onClick={onAddSession}
          >
            <span className="emptyActionIcon">
              <PlusOutlined />
            </span>
            <span className="emptyActionBody">
              <strong>新建 SSH 会话</strong>
              <span>支持密码、私钥、跳板机与默认目录</span>
            </span>
          </button>

          <button type="button" className="emptyActionCard" onClick={onOpenTunnel}>
            <span className="emptyActionIcon">
              <BranchesOutlined />
            </span>
            <span className="emptyActionBody">
              <strong>端口转发隧道</strong>
              <span>本地转发、远程转发与 SOCKS5 动态代理</span>
            </span>
          </button>

          <button type="button" className="emptyActionCard" onClick={onOpenAiApi}>
            <span className="emptyActionIcon">
              <RobotOutlined />
            </span>
            <span className="emptyActionBody">
              <strong>AI API 网关</strong>
              <span>本地安全授权接口与审计日志监控</span>
            </span>
          </button>

          <button type="button" className="emptyActionCard" onClick={onOpenBackup}>
            <span className="emptyActionIcon">
              <SafetyCertificateOutlined />
            </span>
            <span className="emptyActionBody">
              <strong>加密备份与恢复</strong>
              <span>本地快照、WebDAV 同步与一键回滚</span>
            </span>
          </button>
        </div>

        <div className="emptyWorkbenchHints">
          <span>单击主机卡片快速连接</span>
          <span>双击已连接主机多开终端</span>
          <span>鼠标中键关闭顶部会话标签</span>
        </div>
      </div>
    </section>
  );
}
