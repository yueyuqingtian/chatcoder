import type { GlobalSettingsOut } from "../../../client/src/api/client";
import type { CollabMode } from "../../../client/src/components/collaboration/model";

export const ROUND_STEPS = [0, 1, 2, 4, 6, 8, 10];
export const CHAR_STEPS = [2000, 4000, 8000, 16000, 32000];
export const TIMEOUT_STEPS = [300, 600, 900, 1800, 0];

export type Strategy="auto"|"parallel"|"discuss"|"orchestrated"|"relay";
export type MessageView="key"|"all"|"summary";
export const strategies=[["auto","自动协作"],["parallel","独立回答"],["discuss","共同讨论"],["orchestrated","分工执行"],["relay","顺序接力"]] as const;
export const views=[["key","关键消息"],["all","全部交流"],["summary","仅看结论"]] as const;
export type CollabCapabilities={contract_version:number;bounds:Record<string,[number,number]>;cli_picker:boolean;channels?:{chatcoder?:{project_read?:boolean}}};
export function parseLimit(raw:string,min:number,max:number){
  const text=raw.trim().normalize("NFKC").replaceAll("，",",");
  if(!/^(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)$/.test(text)||text.length>24)return;
  const value=Number(text.replaceAll(",",""));
  if(Number.isSafeInteger(value)&&value>=min&&value<=max)return value;
}
export interface CollabConfig {
  collab_default_strategy:Strategy;
  collab_default_team_id:string;
  collab_default_recipient:"lead"|"all";
  collab_allow_member_chat:boolean;
  collab_auto_summarize:boolean;
  collab_exchange_limit:number;
  collab_message_view:MessageView;
  collab_default_mode: CollabMode;
  collab_handoff_rounds: number;
  collab_handoff_max_chars: number;
  collab_handoff_include_tools: boolean;
  collab_system_prompt: string;
  collab_codex_sandbox: "read-only" | "workspace-write" | "danger-full-access";
  collab_codex_approval: "on-request" | "untrusted" | "never";
  collab_codex_path: string;
  collab_agy_mode: "auto" | "accept-edits" | "plan";
  collab_agy_skip_permissions: boolean;
  collab_agy_sandbox: boolean;
  collab_agy_path: string;
  collab_chatcoder_approval: "ask" | "auto" | "plan";
  collab_member_timeout_sec: number;
  collab_auto_expand_tools: boolean;
  collab_auto_expand_thinking: boolean;
  collab_show_context_bar: boolean;
}

export const DEFAULTS: CollabConfig = {
  collab_default_strategy:"auto",collab_default_team_id:"",collab_default_recipient:"all",
  collab_allow_member_chat:true,collab_auto_summarize:true,collab_exchange_limit:20,collab_message_view:"key",
  collab_default_mode: "relay",
  collab_handoff_rounds: 4,
  collab_handoff_max_chars: 8000,
  collab_handoff_include_tools: true,
  collab_system_prompt: "",
  collab_codex_sandbox: "workspace-write",
  collab_codex_approval: "on-request",
  collab_codex_path: "",
  collab_agy_mode: "auto",
  collab_agy_skip_permissions: false,
  collab_agy_sandbox: false,
  collab_agy_path: "",
  collab_chatcoder_approval: "ask",
  collab_member_timeout_sec: 900,
  collab_auto_expand_tools: false,
  collab_auto_expand_thinking: false,
  collab_show_context_bar: true,
};

export function pickConfig(g: GlobalSettingsOut): CollabConfig {
  return {
    collab_default_strategy:g.collab_default_strategy??g.collab_default_mode??"auto",
    collab_default_team_id:g.collab_default_team_id??"",
    collab_default_recipient:g.collab_default_recipient??"all",
    collab_allow_member_chat:g.collab_allow_member_chat??true,
    collab_auto_summarize:g.collab_auto_summarize??true,
    collab_exchange_limit:g.collab_exchange_limit??20,
    collab_message_view:g.collab_message_view??"key",
    collab_default_mode: g.collab_default_mode ?? DEFAULTS.collab_default_mode,
    collab_handoff_rounds: g.collab_handoff_rounds ?? DEFAULTS.collab_handoff_rounds,
    collab_handoff_max_chars: g.collab_handoff_max_chars ?? DEFAULTS.collab_handoff_max_chars,
    collab_handoff_include_tools: g.collab_handoff_include_tools ?? DEFAULTS.collab_handoff_include_tools,
    collab_system_prompt: g.collab_system_prompt ?? DEFAULTS.collab_system_prompt,
    collab_codex_sandbox: g.collab_codex_sandbox ?? DEFAULTS.collab_codex_sandbox,
    collab_codex_approval: g.collab_codex_approval ?? DEFAULTS.collab_codex_approval,
    collab_codex_path: g.collab_codex_path ?? DEFAULTS.collab_codex_path,
    collab_agy_mode: g.collab_agy_mode ?? DEFAULTS.collab_agy_mode,
    collab_agy_skip_permissions: g.collab_agy_skip_permissions ?? DEFAULTS.collab_agy_skip_permissions,
    collab_agy_sandbox: g.collab_agy_sandbox ?? DEFAULTS.collab_agy_sandbox,
    collab_agy_path: g.collab_agy_path ?? DEFAULTS.collab_agy_path,
    collab_chatcoder_approval: g.collab_chatcoder_approval ?? DEFAULTS.collab_chatcoder_approval,
    collab_member_timeout_sec: g.collab_member_timeout_sec ?? DEFAULTS.collab_member_timeout_sec,
    collab_auto_expand_tools: g.collab_auto_expand_tools ?? DEFAULTS.collab_auto_expand_tools,
    collab_auto_expand_thinking: g.collab_auto_expand_thinking ?? DEFAULTS.collab_auto_expand_thinking,
    collab_show_context_bar: g.collab_show_context_bar ?? DEFAULTS.collab_show_context_bar,
  };
}

export function nearestIndex(steps: number[], value: number): number {
  const exact = steps.indexOf(value);
  if (exact >= 0) return exact;
  let best = 0;
  let dist = Infinity;
  steps.forEach((s, i) => {
    if (s === 0 && value > 0) return;
    const d = Math.abs(s - value);
    if (d < dist) {
      dist = d;
      best = i;
    }
  });
  return best;
}

export function timeoutLabel(sec: number): string {
  if (sec <= 0) return "不限";
  return `${Math.round(sec / 60)} 分钟`;
}

