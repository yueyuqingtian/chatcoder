/** 工作流侧栏只拿声明式文案、分页资料、受控回调。工作流的提交和模板目录由主机持有。 */
export type DraftNotice={
  text:string; detail?:string; tone?:"error"|"loading"|"plain";
  action?:{label:string;run():void};
};
export type DraftPreset={
  key:string; name:string; description:string; label:string; enabled:boolean;
};
export type DraftCatalog={
  items:readonly DraftPreset[];
  loading:boolean; error:string; busyKey:string|null;
  retry():void; choose(key:string):void;
};
export type DraftFields={
  name:string; note:string; busy:boolean; error:string;
  rename(name:string):void; describe(note:string):void;
};

export function draftIssue(name:string,note:string) {
  if(!name.trim())return "请填写模板名称";
  if(Array.from(name.trim()).length>80)return "名称最多可输入 80 字";
  if(Array.from(note.trim()).length>300)return "说明最多可输入 300 字";
  return "";
}

const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const key=(v:unknown)=>typeof v==="string"&&!!v.trim();
const positive=(v:unknown)=>typeof v==="number"&&Number.isSafeInteger(v)&&v>0;

/** 明确写回对象和目标。遇到不确定回执保留输入，绝不在后台重发。 */
export function acceptsSavedTemplate(value:unknown,name:string,note:string) {
  return record(value)&&key(value.key)&&value.source==="user"&&value.name===name.trim()&&
    (value.description??"")===note.trim()&&record(value.plan);
}
export function acceptsDraft(value:unknown,sid:number):boolean {
  if(!record(value)||!record(value.run)||!positive(value.run.id)||value.run.session_id!==sid||
    value.run.kind!=="program"||!key(value.run.status)||!Array.isArray(value.flows))return false;
  const id=value.run.id;
  return value.flows.every(flow=>record(flow)&&record(flow.run)&&positive(flow.run.id)&&
    flow.run.session_id===sid&&flow.run.parent_run_id===id&&
    Array.isArray(flow.nodes)&&flow.nodes.every(n=>record(n)&&positive(n.id)&&key(n.key)));
}
