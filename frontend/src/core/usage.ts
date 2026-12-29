/** 本地日历口径，避免用 UTC 切日和跨夏令时时差。 */
export type RangeMode="today"|"7"|"30"|"month"|"custom";
export type Criteria={days?:number;start?:string;end?:string;provider?:string};
export type UsageGroup={prompt:number;completion:number;reasoning:number;cached:number;total:number;calls:number};
export type Model=UsageGroup & {key:string;provider_name:string;display_name:string;model:string};
export type Perf={avg_first_token_ms:number|null;avg_speed:number|null;speed_calls:number};
type DatePoint={date:string;tokens:number};
export type Stats={
  providers?:string[];range?:{start:string;end:string};total:UsageGroup;by_model:Model[];
  daily:Array<DatePoint & {calls:number}>;daily_all:DatePoint[];
  hourly?:Array<{hour:number;tokens:number;calls:number}>;
  daily_by_model:Array<DatePoint & {key:string}>;hourly_by_model?:Array<{hour:number;tokens:number;key:string}>;
  peak_tokens:number;streak_current:number;streak_longest:number;perf?:Perf;
};
export type Item={
  id:number;time:string|null;provider:string;model:string;account:string;account_hint:string;
  prompt:number;completion:number;cached:number;reasoning:number;
  first_token_ms:number|null;gen_ms:number|null;estimated:boolean;est_ms:number|null;speed:number|null;
};
export type Records={total:number;page:number;pages:number;summary:Perf;items:Item[]};
export interface UsageHost {
  stats(filters:Criteria,signal:AbortSignal):Promise<Stats>;
  records(filters:Criteria & {page:number;page_size:number},signal:AbortSignal):Promise<Records>;
}
export const pad=(n:number)=>String(n).padStart(2,"0");
export const iso=(d:Date)=>d.getFullYear()+"-"+pad(d.getMonth()+1)+"-"+pad(d.getDate());
export const shift=(d:Date,n:number)=>new Date(d.getFullYear(),d.getMonth(),d.getDate()+n,12);
export function criteria(mode:RangeMode,provider:string,range:[number,number]|null,now=new Date()):Criteria|null {
  const extra=provider?{provider}:{};
  if(mode==="today"||mode==="7"||mode==="30")return {...extra,days:mode==="today"?1:Number(mode)};
  if(mode==="month")return {...extra,start:iso(new Date(now.getFullYear(),now.getMonth(),1)),end:iso(now)};
  if(!range || range[0]>range[1] || !range.every(n=>Number.isFinite(new Date(n).getTime())))return null;
  return {...extra,start:iso(new Date(range[0])),end:iso(new Date(range[1]))};
}
function dates(stats:Stats):string[] {
  if(!stats.range)return stats.daily.map(p=>p.date);
  const {start,end}=stats.range;
  const date=new Date(start+"T12:00:00");
  if(!Number.isFinite(date.getTime())||iso(date)!==start||end<start)return stats.daily.map(p=>p.date);
  const result:string[]=[];
  for(let i=0;i<3660;i++) {
    const key=iso(shift(date,i));
    if(key>end)break;
    result.push(key);
    if(key===end)return result;
  }
  // 非法日期或异常跨度仍保留后端提供的有值点，绝不对不可信时间区间无限展开。
  return stats.daily.map(p=>p.date);
}
export function trend(stats:Stats,now=new Date(),labels={other:"其他",all:"全部模型"}){
  const hourly=stats.hourly?.length===24;
  const today=stats.range?.end===iso(now);
  const keys=hourly?Array.from({length:24},(_,i)=>String(i)):dates(stats);
  const positions=new Map(keys.map((key,index)=>[key,index]));
  const top=stats.by_model.slice(0,5);
  const ranks=new Map(top.map((row,index)=>[row.key,index]));
  const groups=top.map(row=>({label:row.display_name,values:Array<number>(keys.length).fill(0)}));
  if(stats.by_model.length>5)groups.push({label:labels.other,values:Array<number>(keys.length).fill(0)});
  function add(key:string,bucket:string,n:number){
    const idx=positions.get(bucket);
    if(idx===undefined)return;
    const rank=ranks.get(key)??5;
    if(groups[rank])groups[rank].values[idx]+=n;
  }
  if(hourly)for(const p of stats.hourly_by_model??[])add(p.key,String(p.hour),p.tokens);
  else for(const p of stats.daily_by_model)add(p.key,p.date,p.tokens);
  const points=hourly?stats.hourly!.map(p=>[String(p.hour),p] as const):stats.daily.map(p=>[p.date,p] as const);
  const byKey=new Map<string,{tokens:number;calls:number}>(points);
  const tokens=keys.map(key=>byKey.get(key)?.tokens??0);
  if(!groups.length||!groups.some(row=>row.values.some(v=>v>0)))groups.splice(0,groups.length,{label:labels.all,values:tokens});
  const calls=keys.map(key=>byKey.get(key)?.calls??0);
  const length=hourly&&today?now.getHours()+1:keys.length;
  return {keys,hourly,today:today&&(hourly||keys.length===1),groups,tokens,calls,
    tokenSpark:tokens.slice(0,length),callSpark:calls.slice(0,length)};
}
export type UsageFailureKind = "busy" | "disabled" | "error";

/** 对齐 BE-USAGE-001：区分报表 503 过载忙态、停用/未注册不可用态与一般失败，三者均不得渲染成零统计。 */
export function classifyUsageError(error: unknown): UsageFailureKind {
  const status = error && typeof error === "object" && "status" in error && typeof (error as { status: unknown }).status === "number"
    ? (error as { status: number }).status
    : null;
  if (status === 503) return "busy";
  if (status === 404 || status === 501 || status === 410) return "disabled";
  return "error";
}

export function calendar(items:DatePoint[],mode:"daily"|"weekly"|"cum",now=new Date()){
  const byDate=new Map(items.map(p=>[p.date,p.tokens]));
  const start=shift(now,-364-now.getDay());
  const cells:Array<{date:string;tokens:number;week:number;day:number}>=[];
  let running=0;
  for(let i=0;i<=364+now.getDay();i++){
    const date=iso(shift(start,i)), day=i%7,week=Math.floor(i/7);
    const count=byDate.get(date)??0;
    running+=count;
    if(mode==="weekly" && day>0) cells.at(-1)!.tokens+=count;
    else cells.push({date,week,day,tokens:mode==="cum"?running:count});
  }
  return cells;
}
