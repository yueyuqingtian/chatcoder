import {ref,computed,nextTick,shallowRef,onBeforeUnmount} from "vue";
import {confirmDialog} from "../design/confirmStore";
import {api,type MicroAppOut} from "../../../client/src/api/client";
import {communityBridgeAvailable} from "../../../client/src/api/community";
import {openMicroAppWindow,microAppWindowAvailable} from "../../../client/src/utils/microappWindowCore";
import {microLookup,microRows,type MicroAppRow,type MicroShelf} from "../market/microCatalog";
import type {NativeScope} from "../native/scope";
import {getMicroAppsExtPort} from "../ports/hostPort";
import {publishDialog} from "./publication";

export async function externalList(){
  const ext=getMicroAppsExtPort();
  if(!ext.canList)return [];
  const reply=await ext.list();
  if(!reply.ok||!Array.isArray(reply.apps))throw Error();
  return reply.apps.map(({id,name,version,description,dir,valid,problems,state})=>({
    id,name,version,description,dir,valid,problems:Array.isArray(problems)?problems:[],state,
  }));
}
export async function openExternalApp(appId:string,sessionId:number|null,notify:(msg:string)=>void){
  const ext=getMicroAppsExtPort();
  if(!microAppWindowAvailable()||!ext.canStatus){notify("请在桌面端打开微应用。");return;}
  const result=await ext.status(appId),item=result.status;
  if(!result.ok||!item?.valid||item.id!==appId){notify("微应用不可用，请检查清单。");return;}
  let url=item.state==="running"?item.url:"";
  if(!url){
    if(!(await confirmDialog({message:"启动本机微应用「"+(item.name||item.id)+"」？这可能执行它的本地程序。"})))return;
    const start=await ext.start(item.id);
    if(!start?.ok||!start.url)throw Error();
    url=start.url;
  }
  await openMicroAppWindow({appId:item.id,name:item.name,version:item.version,sessionId,externalUrl:url},notify);
}
function installed(list:MicroAppOut[],appId:string,version:string){
  return list.some(r=>r.appId===appId&&(r.version===version||r.installedVersions?.includes(version)));
}

export function useMicroMarket(s:NativeScope,term:()=>string){
  const local=shallowRef<MicroAppOut[]>([]),rows=shallowRef<MicroAppRow[]>([]),warnings=ref<string[]>([]);
  const file=shallowRef<HTMLInputElement>(),loading=ref(false),busy=ref<string|null>(null);
  const canInstall=ref(false),uploading=ref(false);
  const publication=publishDialog(()=>void read(true));
  let seq=0,disposed=false;
  onBeforeUnmount(()=>{disposed=true;seq++;});
  const lookup=computed(()=>microLookup(rows.value));
  async function read(refresh=false){
    const id=++seq;loading.value=true;
    const [a,b,c]=await Promise.allSettled([api.listMicroApps(),externalList(),api.listCommunityApps({refresh})]);
    if(seq!==id||disposed)return;
    warnings.value=[];
    local.value=a.status==="fulfilled"&&Array.isArray(a.value?.apps)?a.value.apps:[];
    const external=b.status==="fulfilled"?b.value:[];
    const remote=c.status==="fulfilled"&&c.value?.enabled&&Array.isArray(c.value.apps)?c.value.apps:[];
    canInstall.value=a.status==="fulfilled"&&c.status==="fulfilled"&&!!c.value?.enabled&&!c.value?.stale;
    if(a.status==="rejected")warnings.value.push("本地库读取失败。");
    if(b.status==="rejected")warnings.value.push("外置微应用暂不可用。");
    if(c.status==="rejected")warnings.value.push("社区目录读取失败。");
    else if(c.value?.stale)warnings.value.push("当前为上次缓存，请刷新后安装。");
    rows.value=microRows(local.value,external,remote);
    loading.value=false;
  }
  function current(row:MicroAppRow){
    return row.installed&&!row.external&&local.value.find(v=>v.appId===row.appId&&v.version===row.version);
  }
  function inject(row:MicroAppRow){
    const item=current(row);
    if(!item||loading.value||busy.value)return;
    const session=s.sessionId;
    s.navigate("workspace");
    void nextTick(()=>{
      if(s.sessionId!==session)return;
      window.dispatchEvent(new CustomEvent("chatcoder:composer-microapp",{
        detail:{appId:item.appId,label:item.name||item.appId,version:item.version},
      }));
    });
  }
  async function show(row:MicroAppRow){
    if(busy.value||loading.value)return;
    if(!row.installed){void add(row);return;}
    busy.value=row.key;
    try{
      if(row.external){await openExternalApp(row.appId,s.sessionId,s.notify);return;}
      const item=current(row);
      if(!item)return;
      if(!microAppWindowAvailable()){s.notify("请在桌面端打开微应用。");return;}
      await openMicroAppWindow({appId:item.appId,name:item.name,version:item.version,entry:item.entry||undefined,
        sessionId:s.sessionId},s.notify);
    }catch{s.notify("未能打开微应用。");}finally{busy.value=null;}
  }
  async function add(row:MicroAppRow){
    if(!canInstall.value||busy.value||loading.value||row.installed||row.external||!rows.value.includes(row))return;
    const permissions=row.perms.length?"\n声明权限："+row.perms.join("、"):"";
    if(!(await confirmDialog({message:"从社区安装「"+row.name+"」 "+row.version+"？安装后不会自动打开。"+permissions})))return;
    busy.value=row.key;
    try{
      const receipt=await api.installCommunityApp(row.appId,row.version);
      await read();
      if(!receipt||receipt.ok===false||receipt.appId!==row.appId||receipt.version!==row.version||receipt.enabled!==false||
          !installed(local.value,row.appId,row.version))throw Error();
      s.notify("已安装「"+row.name+"」。");
    }catch{s.notify("安装结果未确认，请刷新后核对。");}
    finally{busy.value=null;}
  }
  async function upload(e:Event){
    const el=e.target as HTMLInputElement,file=el.files?.[0];el.value="";
    if(!file||uploading.value||busy.value)return;
    if(!/\.(ccapp|zip)$/i.test(file.name)){s.notify("请选择 .ccapp 或 .zip 文件。");return;}
    if(!(await confirmDialog({message:"导入「"+file.name+"」？请确认文件来源可信。"})))return;
    uploading.value=true;
    try{
      const reply=await api.importMicroApp(file);
      await read();
      if(!reply?.ok||reply.enabled!==false||!installed(local.value,reply.appId,reply.version))throw Error();
      s.notify("微应用包已导入。");
    }catch{s.notify("无法确认导入结果，请核对本地库。");}
    finally{uploading.value=false;}
  }
  const shelf=computed<MicroShelf>(()=>{
    const visible=lookup.value(term()),hasBridge=communityBridgeAvailable();
    return {rows:visible,query:term(),loading:loading.value,busy:busy.value,extBusy:busy.value,
      info:"已安装 "+local.value.length+" 个应用",warnings:warnings.value,hasBridge,
      canPublish:hasBridge&&!busy.value&&!loading.value,canInstall:canInstall.value&&!uploading.value,
      withdrawing:publication.busy.value,open:show,openExternal:show,inject,install:add,
      publish:row=>{if(current(row))void publication.begin(row,"publish");},
      withdraw:row=>{if(current(row)&&row.published)void publication.begin(row,"withdraw");}};
  });
  return {file,shelf,publication,upload,read,loading,busy,uploading,openFile:()=>file.value?.click(),rows};
}
