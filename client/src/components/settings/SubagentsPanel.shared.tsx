import { type SubagentExecutionMode, type SubagentProfileDetail, type SubagentProfileInput } from "../../api/client";

type DelegationTarget = "team" | "main";

type PromptView = "edit" | "default" | "standard" | "ta3";

type PromptTab = "edit" | "default" | "preview";

type PreviewFormat = "standard" | "ta3";

type DialogKind = "create" | "reset" | "delete" | "resetPrompt" | null;

const MODE_OPTIONS: Array<{ value: SubagentExecutionMode; label: string }> = [
  { value: "readonly", label: "只读" },
  { value: "agent", label: "智能体" },
];

const CREATE_MODE_OPTIONS: Array<{ value: SubagentExecutionMode; label: string }> = [
  { value: "readonly", label: "只读模式" },
  { value: "agent", label: "智能体模式" },
];

const DELEGATION_OPTIONS: Array<{ value: DelegationTarget; label: string }> = [
  { value: "team", label: "团队成员" },
  { value: "main", label: "主代理负责" },
];

const PROMPT_TABS: Array<{ value: PromptTab; label: string }> = [
  { value: "edit", label: "编辑" },
  { value: "default", label: "默认模板" },
  { value: "preview", label: "运行预览" },
];

const PREVIEW_FORMATS: Array<{ value: PreviewFormat; label: string }> = [
  { value: "standard", label: "通用模型" },
  { value: "ta3", label: "TA3" },
];

import { EFFORT_LABELS, INHERITED_EFFORTS } from "./subagentEfforts";

type Pending = {
  saved: SubagentProfileDetail;
  draft: SubagentProfileInput;
  timer?: ReturnType<typeof setTimeout>;
  sending?: SubagentProfileInput;
  saving?: Promise<void>;
  error?: string;
};

function modeName(mode: SubagentExecutionMode) {
  return mode === "readonly" ? "只读" : "智能体";
}

function clampConcurrency(raw: number) {
  return Math.max(1, Math.min(30, Math.round(raw)));
}

export {
    CREATE_MODE_OPTIONS, DELEGATION_OPTIONS, EFFORT_LABELS, INHERITED_EFFORTS, MODE_OPTIONS, PREVIEW_FORMATS,
    PROMPT_TABS, clampConcurrency, modeName,
  };
export type { DelegationTarget, DialogKind, Pending, PreviewFormat, PromptTab, PromptView };
