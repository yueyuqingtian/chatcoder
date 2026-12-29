import type { VNode } from "vue";
export type Area="staged"|"unstaged"|"untracked";
export type Page="changes"|"history"|"branches"|"stash";
export type Sync="fetch"|"pull"|"push";
export type Row={section:Area;path:string;code:string;oldPath?:string|null};
export type Counts={additions:number|null;deletions:number|null};
export type FileChange=Counts & {path:string;code:string};
export type Stats=Counts & {files:FileChange[]};
export type Branch={name:string;date:string;current?:boolean;upstream?:string|null};
export type RecordLine={sha:string;short:string;date:string;author:string;subject:string};
export type Stash={sha:string;index:number;ref:string;message:string;branch:string|null;date:string};
export type Pending=
  |{kind:"discard";paths:string[];untracked:string[];label:string}
  |{kind:"delete-branch";name:string}
  |{kind:"reset-soft"}
  |{kind:"stash-drop";index:number;refName:string;message:string};

/** 仅声明显示数据和操作，没有请求实例、文件系统访问、原生句柄或任意命令执行入口。 */
export interface GitPort{
  space:string;
  view:Page;setView(page:Page):void;
  state:{branch:string|null;oid:string|null;detached:boolean;ahead:number;behind:number;clean:boolean}|null;
  repo:string;repos:{name:string;rel:string;branch:string|null;detached:boolean;changes:number}[];
  loading:boolean;busy:string|null;
  syncing:string|null;syncPercent:number|null;syncWaited:number;cancelPending:boolean;cancellable:boolean;
  error:string|null;notice:string|null;warn:boolean;
  clearNotice():void;sync(op:Sync):void;cancel():void;refresh():void;
  moreRepos():void;selectRepo(value:string):void;
  filterOpen:boolean;showFilter:boolean;filter:string;setFilter(text:string):void;toggleFilter():void;
  dirty:number;merging:boolean;conflicts:{path:string}[];collapsed:Record<Area,boolean>;rows:Record<Area,Row[]>;
  select:Pick<Row,"section"|"path">|null;wrap:boolean;
  toggle(section:Area):void;toggleWrap():void;openDiff(section:Area,path:string):void;
  openFile(path:string):void;compare?:(path:string,staged:boolean)=>void;
  stage(paths:string[]):void;unstage(paths:string[]):void;pending(req:Pending):void;
  resolve(path:string,side:"ours"|"theirs"):void;abortMerge():void;
  message:string;amend:boolean;staged:number;single:string|undefined;allowed:boolean;
  setMessage(text:string):void;setAmend(v:boolean):void;submit(push:boolean):void;
  history:(RecordLine & {refs:{kind:string;name:string}[]})[];historyBusy:boolean;historyMore:boolean;
  openSha:string|null;detail:(RecordLine & Stats & {message:string;merge:boolean})|null;
  commitBusy:boolean;file:string|null;
  openCommit(sha:string):void;closeCommit():void;loadMore():void;copySha():void;openCommitFile(path:string):void;
  branchQuery:string;setBranchQuery(s:string):void;branches:{local:Branch[];remote:Branch[]}|null;branchBusy:boolean;
  checkout(name:string):void;addBranch():void;loadBranches():void;
  stashes:Stash[];stashBusy:boolean;expanded:number|null;loadingIndex:number|null;stashDetail:Stats|null;
  refreshStash():void;addStash():void;toggleStash(index:number):void;restore(action:"apply"|"pop",index:number):void;
  fileGlyph(name:string):VNode;date(iso:string):string;ago(iso:string):string;
  path(name:string):{dir:string;name:string};label(code:string):string;body(message:string):string;
  mountDiff(target:HTMLElement):void;
  unmountDiff(target:HTMLElement):void;
  stashAll:boolean;openStashFile(path:string|null):void;
  patchError:string|null;retryPatch():void;
  commitError:string|null;
}
