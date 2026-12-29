import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import type {MessageView} from "../../core/collaboration";

export const tabs=[
  ["sources","接入与额度"],["teams","团队与角色"],["general","协作与交接"],["permissions","权限与展示"],
] as const;
export type SettingsTab=typeof tabs[number][0];
export const viewDetails:Record<MessageView,{icon:string;note:string}>={
  key:{icon:GLYPHS.eye,note:"显示主要发言、结论和交流摘要。"},
  all:{icon:GLYPHS.message,note:"在主对话中展开成员之间的交流。"},
  summary:{icon:GLYPHS.listChecks,note:"保留用户问题、结论和待确认事项。"},
};
export const groups=["ChatCoder","Codex","Antigravity"] as const;
export const permissions=[
  {group:"ChatCoder",key:"collab_chatcoder_approval",label:"协作权限",note:"内置成员执行任务时的审批规则。",options:[["ask","按需确认"],["auto","自动执行"],["plan","仅规划"]]},
  {group:"Codex",key:"collab_codex_sandbox",label:"沙盒范围",note:"限制成员可以读写的目录。",options:[["read-only","只读"],["workspace-write","工作区可写"],["danger-full-access","完全访问"]]},
  {group:"Codex",key:"collab_codex_approval",label:"命令审批",note:"确定何时需要你确认命令。",options:[["on-request","按需确认"],["untrusted","非安全命令"],["never","自动允许"]]},
  {group:"Antigravity",key:"collab_agy_mode",label:"执行模式",note:"选择仅规划或允许继续执行。",options:[["auto","自动"],["accept-edits","自动编辑"],["plan","仅规划"]]},
] as const;
export const toggles=[
  ["collab_agy_sandbox","限制终端操作","在沙盒内运行终端。"],
  ["collab_agy_skip_permissions","跳过权限询问","开启后不会逐次询问，请谨慎选择。"],
] as const;
export const recipients=[["all","全体成员"],["lead","仅负责人"]] as const;
export const displays=[
  ["collab_auto_expand_tools","执行中展开工具调用","实时展示工具记录，结束后仍可手动展开。","自动展开工具调用"],
  ["collab_auto_expand_thinking","执行中展开工作摘要","仅显示接入方提供的公开进度。","自动展开工作摘要"],
  ["collab_show_context_bar","显示上下文占用","在成员列表显示用量，便于判断何时需要交接。","显示实时上下文占用条"],
] as const;
