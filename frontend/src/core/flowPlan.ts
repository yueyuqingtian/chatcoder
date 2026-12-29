/** 模板原始对象只在打开时复制一次，编辑用 Vue 响应式代理；只在明确保存时组装快照。 */
export type PlanNode={
  key:string;kind:string;title?:string;task?:string;role?:string|null;inputs?:string[];
  commands?:string[];write_scope?:string[];acceptance?:string[];rework_to?:string|null;
  max_rework?:number|null;question?:string|null;
};
export type Flow={key:string;title?:string;depends_on?:string[];nodes:PlanNode[]};
export type Plan={flows:Flow[];[field:string]:unknown};
export type Issue={code:string;path:string;message:string;suggestion?:string|null};
export type Role={name:string;display_name:string;execution_mode:string;builtin:boolean;is_active:boolean};
export type DraftUpdate={name:string;description:string;plan:Plan};
export type DraftCurrent=()=>boolean;
export type DraftResult=
  | {kind:"verified"|"inactive"|"unknown"|"unreadable"|"mismatch"}
  | {kind:"invalid";issues:Issue[]};
export type DraftHost={
  begin():DraftCurrent;
  roles():Promise<Role[]>;
  commit(key:string,value:DraftUpdate,current:DraftCurrent,signal:AbortSignal):Promise<DraftResult>;
  verify(key:string,value:DraftUpdate,current:DraftCurrent,signal:AbortSignal):Promise<DraftResult>;
};

function record(value:unknown):value is Record<string,unknown>{
  return value!==null&&typeof value==="object"&&!Array.isArray(value);
}

/** Compare the complete wire JSON. Only object-key order may differ. */
function sameJson(left:unknown,right:unknown):boolean{
  const todo:[unknown,unknown][]=[[left,right]];
  while(todo.length){
    const [a,b]=todo.pop()!;
    // JSON.parse cannot distinguish different integers beyond this wire precision.
    if(typeof a==="number"&&(!Number.isFinite(a)||(Number.isInteger(a)&&!Number.isSafeInteger(a))))return false;
    if(Object.is(a,b))continue;
    if(Array.isArray(a)){
      if(!Array.isArray(b)||b.length!==a.length)return false;
      for(let i=0;i<a.length;i++)todo.push([a[i],b[i]]);
    }else if(record(a)&&record(b)){
      const fields=Object.keys(a);
      if(fields.length!==Object.keys(b).length)return false;
      for(const field of fields){
        if(!Object.hasOwn(b,field))return false;
        todo.push([a[field],b[field]]);
      }
    }else return false;
  }
  return true;
}

export function matchesSavedDraft(list:unknown,key:string,expected:DraftUpdate):boolean{
  if(!key||!Array.isArray(list)||!list.every(row=>record(row)&&Object.hasOwn(row,"key")&&
      typeof row.key==="string"&&row.key.length>0&&Object.hasOwn(row,"source")&&
      (row.source==="user"||row.source==="preset")))return false;
  const keyed=list.filter(row=>record(row)&&Object.hasOwn(row,"key")&&row.key===key);
  if(keyed.length!==1)return false;
  const [row]=keyed;
  return Object.hasOwn(row,"source")&&row.source==="user"&&typeof row.enabled==="boolean"&&
    Object.hasOwn(row,"name")&&row.name===expected.name&&
    Object.hasOwn(row,"description")&&row.description===expected.description&&
    Object.hasOwn(row,"plan")&&record(row.plan)&&sameJson(row.plan,expected.plan);
}

type DraftPort={
  write(key:string,value:DraftUpdate,current:DraftCurrent):Promise<"sent"|"not_sent"|Issue[]>;
  read(current:DraftCurrent,signal:AbortSignal):Promise<unknown>;
};

export function draftPersistence(port:DraftPort):Pick<DraftHost,"commit"|"verify">{
  async function verify(key:string,value:DraftUpdate,current:DraftCurrent,signal:AbortSignal):Promise<DraftResult>{
    const active=()=>!signal.aborted&&current();
    if(!active())return {kind:"inactive"};
    try{
      const list=await port.read(active,signal);
      if(!active())return {kind:"inactive"};
      if(!Array.isArray(list))return {kind:"unreadable"};
      return {kind:matchesSavedDraft(list,key,value)?"verified":"mismatch"};
    }catch{
      return {kind:active()?"unreadable":"inactive"};
    }
  }
  return {
    verify,
    async commit(key,value,current,signal){
      const active=()=>!signal.aborted&&current();
      if(!key||!active())return {kind:"inactive"};
      try{
        const result=await port.write(key,value,active);
        if(!active()||result==="not_sent")return {kind:"inactive"};
        if(result!=="sent")return {kind:"invalid",issues:result};
      }catch{
        // A timeout, conflict or malformed PATCH response is not proof that no write happened.
        return {kind:active()?"unknown":"inactive"};
      }
      return verify(key,value,current,signal);
    },
  };
}

export const kinds=["explore","execute","review","check"] as const;
export const labels:Record<string,string>={
  explore:"探索",execute:"实现",review:"评估",check:"检查",gate:"决定",merge:"合并",integrate:"并入主工作区",
};
export const builtin=[
  {value:"explorer",label:"探索代理（只读）"},{value:"implementer",label:"实现代理"},
  {value:"reviewer",label:"评估代理（只读）"},{value:"general",label:"通用代理"},
];

export function roleChoices(list:Role[],kind:string,current:string|null|undefined){
  const active=list.filter(p=>(p.builtin||p.is_active)&&p.execution_mode===(kind==="execute"?"agent":"readonly"));
  const options=builtin.slice();
  const seen=new Set(options.map(v=>v.value));
  for(const p of active)if(!seen.has(p.name)){seen.add(p.name);options.push({value:p.name,label:p.display_name});}
  const role=kind==="review"?builtin[2]:kind==="execute"?builtin[1]:builtin[0];
  const result=[{value:"",label:"默认（"+role.label+"）"},...options];
  return current&&!seen.has(current)?[...result,{value:current,label:current+"（原角色）",disabled:true}]:result;
}

function array(items:unknown){return items==null||Array.isArray(items)&&items.every(s=>typeof s==="string");}
export function draftOf(input:Record<string,unknown>):Plan|null{
  const draft=JSON.parse(JSON.stringify(input)) as Plan;
  if(!Array.isArray(draft?.flows))return null;
  for(const flow of draft.flows){
    if(!flow?.key||typeof flow.key!=="string"||!Array.isArray(flow.nodes)||!array(flow.depends_on))return null;
    for(const node of flow.nodes){
      if(!node?.key||!node.kind||typeof node.key!=="string"||typeof node.kind!=="string"||
        ![node.commands,node.inputs,node.write_scope,node.acceptance].every(array))return null;
    }
  }
  return draft;
}
export function clean(draft:Plan):Plan{
  const lines=(items?:string[])=>(items??[]).map(s=>s.trim()).filter(Boolean);
  return {...draft,flows:draft.flows.map(flow=>({...flow,nodes:flow.nodes.map(node=>({
    ...node,inputs:lines(node.inputs),write_scope:lines(node.write_scope),
    commands:lines(node.commands),acceptance:lines(node.acceptance),
  }))}))};
}
export function toggle(items:string[]|undefined,key:string){
  const list=items??[];
  return list.includes(key)?list.filter(v=>v!==key):[...list,key];
}
export function addStep(nodes:PlanNode[],after:number,kind:typeof kinds[number]){
  const at=Math.max(0,Math.min(after+1,nodes.length));
  const names=new Set(nodes.map(n=>n.title)),keys=new Set(nodes.map(n=>n.key));
  const base=labels[kind];
  let i=1,title=base;
  while(keys.has("step-"+i))i++;
  for(let n=2;names.has(title);n++)title=base+" "+n;
  const origin=nodes.slice(0,at).reverse().find(n=>n.kind==="execute");
  nodes.splice(at,0,{key:"step-"+i,kind,title,task:"",role:null,commands:[],write_scope:[],acceptance:[],
    inputs:at?[nodes[at-1].key]:[],rework_to:kind==="review"?origin?.key??null:null,
    max_rework:kind==="review"?2:null,question:null});
  return at;
}
export function addFlow(flows:Flow[]){
  const keys=new Set(flows.map(f=>f.key)),names=new Set(flows.map(f=>f.title||f.key));
  let number=flows.length+1;
  while(keys.has("flow-"+number)||names.has("子工作流 "+number))number++;
  const flow:Flow={key:"flow-"+number,title:"子工作流 "+number,depends_on:[],nodes:[]};
  addStep(flow.nodes,-1,"explore");
  flow.nodes[0].key="explore";
  return flows.push(flow)-1;
}
export function dropStep(nodes:PlanNode[],index:number){
  if(nodes.length<=1||!nodes[index])return false;
  const [{key}]=nodes.splice(index,1);
  for(const item of nodes){
    if(item.inputs?.includes(key))item.inputs=item.inputs.filter(v=>v!==key);
    if(item.rework_to===key)item.rework_to=null;
  }
  return true;
}
export function dropFlow(flows:Flow[],index:number){
  if(flows.length<=1||!flows[index])return false;
  const [{key}]=flows.splice(index,1);
  for(const item of flows)if(item.depends_on?.includes(key))item.depends_on=item.depends_on.filter(v=>v!==key);
  return true;
}
export function locate(path:string){
  const match=/flows\[(\d+)\]\.nodes\[(\d+)\](?:\.(\w+))?/.exec(path);
  return match?{f:Number(match[1]),n:Number(match[2]),field:match[3]||""}:undefined;
}
