/** 启动实际主窗口，而非消息流独立工作台。仅补两类需要运行中业务数据的已编译面板。 */
import "../main";
import { usePanelStore } from "../store/panel";

Object.assign(window, {
  syntheticPanel(kind: "microapp" | "subagent") {
    const panel = usePanelStore.getState();
    if (kind === "microapp") panel.openMicroApp("sample-app", "1.0.0", "index.html");
    if (kind === "subagent") panel.openSubagent(91, "离线检查");
  },
});
