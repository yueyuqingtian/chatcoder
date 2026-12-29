import {computed,onMounted,onBeforeUnmount,ref,shallowRef,useTemplateRef} from "vue";
import {autosave,patchOf,type General,type Choice,type GeneralHost,type Location,type Meta} from "../../core/general";
const fallbackShells=[
  ["auto","自动（按平台默认）"],["pwsh","PowerShell 7"],["powershell","Windows PowerShell"],
  ["cmd","命令提示符"],["git-bash","Git Bash"],
].map(([value,label])=>({value,label}));
const outputOptions=[
  [0,"模型默认"],[8192,"8K"],[16384,"16K"],[32768,"32K"],[64000,"64K"],[128000,"128K"],
].map(([value,label])=>({value:String(value),label:String(label)}));
const sourceText:Record<string,string>={
  path:"使用这台电脑上安装的 ripgrep 在整个项目中搜索文本。",
  bundled:"使用内置的 ripgrep 在整个项目中搜索文本。",
  none:"当前使用逐行搜索。安装 ripgrep 后，重启即可启用加速。",
};
function options(selected:string,items:Choice[]){
  return items.some(item=>item.value===selected)?items:items.concat({value:selected,label:"自定义（"+selected+"）"});
}

export function useGeneral(props:{host:GeneralHost;t:(key:string)=>string;language:"zh"|"en"}){
  const host=props.host;
  const meta=shallowRef<Meta>();
  const config=shallowRef<General>();
  const failed=ref(false);
  const status=ref<"pending"|"saved"|"error"|"">("");
  // plan-20261217-continued：设置加载和重试都不能换掉宿主的扩展挂载点。
  const extension=useTemplateRef<HTMLElement>("extension");
  const shells=shallowRef<Choice[]>(fallbackShells);
  const fonts=shallowRef<Choice[]>([]);
  const downloads=host.downloads;
  const location=shallowRef<Location>();
  const changing=ref(false),directoryFailure=ref(false);
  const lifetime=new AbortController();
  const signal=lifetime.signal;
  const writer=autosave(host.save,next=>{if(!signal.aborted)status.value=next;});
  async function load(){
    failed.value=false;
    try{
      await host.after();
      if(signal.aborted)return;
      const next=await host.load(signal);
      if(signal.aborted)return;
      fonts.value=host.fonts(next.form.terminal_font);
      meta.value=next;
      config.value=next.form;
    }catch{if(!signal.aborted)failed.value=true;}
  }
  function update(change:Partial<General>) {
    if(!config.value||!meta.value||signal.aborted)return;
    config.value={...config.value,...change};
    writer.edit(patchOf(change,meta.value.defaults));
    if(change.queue_message_mode)host.immediate(change.queue_message_mode);
  }
  async function directory(action:()=>Promise<Location|undefined>){
    if(changing.value||signal.aborted)return;
    changing.value=true;directoryFailure.value=false;
    try{
      const result=await action();
      if(result&&!signal.aborted)location.value=result;
    }catch{if(!signal.aborted)directoryFailure.value=true;}
    finally{if(!signal.aborted)changing.value=false;}
  }
  onMounted(()=>{
    if(extension.value)host.extension(extension.value);
    void load();
    void host.shells(signal).then(v=>{if(!signal.aborted&&v.length)shells.value=v;}).catch(()=>{});
    if(downloads)void directory(downloads.read);
  });
  onBeforeUnmount(()=>{
    lifetime.abort();
    if(writer.dirty){
      const done=writer.close();
      host.finish(done);
      void done.then(ok=>{if(!ok)host.error();});
    }
  });
  const t=(k:string)=>props.t("gp."+k);
  const missing=computed(()=>shells.value.some(s=>s.disabled&&s.value===config.value?.terminal_shell));
  const route=computed(()=>{
    const current=location.value;
    return current?current.dir+(current.custom?"":t("download_dir_default_tag"))+(current.fallback?t("download_dir_fallback"):""):"…";
  });
  function language(value:"zh"|"en"){host.language(value);writer.edit({language:value});}
  const en=computed(()=>props.language==="en");
  return {failed,load,config,meta,status,writer,downloads,location,route,directory,directoryFailure,changing,language,en,
    t,update,missing,shells,fonts,sourceText,outputOptions,options};
}
