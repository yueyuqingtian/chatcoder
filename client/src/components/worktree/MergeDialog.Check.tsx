import type { WorktreeMergePreview } from "../../api/client";
import { hasConflictMarkers } from "./MergeDialog.shared";

export type Preview=WorktreeMergePreview & {preview_id?:string;apply_disabled?:string};
type Operation={path:string;deleted?:boolean;content?:string;allow_empty?:boolean};

/** 预先检查整批，不把未定结果降级成空串。后端仍必须校验同一份预览。 */
export function prepareMerge(preview:Preview|null,resolved:Record<string,string>,approved:Set<string>){
  const token=preview?.preview_id;
  const files:Operation[]=[];
  const reasons=new Map<string,string>();
  const seen=new Set<string>();
  let done=0;
  for(const f of preview?.files??[]){
    const path=f.path;
    if(!path||seen.has(path)){reasons.set(path,"差异路径缺失或重复，请重新检测。");continue;}
    seen.add(path);
    if(f.binary){reasons.set(path,"二进制文件须在外部处理后重新检测。");continue;}
    if(f.needs_manual){reasons.set(path,"需要手工选侧的文件须在外部处理后重新检测。");continue;}
    if(f.status==="deleted"){files.push({path,deleted:true});continue;}
    if(f.status!=="modified"&&f.status!=="added"){
      reasons.set(path,"此类变更须在外部处理后重新检测。");continue;
    }
    const known=Object.hasOwn(resolved,path);
    const content=known?resolved[path]:f.has_auto_merge?f.merged:null;
    if(typeof content!=="string"||hasConflictMarkers(content)){
      reasons.set(path,"请先处理冲突并保存所有合并结果。");continue;
    }
    if(content===""&&!(f.has_auto_merge&&f.merged==="")){
      if(!approved.has(path)){reasons.set(path,"空白合并结果需要单独确认。");continue;}
      files.push({path,content,allow_empty:true});
    }else files.push({path,content});
    done++;
  }
  const blocked=typeof preview?.apply_disabled==="string"?preview.apply_disabled.trim():"";
  const reason=!preview?"":blocked?blocked:preview.ok!==true?"预览无效，请重新检测。":typeof token!=="string"||!token.trim()?
    "服务未提供本次预览标识，不能提交。请升级后端并重新检测。":
    reasons.size?Array.from(new Set(reasons.values())).join(" "):"";
  const allowed=!!preview&&!reason&&!!token&&files.length>0&&files.length===preview.files.length;
  return {files:allowed?files:[],reasons,reason,allowed,done,token:allowed?token!:""};
}


/** 不能从断线推断整批未写入。保留服务端给出的目录、原件名与说明。 */
export function mergeFailure(error:unknown){
  const detail=(error as {detail?:{merge_state?:string}}|null)?.detail;
  const kind=detail?.merge_state;
  const reason=error instanceof Error?error.message:String(error);
  const needsReview=kind==="recovery-required"||kind==="commit-uncertain"||
    /并发编辑|待核对|原件|勿重复/.test(reason);
  const guidance=needsReview
    ?"请勿重复提交。请先核对文件和提交记录，保留恢复目录及原件。"
    :"请先核对文件和提交记录，再重新检测，不要重复提交。";
  return guidance+"\n"+reason;
}
