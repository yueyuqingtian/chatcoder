import {computed,onBeforeUnmount,shallowRef,ref} from "vue";
import {confirmDialog} from "../design/confirmStore";
import {api} from "../../../client/src/api/client";
import {communityBridge,type CommunityProgress} from "../../../client/src/api/community";
import {communityPath} from "../core/community";
import type {MicroAppRow} from "../market/microCatalog";
import {getShellPort} from "../ports/hostPort";

export type Publication={row:MicroAppRow;publishing:boolean;busy:boolean;locked:boolean;canPick:boolean;
  repo:string;configured:boolean;token:string;path:string;description:string;progress?:number;message:string;
  setToken(value:string):void;setPath(value:string):void;setDescription(value:string):void;
  saveToken():void;choose():void;close():void;submit():void;};
export function publishDialog(refresh:()=>void){
  const target=shallowRef<MicroAppRow>(),mode=ref<"publish"|"withdraw">("publish"),busy=ref(false);
  const desc=ref(""),path=ref(""),repo=ref(""),message=ref(""),token=ref(""),configured=ref(false),encrypted=ref(false);
  const progress=shallowRef<CommunityProgress>(),submitted=ref(false);
  let seq=0,off:(()=>void)|undefined;
  function close(){
    seq++;off?.();off=undefined;target.value=undefined;progress.value=undefined;token.value="";
  }
  onBeforeUnmount(close);
  async function begin(row:MicroAppRow,action:"publish"|"withdraw"){
    if(!row.installed||row.external||busy.value)return;
    const id=++seq;
    mode.value=action;target.value=row;configured.value=submitted.value=false;
    message.value=repo.value=path.value=token.value="";desc.value=row.description;busy.value=true;
    try{
      const [settings,status]=await Promise.all([api.getGlobalSettings(),communityBridge.tokenStatus()]);
      if(seq!==id)return;
      const value=communityPath(settings.community_repo||"");
      if(!value){message.value="请到「已安装 → 微应用」设置社区仓库。";return;}
      if(!status.ok)throw Error();
      configured.value=status.saved;encrypted.value=status.encrypted;repo.value=value;
    }catch{if(id===seq)message.value="无法获取社区设置，请重新打开。";}
    finally{if(seq===id)busy.value=false;}
  }
  async function saveToken(){
    if(!token.value.trim()||busy.value||!repo.value)return;
    if(!encrypted.value&&!(await confirmDialog({message:"系统可能无法加密，将在本机保存可读凭据。仍然保存？",danger:true})))return;
    const id=seq;
    busy.value=true;
    try{
      const result=await communityBridge.setToken(token.value.trim());
      if(seq!==id)return;
      if(!result.ok||!result.saved)throw Error();
      configured.value=true;encrypted.value=result.encrypted;
      message.value=result.encrypted?"凭据已加密保存。":"本机不支持加密，请妥善保管凭据。";
    }catch{if(seq===id)message.value="保存失败，请检查凭据。";}finally{if(seq===id){token.value="";busy.value=false;}}
  }
  async function pick(){
    const shell=getShellPort();
    if(!shell.canSelectFiles)return;
    const id=seq;
    try{
      const files=await shell.selectFiles([{name:"微应用包",extensions:["ccapp","zip"]}]);
      if(seq===id&&files?.[0])path.value=files[0];
    }catch{if(seq===id)message.value="无法选择文件，请填写完整路径。";}
  }
  async function submit(){
    const row=target.value,repoName=repo.value,isPublish=mode.value==="publish";
    if(!row||!repoName||!configured.value||busy.value||submitted.value)return;
    const file=path.value.trim();
    if(isPublish&&!/\.(?:ccapp|zip)$/i.test(file)){message.value="请选择 .ccapp 或 .zip 包。";return;}
    const id=seq;
    busy.value=true;message.value="";
    try{
      const settings=await api.getGlobalSettings();
      if(communityPath(settings.community_repo||"")!==repoName){message.value="仓库已变更，请关闭后重新核对。";return;}
      const detail=await api.getMicroApp(row.appId);
      if(!detail||detail.appId!==row.appId||detail.version!==row.version||id!==seq)throw Error();
      const identity=await api.getCommunityIdentity();
      if(seq!==id)return;
      const destination={appId:row.appId,version:row.version,authorId:identity.userId,repo:repoName};
      off=communityBridge.onProgress(update=>{
        if(seq===id&&(!update.appId||update.appId===row.appId))progress.value=update;
      });
      submitted.value=true;
      const result=isPublish?await communityBridge.publish({...destination,filePath:file,manifest:detail.manifest??undefined,desc:desc.value.trim()||undefined}):
        await communityBridge.withdraw(destination);
      if(seq!==id)return;
      if(!result.ok)throw Error();
      message.value=result.status==="rejected"?"社区未接受本次提交。":result.status==="published"||result.status==="withdrawn"?
        "社区处理完成。":"已提交，等待社区处理，请稍后刷新。";
      refresh();
    }catch{if(seq===id)message.value="未确认处理结果，请核对社区仓库后再试。";}
    finally{if(seq===id){off?.();off=undefined;busy.value=false;}}
  }
  const dialog=computed<Publication|undefined>(()=>{
    const row=target.value;if(!row)return;
    return {row,publishing:mode.value==="publish",busy:busy.value,locked:busy.value||submitted.value,
      canPick:getShellPort().canSelectFiles,
      repo:repo.value,configured:configured.value,token:token.value,path:path.value,description:desc.value,
      progress:progress.value?Math.min(100,Math.max(0,progress.value.percent||0)):undefined,message:message.value,
      setToken:v=>token.value=v,setPath:v=>path.value=v,setDescription:v=>desc.value=v,
      close:()=>{if(!busy.value)close();},saveToken:()=>void saveToken(),choose:()=>void pick(),submit:()=>void submit()};
  });
  return {begin,dialog,busy};
}
