import type { AttachmentInfo } from "../../api/client";
import type { Agent, AttachedFileRef, SessionRefItem } from "./model";

export type ExtensionChoice = {
  kind: "skill" | "mcp";
  name: string;
  label: string;
  agents: Agent[];
};
export type ExtensionOption = ExtensionChoice & { hint: string };
export type SharedResources = {
  attachments: AttachmentInfo[];
  extensions: ExtensionChoice[];
  project_refs: AttachedFileRef[];
  session_refs?: SessionRefItem[];
};
export type ResourceDraft = Omit<SharedResources, "project_refs"> & {
  session_refs: SessionRefItem[];
  pending: number;
  failures: string[];
};
export const EMPTY_RESOURCES: ResourceDraft = {
  attachments: [],
  extensions: [],
  session_refs: [],
  pending: 0,
  failures: [],
};

export function resourcePayload(value?: SharedResources | null) {
  if (!value) return {};
  const { attachments, extensions, project_refs, session_refs = [] } = value;
  // 浏览器绝对路径可能是别台电脑上的路径。只给执行端文件编号和名字，路径以服务器目录为准。
  return {
    ...(attachments.length && { attachments: attachments.map(({ file_id, filename }) => ({ file_id, filename })) }),
    ...(extensions.length && { extensions: extensions.map(({ kind, name, agents }) => ({ kind, name, agents })) }),
    ...(project_refs.length && { project_paths: project_refs.map(({ path }) => path) }),
    ...(session_refs.length && {
      session_refs: session_refs.map(({ kind, id, title }) => ({ kind, id, title })),
    }),
  };
}

export function replayRecipients(original: Agent[], available: Agent[]): Agent[] | null {
  // 重新填入时保留当时的接收顺序；一旦成员缺失，不得回退成全员或者目前唯一成员。
  return original.length && original.every((a) => available.includes(a)) ? original : null;
}

export function resourcesFor(value: SharedResources | null | undefined, agent?: Agent) {
  if (!value || !agent) return value;
  // 单独重试或编辑某个成员的回合，不能把原来只给其他人的扩展顺带转发。
  return {
    ...value,
    extensions: value.extensions.filter((ext) => ext.agents.includes(agent)).map((ext) => ({ ...ext, agents: [agent] })),
  };
}

export function resourceIssue(draft: ResourceDraft, targets: Agent[], refs: AttachedFileRef[]) {
  if (draft.pending) return "正在准备附件";
  if (draft.failures.length) return "请先处理上传失败的附件，或移除失败项后继续";
  if (draft.attachments.length > 64 || refs.length > 64) return "每轮最多添加 64 个附件和 64 个项目引用";
  if ((draft.session_refs?.length ?? 0) > 8) return "每轮最多引用 8 个其他会话";
  if (draft.extensions.some((ext) => ext.agents.some((a) => !targets.includes(a)))) {
    return "接收成员有变化，请移除或重新选择不匹配的扩展";
  }
  return "";
}

export function extensionKey(item: ExtensionChoice) {
  return item.kind + ":" + item.name;
}

export function toggleRecipient(items: ExtensionChoice[], option: ExtensionOption, agent: Agent): ExtensionChoice[] {
  const chosen = items.find((item) => extensionKey(option) === extensionKey(item));
  const previous = chosen?.agents ?? [];
  const next = previous.includes(agent) ? previous.filter((a) => a !== agent) : [...previous, agent];
  if (!chosen) {
    if (!option.agents.includes(agent)) return items;
    return [...items, { kind: option.kind, name: option.name, label: option.label, agents: next }];
  }
  if (!previous.includes(agent) && !option.agents.includes(agent)) return items;
  return next.length ? items.map((ext) => ext === chosen ? { ...ext, agents: next } : ext)
    : items.filter((ext) => ext !== chosen);
}
