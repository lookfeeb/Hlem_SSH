import { App as AntdApp, ConfigProvider } from "antd";
import zhCN from "antd/locale/zh_CN";
import { useMemo, type ReactNode } from "react";
import { buildAppTheme, useAppTheme } from "../../app/appTheme";

type AppProvidersProps = {
  children: ReactNode;
};

/** 全局 Ant Design 主题与上下文提供者（实时响应晴空浅色 / 曜石深色切换） */
export function AppProviders({ children }: AppProvidersProps) {
  const { mode } = useAppTheme();
  const themeConfig = useMemo(() => buildAppTheme(mode), [mode]);

  return (
    <ConfigProvider locale={zhCN} theme={themeConfig}>
      <AntdApp>{children}</AntdApp>
    </ConfigProvider>
  );
}
