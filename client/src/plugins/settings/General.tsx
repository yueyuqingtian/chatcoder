/** 常规设置的窄桥：桌面能力按存在性注入，序列化写入可跨设置页切换。 */
import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { h } from "vue";
import { api } from "../../api/client";
import { useUiStore } from "../../store/ui";
import { useChatStore } from "../../store/chat";
import { useI18n } from "../../store/i18n";
import { isFontInstalled } from "../../utils/fontProbe";
import { normalizeQueueMessageMode } from "../../components/composer/queueDelivery";
import { FALLBACK_DEFAULT_SANITIZE_KEYWORDS } from "../../components/settings/ContextSanitizeSection";
import { DisplayExtension } from "../dsh/DisplayExtension";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { GeneralView } from "../../../../frontend/src/plugins/general";
import { serialWrites, type General, type GeneralHost, type Location } from "../../../../frontend/src/core/general";

const DEFAULT_TERMINAL_FONT="JetBrains Mono";
const writer=serialWrites(async patch=>{
  await api.setGlobalSettings(patch);
  const fresh:Partial<ReturnType<typeof useUiStore.getState>>={};
  if(patch.show_message_search!==undefined)fresh.showMessageSearch=patch.show_message_search;
  if(patch.terminal_font!==undefined)fresh.terminalFont=patch.terminal_font;
  if(patch.task_notify_mode!==undefined)fresh.taskNotifyMode=patch.task_notify_mode;
  if(Object.keys(fresh).length)useUiStore.setState(fresh);
});
let leaving:Promise<unknown>=Promise.resolve();

function downloads(): GeneralHost["downloads"] {
  const exec=window.chatcoderAPI?.browserAgentExec;
  const pick=window.chatcoderAPI?.selectDirectory;
  if(!exec)return undefined;
  const run=async(action:"get"|"set"|"open",dir?:string):Promise<Location>=>{
    const res=await exec(0,"downloadDir",dir===undefined?{action}:{action,dir});
    const data=res?.result as Location|undefined;
    if(!res?.ok||typeof data?.dir!=="string")throw Error("下载目录操作失败");
    return {dir:data.dir,custom:!!data.custom,fallback:!!data.fallback};
  };
  return {
    read:()=>run("get"),open:()=>run("open"),reset:()=>run("set",""),
    change:pick?async()=>{const dir=await pick();return dir?run("set",dir):undefined;}:undefined,
  };
}

function makeHost(extension:GeneralHost["extension"]): GeneralHost {
  return {
    extension,
    downloads:downloads(),
    async load(signal){
      const g=await api.getGlobalSettings(signal);
      const defaults = Array.isArray(g.default_context_sanitize_keywords) && g.default_context_sanitize_keywords.length > 0
        ? g.default_context_sanitize_keywords
        : FALLBACK_DEFAULT_SANITIZE_KEYWORDS;
      const form:General={
        terminal_shell: g.terminal_shell || "auto",
        terminal_font: g.terminal_font || DEFAULT_TERMINAL_FONT,
        http_proxy: g.http_proxy || "",
        enhanced_search: g.enhanced_search !== false,
        show_message_search: g.show_message_search === true,
        suggestion_enabled: g.suggestion_enabled === true,
        task_notify_mode: g.task_notify_mode === "always" || g.task_notify_mode === "off"
          ? g.task_notify_mode
          : "unfocused",
        queue_message_mode: normalizeQueueMessageMode(g.queue_message_mode),
        agent_retry_intervals: typeof g.agent_retry_intervals === "string" ? g.agent_retry_intervals : "10,20,30",
        // plan-278-1391: 压缩触发阈值（后端可能未返回，回退默认 0.90）
        auto_compact_threshold_ratio: typeof g.auto_compact_threshold_ratio === "number"
          ? g.auto_compact_threshold_ratio : 0.90,
        // plan-20261124-context-sanitize：上下文脱敏开关与当前词表
        context_sanitize_enabled: g.context_sanitize_enabled !== false,
        context_sanitize_keywords: Array.isArray(g.context_sanitize_keywords)
          ? g.context_sanitize_keywords
          : [...defaults],
        agent_tool_temperature: typeof g.agent_tool_temperature === "number" ? g.agent_tool_temperature : 0.3,
        agent_text_temperature: typeof g.agent_text_temperature === "number" ? g.agent_text_temperature : 0.7,
        agent_max_output_tokens: typeof g.agent_max_output_tokens === "number" ? g.agent_max_output_tokens : 0,
      };
      return {form,defaults,source:g.ripgrep_source??""};
    },
    canNotify:!!window.chatcoderAPI?.notifyTaskFinished,
    language:value=>useUiStore.getState().setLanguage(value,true),
    immediate:queueMessageMode=>useUiStore.setState({queueMessageMode}),
    error:()=>useChatStore.setState({error:"常规设置有改动未保存，请重试。"}),
    async shells(signal) {
      const result=await api.getTerminalOptions(signal);
      return (result.shells??[]).map(({value,label,available})=>({
        label:available?label:label+"（未安装）", value,disabled:!available,
      }));
    },
    fonts(selected) {
      const builtin=new Set([DEFAULT_TERMINAL_FONT,"Fira Code","Source Code Pro"]);
      return Array.from(new Set([...builtin,"Cascadia Code","Consolas",selected])).filter(Boolean).map(value=>{
        const disabled=!builtin.has(value)&&!isFontInstalled(value);
        return {value,disabled,label:value+(disabled?"（未安装）":builtin.has(value)?"（内置）":"")};
      });
    },
    save:writer.save,
    finish(done){leaving=Promise.all([leaving,done]).then(()=>undefined);},
    async after(){await leaving;await writer.after();},
  };
}

export default function GeneralPanel() {
  const [target, setTarget]=useState<HTMLElement|null>(null);
  const host=useMemo(()=>makeHost(setTarget),[]);
  const {t,language}=useI18n();
  const node=useMemo(()=>h(WorkbenchTheme,null,{default:()=>h(GeneralView,{host,t,language})}),[host,t,language]);
  return <>
    <NaiveHost node={node} />
    {target&&createPortal(<DisplayExtension />,target)}
  </>;
}
