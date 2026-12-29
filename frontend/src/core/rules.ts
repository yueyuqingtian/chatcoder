/** 本地规则写入队列。路径在输入时绑定；不能等防抖结束后再读当前选中项。 */
export type Source = { source: string; label: string; enabled: boolean };
export type FileMatch = { source: string; path: string; exists?: boolean };
export type Project = { id: number; name: string; path: string };
export type ProjectIntent = { target?: Project; waitFor?: number };
export function ruleProject(projects: Project[],target?: Pick<Project,"id"|"path">) {
  return target && projects.find(p => p.id===target.id && p.path===target.path);
}
export function hostProjectIntent(projects: Project[],id?: number|null):ProjectIntent {
  if (id == null) return {target:projects[0]};
  const target=projects.find(p=>p.id===id);
  return target ? {target} : {waitFor:id};
}
/** Positive local roster only; an observed remove/re-add isn't the old editor's owner. */
export function projectMembership() {
  let current=new Map<number,{path:string}>();
  return {
    accept(rows:Project[]) {
      const next=new Map<number,{path:string}>();
      for(const p of rows){
        const previous=current.get(p.id);
        next.set(p.id,previous?.path===p.path?previous:{path:p.path});
      }
      current=next;
    },
    capture(owner?:Pick<Project,"id"|"path">) {
      if(!owner)return ()=>true;
      const {id,path}=owner,currentMember=current.get(id);
      return ()=>currentMember?.path===path && current.get(id)===currentMember;
    },
  };
}
export class RuleNotSent extends Error {
  constructor(){super("规则原归属已失效，未提交");this.name="RuleNotSent";}
}
export type RuleConfig = {
  sources: Source[]; global_rules: string; workdir_rules: string; project_path?: string;
};
export type Field = "global_rules" | "workdir_rules";
export type Patch = Partial<Pick<RuleConfig, Field | "project_path">> & { enabled_sources?: string[] };
export interface RuleHost {
  read(path?: string): Promise<RuleConfig>;
  scan(path?: string): Promise<FileMatch[]>;
  save(patch: Patch,beforeSend?:()=>boolean): Promise<RuleConfig>;
  hasProject(owner: Project): boolean;
  idle(): Promise<void>;
  reportUnsaved(): void;
}

export function writeQueue(send: RuleHost["save"]) {
  let last = Promise.resolve();
  return {
    save(patch: Patch,beforeSend?:()=>boolean) {
      if (patch.workdir_rules !== undefined && !patch.project_path?.trim())
        return Promise.reject(new Error("没有已选项目"));
      const data = { ...patch };
      if (data.enabled_sources) data.enabled_sources = [...data.enabled_sources];
      const task = last.then(() => send(data,beforeSend));
      last = task.then(() => undefined, () => undefined);
      return task;
    },
    idle: () => last,
  };
}

/** 输入时不排队网络请求。只合并同一项目同一字段的尚未发出修改。 */
export function draftBuffer(save: RuleHost["save"]) {
  type Change = {patch:Patch; beforeSend?:()=>boolean};
  const pending = new Map<string, Change>();
  const failed = new Map<string, {change:Change; notSent:boolean}>();
  const latest = new Map<string, Change>();
  let writing = Promise.resolve();
  return {
    get dirty() { return !!(pending.size || failed.size || latest.size); },
    get notSent() { return !!failed.size && [...failed.values()].every(r=>r.notSent); },
    discardUnconfirmed() {
      // Explicit local discard is not a server rollback and cannot discard an in-flight edit.
      if (pending.size || !failed.size || [...latest.keys()].some(key=>!failed.has(key))) return false;
      failed.clear();latest.clear();
      return true;
    },
    edit(field: Field, value: string, project?: string, beforeSend?:()=>boolean) {
      if (field === "workdir_rules" && !project?.trim()) throw new Error("未选择规则项目");
      const key = field === "global_rules" ? "global" : "project:" + project;
      const change:Change = {patch:{[field]:value,project_path:project||undefined},beforeSend};
      failed.delete(key);
      pending.set(key, change);
      latest.set(key, change);
    },
    async flush(retry = false) {
      if (retry) {
        for (const [key, {change}] of failed) pending.set(key, change);
        failed.clear();
      }
      if (pending.size) {
        const changes = [...pending];
        pending.clear();
        const jobs = changes.map(async ([id, change]) => {
          try {
            await save(change.patch,change.beforeSend);
            if (latest.get(id) === change) latest.delete(id);
          } catch (error) {
            if (latest.get(id) === change) failed.set(id,{change,notSent:error instanceof RuleNotSent});
          }
        });
        writing = Promise.all([writing, ...jobs]).then(() => undefined);
      }
      await writing;
      return failed.size === 0;
    },
  };
}

export function bySource(sources: Source[], files: FileMatch[]) {
  const groups = new Map<string, string[]>();
  for (const file of files) {
    if (file.exists === false || !file.path) continue;
    const rows = groups.get(file.source);
    if (rows) rows.push(file.path);
    else groups.set(file.source, [file.path]);
  }
  return sources.map(source => ({ ...source, files: groups.get(source.source) ?? [] }))
    .sort((a, b) => Number(!!b.files.length) - Number(!!a.files.length));
}
