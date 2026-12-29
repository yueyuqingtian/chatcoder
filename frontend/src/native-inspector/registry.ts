import type {Component} from "vue";
import type {TabKey} from "../panels/Hub";

// plan-ui07-1 面板名和加载器共用一个来源，停用单项时不影响其他工具。
export const panelLoaders={
  "task-summary":()=>import("./summary").then(m=>m.Overview),
  browser:()=>import("./browser").then(m=>m.WebBrowser),
  terminal:()=>import("./terminal").then(m=>m.NativeTerminal),
  files:()=>import("./files").then(m=>m.WorkspaceFiles),
  workflow:()=>import("./workflows").then(m=>m.WorkflowInspector),
  side:()=>import("./side").then(m=>m.SideConversation),
  git:()=>import("./git").then(m=>m.GitInspector),
  subagent:()=>import("./agents").then(m=>m.SubagentInspector),
  microapp:()=>import("./micro").then(m=>m.MicroApps),
} satisfies Record<TabKey,()=>Promise<Component>>;
