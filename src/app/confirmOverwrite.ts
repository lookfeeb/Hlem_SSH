import { Modal } from "antd";

export function confirmOverwrite(content: string) {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    Modal.confirm({
      title: "确认覆盖",
      content,
      okText: "覆盖",
      cancelText: "取消",
      onOk: () => finish(true),
      onCancel: () => finish(false),
      // 配置恢复、窗口销毁等路径会直接销毁静态弹窗，此时 Ant Design
      // 不保证触发 onCancel。兜底完成 Promise，避免下载流程永久挂起。
      afterClose: () => finish(false),
    });
  });
}
