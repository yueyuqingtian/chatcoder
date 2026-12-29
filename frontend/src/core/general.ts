/** 全局设置只传本页字段的变更，不把其他页、私有配置或默认值随操作整包回写。 */
export type QueueMode = "queue"|"immediate";
export type General = {
  terminal_shell:string; terminal_font:string; http_proxy:string;
  enhanced_search:boolean; show_message_search:boolean; suggestion_enabled:boolean;
  task_notify_mode:"always"|"unfocused"|"off"; queue_message_mode:QueueMode;
  agent_tool_temperature:number; agent_text_temperature:number; agent_max_output_tokens:number;
  agent_retry_intervals:string; auto_compact_threshold_ratio:number;
  context_sanitize_enabled:boolean; context_sanitize_keywords:string[];
};
export type Patch=Partial<Omit<General,"context_sanitize_keywords"> & {context_sanitize_keywords:string[]|null;language:"zh"|"en"}>;
export type Meta={form:General;source:string;defaults:string[]};
export type Choice={value:string;label:string;disabled?:boolean};
export type Location={dir:string;custom:boolean;fallback:boolean};
export interface GeneralHost {
  load(signal:AbortSignal):Promise<Meta>;
  save(patch:Patch):Promise<void>;
  after():Promise<void>;
  finish(done:Promise<boolean>):void;
  error():void;
  fonts(selected:string):Choice[];
  shells(signal:AbortSignal):Promise<Choice[]>;
  canNotify:boolean;
  language(value:"zh"|"en"):void;
  immediate(value:QueueMode):void;
  extension(element:HTMLElement):void;
  downloads?:{
    read():Promise<Location>;
    open():Promise<Location>;
    reset():Promise<Location>;
    change?():Promise<Location|undefined>;
  };
}

export function parseIntervals(text:string):string[] {
  return text.split(/[,，、；;\s]+/).filter(Boolean);
}
export function validInterval(items:string[]):boolean {
  return items.length<=20&&items.every(s=>/^\d+$/.test(s)&&Number(s)<=3600);
}
export function keywords(raw:string) {
  return raw.split(/[,，;；\r\n]+/).map(s=>s.replace(/\u200b/g,"").replace(/[ \t]+/g," ").trim()).filter(Boolean);
}
export function combine(list:string[], raw:string, editing:number|null) {
  const values=keywords(raw);
  if(!values.length||editing!==null&&values.length!==1)throw Error("请输入一个有效词。");
  if(values.some(s=>s.length>80))throw Error("每个词不能超过 80 个字符。");
  const next=list.slice();
  const seen=new Set(list.filter((_,i)=>i!==editing).map(x=>x.toLowerCase()));
  for(const item of values) {
    if (seen.has(item.toLowerCase())) {
      if(editing!==null)throw Error("列表中已有这个词。");
      continue;
    }
    seen.add(item.toLowerCase());
    if(editing!==null)next[editing]=item;
    else next.push(item);
  }
  if(next.length>200)throw Error("最多可设置 200 个词。");
  if(next.length===list.length&&editing===null)throw Error("列表中已有这些词。");
  return next;
}
export function patchOf(update:Partial<General>, defaults:string[]):Patch {
  const result:Patch={...update};
  if(typeof update.auto_compact_threshold_ratio==="number")result.auto_compact_threshold_ratio=Math.round(update.auto_compact_threshold_ratio*100)/100;
  const words=update.context_sanitize_keywords;
  if(words&&words.length===defaults.length&&words.every((x,i)=>x===defaults[i]))result.context_sanitize_keywords=null;
  return result;
}

/** 调用点在同一窗口共享队列，保证上一页最后一次提交先于重新进入页面读取。 */
export function serialWrites<T extends object=Patch>(store:(patch:T)=>Promise<void>){
  let tail=Promise.resolve();
  return {
    after:()=>tail,
    save(patch:T){
      const result=tail.then(()=>store(patch));
      tail=result.catch(()=>{ /* 调用方处理错误，队列继续可用 */ });
      return result;
    },
  };
}
export function autosave<T extends object=Patch>(
  save:(patch:T)=>Promise<void>,
  notify:(state:"pending"|"saved"|"error")=>void,
  delay=300,
) {
  let pending:T|undefined, timer:ReturnType<typeof setTimeout>|undefined;
  let running:Promise<boolean>|undefined;
  let blocked=false;
  const clear=()=>{if(timer)clearTimeout(timer);timer=undefined;};
  const drain=async()=>{
    while(pending){
      const current=pending;
      pending=undefined;
      try {await save(current);}
      catch {
        blocked=true;
        clear();
        pending=Object.assign({},current,pending);
        notify("error");
        return false;
      }
    }
    clear();
    notify("saved");
    return true;
  };
  const flush=()=>{
    clear();
    if(!running&&!pending)return Promise.resolve(true);
    if(blocked){blocked=false;notify("pending");}
    if(!running)running=drain().finally(()=>{running=undefined;});
    return running;
  };
  return {
    edit(update:T) {
      pending=Object.assign({},pending,update);
      if(blocked)return;
      notify("pending");
      clear();
      timer=setTimeout(()=>{timer=undefined;void flush();},delay);
    },
    discard(key:keyof T){
      if(!pending||!(key in pending))return;
      delete pending[key];
      if(!Object.keys(pending).length){
        pending=undefined;
        clear();
        if(!running){blocked=false;notify("saved");}
      }
    },
    get dirty(){return !!pending||!!running;},
    flush,
    close(){clear();return blocked?Promise.resolve(false):flush();},
  };
}
