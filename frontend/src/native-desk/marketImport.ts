import {computed,ref} from "vue";
import {api,type MarketKind} from "../../../client/src/api/client";
import {readConnectors} from "../core/connectorImport";
import type {ImportForm} from "../market/contract";

export function useMarketImport(done:()=>void,notify:(message:string)=>void){
  const which=ref<MarketKind>(),busy=ref(false),pending=ref(false),message=ref<string|null>(null);
  const path=ref(""),url=ref(""),source=ref(""),mode=ref<"copy"|"link">("link");
  function show(next?:MarketKind){
    if(busy.value)return;
    pending.value=false;message.value=null;path.value=url.value=source.value="";mode.value="link";
    which.value=next;
  }
  async function pick(){
    if(busy.value)return;
    busy.value=true;
    try{
      const value=await api.pickDirectory(path.value.trim()||undefined);
      if(value.path){path.value=value.path;url.value="";}
      else if(value.unsupported)notify("当前环境不支持目录选择，可以直接填写路径。");
    }catch{notify("未能打开目录选择器，可以直接填写路径。");}
    finally{busy.value=false;}
  }
  async function receipts(rows:Parameters<typeof api.createMcpServer>[0][]){
    let count=0;
    try{
      for(const row of rows){
        const saved=await api.createMcpServer({...row,is_active:false});
        if(!Number.isSafeInteger(saved?.id)||saved.id<=0||saved.name!==row.name||saved.is_active!==false)throw Error();
        count++;
      }
    }catch{
      pending.value=true;message.value="已确认导入 "+count+" 项；第 "+(count+1)+" 项结果未确认，请到「已安装」核对。";
      return false;
    }
    notify(count?"已导入 "+count+" 个连接器，均未启用。":"没有新连接器。");
    return true;
  }
  async function connectors(scan:boolean){
    if(scan){
      const candidates=await api.scanMcpServers(),present=new Set((await api.serverInventory(new AbortController().signal)).map(x=>x.name));
      const rows=candidates.filter(c=>{if(present.has(c.name))return false;present.add(c.name);return true;})
        .map(c=>({name:c.name,transport:c.transport,command:c.command||undefined,args:c.args,env:c.env||undefined,url:c.url||undefined,is_active:false}));
      return receipts(rows);
    }
    const check=readConnectors(source.value);
    if(!check.ok){message.value=check.error;return false;}
    return receipts(check.rows);
  }
  async function submit(scan=false){
    const type=which.value,git=url.value.trim(),dir=path.value.trim();
    if(!type||busy.value||pending.value)return;
    if(type!=="connector"&&!scan&&dir&&git){notify("请仅填写目录或 Git 地址。");return;}
    busy.value=true;message.value=null;
    let success=false;
    try{
      if(type==="connector"){
        if(!await connectors(scan))return;
      }else if(type==="plugin"){
        const receipt=git?await api.pluginInstallGit(git):await api.pluginInstallDir(dir);
        if(!receipt.ok||!receipt.name)throw Error();
        notify("已安装「"+receipt.name+"」。");
      }else if(scan){
        await api.scanSkills();notify("本机技能目录已重新扫描。");
      }else if(git){
        const repo=await api.createSkillRepo({url:git});
        if(!repo.id||!repo.name)throw Error();
        notify("已添加技能仓库，可在已安装页同步。");
      }else{
        const result=await api.importLocalSkill({path:dir,mode:mode.value});
        if(!result.ok||!Number.isFinite(result.count))throw Error();
        notify("导入技能 "+result.count+" 项。");
      }
      success=true;
    }catch{notify("操作结果未确认，请先到「已安装」核对。");}
    finally{busy.value=false;}
    if(success){show();done();}
  }
  const form=computed<ImportForm|undefined>(()=>{
    const type=which.value;
    if(!type)return;
    const common={loading:busy.value,scan:()=>void submit(true),cancel:()=>show(),submit:()=>void submit()};
    return type==="connector"?{...common,which:type,pending:pending.value,json:source.value,error:message.value,
      edit:v=>{source.value=v;if(!pending.value)message.value=null;}}:
      {...common,which:type,path:path.value,url:url.value,mode:mode.value,setPath:v=>{path.value=v;if(v.trim())url.value="";},setUrl:v=>{url.value=v;if(v.trim())path.value="";},
        setMode:v=>mode.value=v,pick};
  });
  return {show,form};
}
