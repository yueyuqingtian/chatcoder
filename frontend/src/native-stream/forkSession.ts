import type {SessionOut} from "@chatcoder/shared";

export function canForkActive(row:SessionOut|undefined,project:number|null):row is SessionOut{
  return !!row&&project!=null&&row.project_id===project&&row.status==="active"&&!row.has_running&&
    !row.workflow_running&&!row.worktree_path&&row.side_parent_id==null&&row.side_kind==null;
}
export function checkForkReceipt(source:SessionOut,row:SessionOut|undefined,known:ReadonlySet<number>):row is SessionOut{
  const meta=row?.fork_info;
  return !!row&&Number.isSafeInteger(row.id)&&row.id>0&&row.id!==source.id&&!known.has(row.id)&&
    row.fork_parent_id===source.id&&row.project_id===source.project_id&&row.model_id===source.model_id&&
    row.status==="active"&&row.side_parent_id==null&&row.side_kind==null&&!row.worktree_path&&!row.has_running&&
    !row.workflow_running&&meta?.version===1&&meta.source_session_id===source.id&&
    Number.isSafeInteger(meta.copied_turns)&&meta.copied_turns>=0&&typeof meta.excluded_incomplete==="boolean";
}
export const newForkId=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,"0")).join("");

