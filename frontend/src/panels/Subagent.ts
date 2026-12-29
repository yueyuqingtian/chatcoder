import type { WorkflowNodeBrief } from "../../../client/src/api/client";
import type { Attempt } from "./WorkflowDetail";

// 共享类型留在 .ts 文件中，确保旧 client 的 plain tsc --noEmit 正常解析。
export interface AgentSummary {
  title: string;
  state: "running" | "done" | "stopped" | "failed" | "pending";
  status: string;
  started: number | null;
  ended: number | null;
  messages: number;
  files: number;
  tokens: number;
  visible: boolean;
  node: WorkflowNodeBrief | null;
}

export interface AgentOps {
  stop(): Promise<void>;
  tick(fn: (time: number) => void): () => void;
  history(): Promise<Attempt[]>;
  send(text: string): Promise<void>;
}

export { default as AgentHead } from "../features/inspector/SubagentHead.vue";
export { default as AgentNote } from "../features/inspector/SubagentNote.vue";
