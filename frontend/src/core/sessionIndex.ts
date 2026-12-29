/** 一次分桶供侧栏数量、展开会话、运行态项目过滤共用，完全保留调用方已排好的顺序。 */
export function groupSessions<T extends { project_id: number | null | undefined }>(rows: readonly T[]) {
  const byProject = new Map<number, T[]>();
  for (const row of rows) {
    const key = row.project_id;
    if (key == null) continue;
    const list = byProject.get(key);
    if (list) list.push(row);
    else byProject.set(key, [row]);
  }
  return byProject;
}

/** 排序比较器只访问 Map/Set。运行中的项目始终稳定置顶，不需要为其解析每条运行时间。 */
export function projectActivity<S extends {project_id:number|null|undefined;status:string}>(
  sessions:readonly S[], busy:(session:S)=>boolean, time:(session:S)=>number,
) {
  const running=new Set<number>();
  const latest=new Map<number,number>();
  let count=0;
  for(const session of sessions){
    if(session.status==="archived")continue;
    const active=busy(session);
    if(active)count++;
    const id=session.project_id;
    if(id==null)continue;
    if(active){running.add(id);continue;}
    if(running.has(id))continue;
    const stamp=time(session);
    if(stamp>(latest.get(id)??0))latest.set(id,stamp);
  }
  const rank=(id:number)=>running.has(id)?0:latest.has(id)?1:2;
  const compare=(a:{id:number},b:{id:number})=>{
    const left=rank(a.id),right=rank(b.id);
    if(left!==right)return left-right;
    if(left===1)return latest.get(b.id)!-latest.get(a.id)!;
    return 0;
  };
  return {count,compare};
}

/** 归属查找语义与 Array.find 一致，异常重复项仍保留第一条。 */
export function projectLookup<T extends {id:number}>(projects:readonly T[]){
  const index=new Map<number,T>();
  for(const p of projects)if(!index.has(p.id))index.set(p.id,p);
  return (id:number|null|undefined)=>id==null?undefined:index.get(id);
}
