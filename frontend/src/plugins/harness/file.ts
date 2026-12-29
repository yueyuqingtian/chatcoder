import { readManifest, manifestLimit } from "./inspect";
import { reportAddress,reportProtocol,reportResources,type ResourceSnapshot } from "./resources";

type Report=ReturnType<typeof readManifest>;
export type Inspection=ResourceSnapshot<Report>;

// plan-20261217-kernel：只读手动选中的字节；关闭、切换、撤权时也要停止底层读取，不能只丢弃显示结果。
function readBytes(file:File,signal:AbortSignal){
  return new Promise<ArrayBuffer>((resolve,reject)=>{
    const reader=new FileReader();
    const stop=()=>{reader.abort();reject(Error("已取消"));};
    if(signal.aborted){stop();return;}
    signal.addEventListener("abort",stop,{once:true});
    reader.onloadend=()=>signal.removeEventListener("abort",stop);
    reader.onerror=()=>reject(Error("无法读取该文件，请重新选择。"));
    reader.onload=()=>resolve(reader.result as ArrayBuffer);
    reader.readAsArrayBuffer(file);
  });
}

export function inspectFile(file:File,owner:AbortSignal,changed:(state:Inspection)=>void){
  const lifetime=new AbortController();
  const dispose=()=>{owner.removeEventListener("abort",dispose);lifetime.abort();};
  if(owner.aborted)return dispose;
  owner.addEventListener("abort",dispose,{once:true});
  const resources=reportResources<Report>(lifetime.signal);
  resources.register({
    protocol:reportProtocol,
    async *open(_, {signal}){
      if(file.size>manifestLimit){
        yield {ok:false,error:{message:"清单超过 512 KiB"}};
        return;
      }
      const bytes=await readBytes(file,signal);
      if(signal.aborted)return;
      let text:string;
      try{text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);}
      catch{yield {ok:false,error:{message:"请选择 UTF-8 编码的 JSON 清单。"}};return;}
      try{yield {ok:true,value:readManifest(text)};}
      catch(err){yield {ok:false,error:{message:err instanceof Error?err.message:"清单格式无效"}};}
    },
  });
  const source=resources.source(reportAddress);
  source.subscribe(()=>changed(source.getSnapshot()));
  changed(source.getSnapshot());
  return dispose;
}
