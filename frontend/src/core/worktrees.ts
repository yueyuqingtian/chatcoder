import type { ProjectOut, RepoCandidate, WorktreeMergeDirection, WorktreeOut, WorktreeRepoOut } from "@chatcoder/shared";
import type {WorktreeDirectorySource} from "./worktreeDirectory";

export type Project=Pick<ProjectOut,"id"|"name"|"path"|"is_worktree"|"archived">;
/** plan-20261218-v86：成员与工作树聚合新增可选 status_unavailable，状态无法核对时不冒认干净或已证实改动。 */
export type RepoMember=WorktreeRepoOut&{status_unavailable?:boolean};
export type Tree=Omit<WorktreeOut,"repos">&{status_unavailable?:boolean;repos?:RepoMember[]};
export type Repo=RepoCandidate;
export type Direction=WorktreeMergeDirection;
export type Mutation={notice:string;detached?:number[]};
export interface WorktreesHost {
  projects(signal:AbortSignal):Promise<Project[]>;
  list(id:number,signal:AbortSignal):Promise<Tree[]>;
  repos(id:number,signal:AbortSignal):Promise<Repo[]>;
  create(id:number,name:string,branch:string,repos:string[]):Promise<Mutation>;
  drop(id:number,force:boolean):Promise<Mutation>;
  clean():Promise<Mutation>;
  refresh(detached?:number[]):Promise<void>;
  preview(path:string,source?:WorktreeDirectorySource):void;
  merge(tree:Tree,direction:Direction,reload:()=>void):void;
  failed():void;
}

export const projectSize=12, treeSize=8;

export function projectLabel(p:Project):string {
  return p.name||p.path.replace(/\\/g,"/").replace(/\/$/,"").split("/").at(-1)||p.path;
}

export function searchable(projects:Project[], query:string) {
  const value=query.trim().toLowerCase();
  return projects.filter(p=>!p.is_worktree&&!p.archived&&
    (!value||p.name?.toLowerCase().includes(value)||p.path.toLowerCase().includes(value)));
}

export function preselected(repos:Repo[]) {
  const valid=repos.filter(c=>c.has_commits);
  const children=valid.filter(c=>!c.is_root);
  return new Set((children.length?children:valid).map(c=>c.path));
}

export function isTreeStatusUnavailable(item:Pick<Tree,"status_unavailable"|"repos">):boolean {
  return item.status_unavailable===true||Boolean(item.repos?.some(member=>member.status_unavailable===true));
}

export function hasConfirmedTreeDirty(item:Pick<Tree,"dirty"|"status_unavailable"|"repos">):boolean {
  if(!item.dirty)return false;
  if(!isTreeStatusUnavailable(item))return true;
  return Boolean(item.repos?.some(member=>member.status_unavailable!==true&&Boolean(member.dirty)));
}

export function treeStatusTags(item:Pick<Tree,"dirty"|"ahead"|"behind"|"status_unavailable"|"repos">):string[] {
  const unavailable=isTreeStatusUnavailable(item);
  return [
    hasConfirmedTreeDirty(item)?"有未提交变更":"",
    unavailable?"无法核对状态":"",
    item.ahead>0?`${unavailable?"已查领先 ":"领先 "}${item.ahead}`:"",
    item.behind>0?`${unavailable?"已查落后 ":"落后 "}${item.behind}`:"",
  ].filter(Boolean);
}

export function repoMemberStatusLabel(repo:Pick<RepoMember,"dirty"|"status_unavailable">):string {
  if(repo.status_unavailable===true)return "无法核对状态";
  return repo.dirty?"有未提交变更":"干净";
}

export function sameTarget(previous:Tree,current:Tree) {
  return previous.id===current.id&&previous.parent_project_id===current.parent_project_id&&
    previous.path===current.path&&previous.name===current.name&&
    previous.branch===current.branch&&previous.parent_path===current.parent_path&&
    previous.dirty===current.dirty&&previous.ahead===current.ahead&&previous.behind===current.behind&&
    isTreeStatusUnavailable(previous)===isTreeStatusUnavailable(current);
}

/** 旧接口未将归档工作树全部放进项目列表，不能用列表猜测主项目是否为空。 */
export async function readVisible(
  rows:Project[],signal:AbortSignal,read:WorktreesHost["list"],
  show:(id:number,trees:Tree[]|null)=>void,
) {
  let cursor=0;
  async function worker(){
    while(!signal.aborted&&cursor<rows.length) {
      const id=rows[cursor++].id;
      let trees:Tree[]|null=null;
      for(let attempt=0;attempt<2&&!signal.aborted;attempt++){
        try{
          const list=await read(id,signal);
          if(Array.isArray(list)&&list.every(t=>t.parent_project_id===id)){trees=list;}
          break;
        }catch{
          if(attempt===0&&!signal.aborted)await new Promise(r=>setTimeout(r,200));
        }
      }
      if(!signal.aborted)show(id,trees);
    }
  }
  await Promise.all(Array.from({length:Math.min(3,rows.length)},worker));
}
