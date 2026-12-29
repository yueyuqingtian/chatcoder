/** 可替换的展示接口。只给当前可见操作绑定回调，不提供工作流应用状态或传输对象。 */
export type WorkflowChoice = Readonly<{
  key: string;
  label: string;
  variant: "primary" | "secondary" | "danger-ghost";
  onClick(): void;
}>;
export type ActionMenu = {
  items: readonly WorkflowChoice[];
  small: boolean;
  busy: boolean;
};
export type Issue = {
  severity?: string;
  file?: string;
  line?: number | null;
  problem?: string;
  fix_hint?: string;
};
export type IssueData = {
  items: readonly Issue[];
  limit: number;
};
export type Conflict = {
  path?: string;
  base?: string;
  current?: string;
  pending?: string;
};
export type Decision = {
  // 身份改变时清除所有局部阅读状态（页次、展开、焦点和筛选）。
  token: string;
  title: string;
  location: string;
  badge?: string;
  compact: boolean;
  hint: string;
  busy: boolean;
  issues?: readonly Issue[];
  conflict?: Conflict;
  scope?: { title: string; paths: readonly string[]; command?: string };
  actions: readonly WorkflowChoice[];
  quote(): void;
};
export type Adjustment = {
  text: string;
  sending: boolean;
  failed: boolean;
  change(text: string): void;
};

export const nativeWorkflow = typeof location !== "undefined" &&
  new URLSearchParams(location.search).get("legacy") !== "1";

export type WorkspaceCheck = {
  local: boolean;
  files: readonly string[];
  head?: { from: string | null; to: string | null } | null;
  active?: { path: string; loading: boolean; data: { diff: string | null; reason: string | null } | null } | null;
  toggle?(path: string): void;
  hide?(): void;
};
