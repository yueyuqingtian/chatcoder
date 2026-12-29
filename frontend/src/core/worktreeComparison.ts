import type {WorktreeMergeDirection as Direction,WorktreeMergeFile as Candidate,WorktreeMergePreview as Preview,WorktreeRepoOut as Repo} from "@chatcoder/shared";

type Contents = {base:string|null; source:string|null; target:string|null};
export type ComparisonResult = ({kind:"text"} & Contents) |
  {kind:"binary"|"invalid"|"too-large"|"unavailable"|"busy"};
export type ComparisonRequest = {id:number; direction:Direction; repo:string; path:string};
export type ComparisonView = {
  path:string;
  direction:Direction;
  result:{kind:"reading"}|ComparisonResult;
};

const displayBudget = 256 * 1024; // Same bound as Rust's committed blob; do not silently clip text.
const utf8 = new TextEncoder();
function record(value:unknown): value is Record<string,unknown>{
  return !!value && typeof value==="object" && !Array.isArray(value);
}
function pathCandidate(path:unknown,limit=1024):path is string{
  if (typeof path!=="string" || !path || path.length>limit || utf8.encode(path).byteLength>limit ||
      /[\x00-\x1f\x7f-\x9f\\\ufffd<>:"|?*]/.test(path)) return false;
  const parts=path.split("/");
  return parts.length<=12 && parts.every(p=>!!p && !p.endsWith(".") && !p.endsWith(" ") &&
    !/^\.(?:git|chatcoder)$/i.test(p) && !/^\.env/i.test(p));
}
function usable(file:Candidate){
  return (file.binary===false || file.binary===undefined) &&
    ["added","modified","deleted","renamed","copied"].includes(file.status);
}

/** Resolve the same declared member; blank preview routing can prove only a single root. */
export function comparisonRepo(repos:Repo[]|undefined,rel:string){
  if (!Array.isArray(repos) || (!rel && repos.length!==1)) return;
  const wanted=rel==="." ? "" : rel;
  if (wanted && !pathCandidate(wanted,512)) return;
  return repos.filter(row=>row?.rel===wanted).length===1 ? wanted||"." : undefined;
}

/** Never guess a path from a search, duplicate, or an earlier preview's row. */
export function comparisonCandidates(preview:Preview|undefined,direction:Direction|undefined){
  const rows=new Map<string,Candidate|undefined>();
  if (!direction || preview?.ok!==true || (preview.direction!==undefined && preview.direction!==direction) ||
      !Array.isArray(preview.files)) return rows;
  for (const file of preview.files){
    if (!file || typeof file!=="object" || !pathCandidate(file.path)) continue;
    if (rows.has(file.path) || !usable(file)) rows.set(file.path,undefined);
    else rows.set(file.path,file);
  }
  return rows;
}

/** A separate route with no legacy fallback: the legacy blob path can create Git objects. */
export function readCommittedComparison(scope:ComparisonRequest,beforeSend:()=>boolean,
  send:(path:string,body:unknown,beforeSend:()=>boolean)=>Promise<unknown>){
  const {id,direction,repo,path}=scope;
  return send(`/projects/worktrees/${id}/merge/file-readonly`,{path,direction,repo},beforeSend);
}

export function checkedComparison(value:unknown,scope:ComparisonRequest):ComparisonResult{
  if (!record(value) || value.ok!==true || value.version!==1 || value.basis!=="committed_heads" ||
      value.worktree_id!==scope.id || value.direction!==scope.direction || value.repo!==scope.repo ||
      value.path!==scope.path || typeof value.binary!=="boolean") return {kind:"invalid"};
  const {base,ours,theirs}=value;
  if (value.binary) return {kind:base===null && ours===null && theirs===null ? "binary" : "invalid"};
  const text = (part:unknown):part is string|null => part===null || typeof part==="string";
  if (!text(base) || !text(ours) || !text(theirs) ||
      [base,ours,theirs].some(part=>typeof part==="string" && part.includes("\0"))) return {kind:"invalid"};
  if ([base,ours,theirs].some(part=>part!==null &&
      (part.length>displayBudget || utf8.encode(part).byteLength>displayBudget))) return {kind:"too-large"};
  return {kind:"text",base,source:theirs,target:ours};
}

/** Identity of a particular click, not a reusable owner/path key. */
export function comparisonTickets<T>() {
  let selected:{stamp:T}|undefined;
  return {
    select(stamp:T){ const ticket={stamp}; selected=ticket; return ticket; },
    current(ticket:{stamp:T}){return selected===ticket;},
    clear(){selected=undefined;},
  };
}
