import {RuleNotSent,type Patch,type RuleConfig,type RuleHost} from "../../core/rules";
import {baseForFetch,toApiError} from "../../../../client/src/api/client.transport";

// plan-20261217-kernel：仅接受当前项目与已提交字段的回执。HTTP 成功不代表写入了本次修改。
function pathKey(path:string){
  const win=/^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(path);
  if(!win)return path.replace(/\/+$/,"")||"/";
  return path.replace(/\\/g,"/").replace(/\/+$/,"").replace(/^[a-z]:/i,m=>m.toUpperCase());
}
export function checkedRuleConfig(cfg:RuleConfig,project?:string,patch?:Patch):RuleConfig{
  if(!cfg||typeof cfg.global_rules!=="string"||typeof cfg.workdir_rules!=="string"||!Array.isArray(cfg.sources)||
    cfg.sources.some(s=>!s||typeof s.source!=="string"||!s.source||typeof s.label!=="string"||typeof s.enabled!=="boolean")||
    new Set(cfg.sources.map(s=>s.source)).size!==cfg.sources.length||
    (project&&(typeof cfg.project_path!=="string"||pathKey(cfg.project_path)!==pathKey(project))))throw Error("规则归属未确认");
  if(patch){
    for(const key of ["global_rules","workdir_rules"] as const)
      if(patch[key]!==undefined&&cfg[key]!==patch[key])throw Error("规则文本未确认");
    if(patch.enabled_sources){
      const actual=new Set(cfg.sources.filter(s=>s.enabled).map(s=>s.source));
      if(actual.size!==patch.enabled_sources.length||!patch.enabled_sources.every(id=>actual.has(id)))throw Error("来源状态未确认");
    }
  }
  return cfg;
}

/** Same rule PUT contract; unlike a generic write, a replaced owner can veto at the actual send. */
export function ruleSave(
  base:()=>Promise<string> = baseForFetch,
  send:typeof fetch = (input,init)=>fetch(input,init),
):RuleHost["save"] {
  return async (patch,beforeSend) => {
    const url=(await base())+"/settings/ai-rules";
    const init:RequestInit={method:"PUT",headers:{"Content-Type":"application/json"},
      body:JSON.stringify(patch),signal:AbortSignal.timeout(10_000)};
    if (beforeSend) {
      let current=false;
      try {current=beforeSend()===true;} catch {/* fail closed for an unavailable roster */}
      if (!current) throw new RuleNotSent();
    }
    const response=await send(url,init);
    if (!response.ok) throw toApiError(response,await response.text());
    return response.json() as Promise<RuleConfig>;
  };
}
