// plan-core4-1228：额度有效期和计时器共用毫秒时钟。旧额度仍能提供尚未到期的重置时间。
import type {QuotaBucket} from "../../../../client/src/components/collaboration/model";
import type {Account} from "../../adapters/collabAccounts";
import type {Bucket} from "../../room-roles/Quotas";

export function updatedAt(row:Account){return row.quota_last_success_at||row.quota_updated_at||0;}
export function age(row:Account,now:number){
  const elapsed=now-updatedAt(row);
  if(!updatedAt(row)||elapsed<0)return "暂无更新时间";
  if(elapsed<60000)return "刚刚更新";
  if(elapsed<3600000)return "更新于 "+Math.floor(elapsed/60000)+" 分钟前";
  if(elapsed<86400000)return "更新于 "+Math.floor(elapsed/3600000)+" 小时前";
  return "更新于 "+Math.floor(elapsed/86400000)+" 天前";
}
export function quotaStale(row:Account,now:number){
  return row.quota_stale===true||!updatedAt(row)||updatedAt(row)>now||now-updatedAt(row)>=300000;
}
export function countdown(b:QuotaBucket,now:number){
  const t=b.reset_epoch?b.reset_epoch*(b.reset_epoch<1e12?1000:1):Date.parse(b.reset_at);
  if(!Number.isFinite(t)||t<=0)return "";
  const n=Math.ceil((t-now)/60000);
  if(n<=0)return "已到重置时间，待刷新";
  if(n<60)return n+" 分钟后重置";
  if(n<1440)return Math.floor(n/60)+" 小时"+(n%60?" "+n%60+" 分":"")+"后重置";
  const hours=Math.floor(n%1440/60);
  return Math.floor(n/1440)+" 天"+(hours?" "+hours+" 小时":"")+"后重置";
}
export function buckets(row:Account,now:number):Bucket[]{
  const main=new Set<string>();
  return (row.buckets??[]).map(b=>{
    const pct=Number.isFinite(b.remaining_pct)?Math.max(0,Math.min(100,Math.round(b.remaining_pct*10)/10)):null;
    const tone:Bucket["tone"]=pct==null?"ok":pct<=5?"danger":pct<=20?"warn":"ok";
    const core=["5h","weekly","7d","week","primary","secondary"].includes(b.window);
    const key=["weekly","7d","week","secondary"].includes(b.window)?"weekly":"5h";
    const perModel=!core||main.has(key)||row.provider==="codex"&&/^codex:.+:/.test(b.id);
    if(!perModel)main.add(key);
    const label=b.label||b.group||(key==="weekly"?"周限额":"5 小时限额");
    return {id:b.id,label,perModel,tone,pct,reset:countdown(b,now)};
  });
}
export function creditText(row:Account){
  const v=row.credits;
  if(!v)return "";
  if(v.unlimited===true)return "积分不限量";
  const n=v.balance??v.amount;
  if((typeof n==="string"&&n.trim()||typeof n==="number")&&Number.isFinite(Number(n))){
    return "可用余额 "+n+(typeof v.currency==="string"?" "+v.currency:"");
  }
  if(v.hasCredits===false||v.has_credits===false)return "无可用积分";
  if(v.hasCredits===true||v.has_credits===true)return "有可用积分";
  return "";
}
// plan-core4-1228：只读的旧快照没有刷新入口，刷新失败也不能沿用上次成功的状态角标。
export function quotaFeedback(row:Account,refreshable:boolean,failed=""){
  const reason=failed.trim()||row.error?.trim()||"";
  if(!refreshable&&reason&&row.quota_supported!==false){
    return {status:row.status==="unauthorized"?"未授权":"",error:"",
      snapshotNote:row.buckets?.length||row.credits?"此账号仅显示已保存的额度，无法在这里刷新。":"此账号没有可用的额度记录，也无法在这里刷新。"};
  }
  const error=refreshable?reason:"";
  return {status:accountStatus(row,error),error,snapshotNote:""};
}
function accountStatus(row:Account,error:string){
  if(row.quota_supported===false)return "API Key";
  if(row.status==="unauthorized")return "未授权";
  if(error||row.status==="error")return "刷新失败";
  if(row.status==="exhausted")return "耗尽";
  if(row.status==="low")return "偏低";
  if(row.status==="ok")return "正常";
  return "待更新";
}
