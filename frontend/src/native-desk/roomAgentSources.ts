import {collaborationHttp as http} from "../../../client/src/api/client";
import {agents,type Agent,type Source} from "../../../client/src/components/collaboration/model";

export function scanAgents(refresh=false,isolated=false,codex=false){
  return (async()=>{
    const base="/collaboration/agents/";
    const failed=(agent:Agent)=>({agent,installed:false,error:"暂时无法读取本机安装信息",path:"",models:[]} as Source);
    if(!isolated)return Promise.all(agents.map(async agent=>{
      try{return await http.get<Source>(base+agent+"?refresh="+refresh);}catch{return failed(agent);}
    }));
    const found=await Promise.all(agents.map(async agent=>{
      try{return await http.get<Source>(base+agent+(agent==="chatcoder"?"?refresh=false":"?installed_only=true&refresh=false"));}
      catch{return failed(agent);}
    }));
    // plan-core4-1228：打开时仅读安装信息与已有模型。点击重新扫描才刷新已配置的来源，不发起登录。
    const eligible=(s:Source)=>s.agent==="antigravity"||s.agent==="codex"&&codex;
    const resolve=refresh&&found.some(s=>s.installed&&eligible(s));
    return Promise.all(found.map(async src=>{
      if(!eligible(src))return src;
      try{
        const out=await http.get<Source>(base+src.agent+"?refresh="+!!(resolve&&src.installed));
        if(!out.installed)return src.installed?{...src,error:"已发现本机安装；当前未配置可用的协作 CLI"}:src;
        return {...out,installed:src.installed||out.installed};
      }catch{return {...src,error:src.installed?"已发现本机安装；模型清单读取失败":src.error};}
    }));
  })();
}
