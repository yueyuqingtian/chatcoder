/** plan-ui07-1 用户选择的附件只在明确发送后上传，绑定将要使用的会话；不复用消息记录中的票据。 */
import {baseForFetch} from "../../../client/src/api/client.transport";
import type {UploadOut} from "../../../client/src/api/client.providerTypes";
import {getShellPort} from "../ports/hostPort";
import {attachmentCapability} from "./profile";
import type {NativeScope} from "./scope";

type Attachment=Record<string,unknown>;
export const fileTypes="";
export function attachmentTypes(_scope:NativeScope){
  return "";
}
// plan-polish23：上限提升至 15 份；桌面端有真实绝对路径的文件/图片直接透传路径给模型，不再复制到上传目录。
const maxFile=10*1024*1024,maxImage=10*1024*1024,maxCount=15;
const ABS_PATH=/^(?:[A-Za-z]:[\\/]|\/)/;
export function fileDiskPath(file:File):string{
  try{
    const raw=getShellPort().getPathForFile(file);
    if(typeof raw==="string"&&raw.trim()&&!raw.includes("\0")&&ABS_PATH.test(raw.trim()))return raw.trim();
  }catch{}
  return "";
}
const picture=(file:File)=>/\.(?:png|jpe?g|jfif|webp|gif|bmp)$/i.test(file.name)||file.type.startsWith("image/");
const thumbnails=new WeakMap<object,File>();
export function imageFile(record:object){return thumbnails.get(record);}
export function useTextFiles(scope:NativeScope){
  const picked=new WeakMap<Attachment,File>();
  const warn=(zh:string,en:string)=>scope.notify(scope.language==="en"?en:zh);
  function capable(){
    const cap=attachmentCapability(scope);
    if(cap==="isolated-text")return true;
    if(cap==="unknown")warn("当前工作区附件能力尚未确认，已保留原草稿。","Attachment capability is unconfirmed; draft kept.");
    else warn(scope.profile?.release?"当前工作区未启用附件，已保留原草稿。":"当前独立工作区未启用附件，已保留原草稿。",
      scope.profile?.release?"Attachments are not enabled in this workspace; draft kept.":"Attachments are not enabled in this isolated workspace; draft kept.");
    return false;
  }
  function reselect(){
    warn("附件仅供一次发送，请重新选择。","Select the files again. Attachments are single-use.");
  }
  function stage(current:Attachment[],files:File[]){
    if(!capable())return;
    if(current.length+files.length>maxCount){
      warn(`一条消息最多 ${maxCount} 份附件。`,`Attach up to ${maxCount} files.`);return;
    }
    let imageSize=0;
    const withPaths=files.map(file=>({file,diskPath:fileDiskPath(file)}));
    for(const {file,diskPath} of withPaths){
      if(!file.size||(!diskPath&&file.size>maxFile)){
        warn("单个附件不能为空；无本地路径的粘贴附件不能超过 10 MiB。","Keep each file non-empty; uploaded files must fit in 10 MiB.");return;
      }
      if(!diskPath&&picture(file)){
        if(file.size>maxImage){warn("单张上传图片不能超过 10 MiB。","Keep each uploaded image below 10 MiB.");return;}
        imageSize+=file.size;
      }
    }
    for(const item of current){
      if(!item.local_path&&item.type==="image")imageSize+=Number(item.size||0);
    }
    if(imageSize>maxImage*4){
      warn("上传图片合计不能超过 40 MiB。","Total uploaded images must fit in 40 MiB.");return;
    }
    const added=withPaths.map(({file,diskPath})=>{
      const kind=picture(file)?"image":"file";
      const record:Attachment=diskPath
        ? {filename:file.name,size:file.size,type:kind,path:diskPath,local_path:diskPath}
        : {filename:file.name,size:file.size,type:kind};
      picked.set(record,file);
      if(picture(file))thumbnails.set(record,file);
      return record;
    });
    return [...current,...added];
  }
  function valid(attached:Attachment[],text:string,_plan:boolean){
    if(!capable())return false;
    const selectedModel=scope.models.find(m=>m.id===scope.modelId);
    if(attached.some(a=>a.type==="image"&&!a.local_path)&&selectedModel&&selectedModel.is_multimodal===false){
      warn("当前模型未开启多模态，请切换到支持图片的模型或在模型管理中启用多模态。","The selected model does not support images.");return false;
    }
    if(!text.trim()&&attached.length===0){
      warn("请输入消息内容或添加附件。","Enter a message or attach a file.");
      return false;
    }
    if(attached.some(item=>!picked.has(item))){reselect();return false;}
    return true;
  }
  async function prepare(attached:Attachment[],sid:number,stillCurrent:()=>boolean){
    const model=scope.modelId;
    if(model==null){warn("请先选择发送附件的模型。","Choose a model before sending files.");return;}
    const receipts:Attachment[]=[];
    for(const item of attached){
      if(!stillCurrent()||model!==scope.modelId)return;
      const file=picked.get(item);
      if(!file){reselect();return;}
      const diskPath=typeof item.local_path==="string"&&item.local_path?item.local_path:fileDiskPath(file);
      if(diskPath){
        receipts.push({filename:file.name,size:file.size,type:picture(file)?"image":"file",path:diskPath,local_path:diskPath});
        continue;
      }
      const receipt=await uploadTurnFile(file,sid,model,()=>stillCurrent()&&model===scope.modelId,warn);
      if(!stillCurrent()||model!==scope.modelId)return;
      receipts.push({...receipt});
    }
    return receipts;
  }
  function consume(attached:Attachment[]){
    for(const item of attached)picked.delete(item);
  }
  return {capable,reselect,stage,valid,prepare,consume};
}

// plan-align23-2 普通上传和逐题回答使用同一份会话、模型及文件回执。
export async function uploadTurnFile(file: File, sid: number, model: number, current:()=>boolean,
  warn?:(zh:string,en:string)=>void):Promise<UploadOut & {pdf_excerpt?:unknown}> {
  const base=await baseForFetch();
  const check=()=>{ if(!current()) throw Error("上传目标已变化，请重新选择附件。"); };
  check();
  const body=new FormData();
  body.append("file",file);
  let res:Response;
  try{
    res=await fetch(base+"/upload?turn_session_id="+encodeURIComponent(sid)+"&turn_model_id="+encodeURIComponent(model),
      {method:"POST",body,redirect:"error",credentials:"omit"});
  }catch{
    throw Error("附件上传连接失败，请确认本机服务正常运行后重试。");
  }
  check();
  const result=await res.json().catch(()=>null) as (UploadOut & {detail?:string;error?:{message?:string}})|null;
  check();
  if(!res.ok||!result)throw Error(result?.detail?.slice(0,150)||result?.error?.message?.slice(0,150)||"上传失败，未发送消息。");
  if(!result.file_id||result.filename!==file.name||!result.path||!result.url||!result.mime_type||
    result.size!==file.size||typeof result.type!=="string")throw Error("无法核对附件回执，未发送消息。");
  if(!/\.pdf$/i.test(file.name))return result;
  try{
    const {extractPdf}=await import("./attachmentPdf");
    const pdf=await extractPdf(file,current);
    check();
    if(pdf?.pages.some(Boolean)){
      if(pdf.partial)warn?.("PDF 较长，仅发送带页码的前段摘录。","Sending a page-numbered PDF excerpt.");
      return {...result,pdf_excerpt:pdf};
    }
    if(!warn)throw Error("PDF 没有可提取文字，请补充说明或选择其他文件。");
    warn("PDF 没有可提取文字，仅发送附件信息。","No selectable PDF text. Sending metadata only.");
  }catch(e){
    check();
    if(!warn)throw e;
    warn("无法提取 PDF 正文，仅发送附件信息。","PDF extraction failed. Sending metadata only.");
  }
  return result;
}
