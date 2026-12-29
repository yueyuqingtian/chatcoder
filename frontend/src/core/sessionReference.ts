/** Only candidate metadata, never conversation contents. Server-side validation remains authoritative. */
export type SessionChoice = { kind: "session"; value: string; label: string; project_label?:string; target_project_id?:number|null; archived?:boolean };
export type ReferenceScope = { allProjects:boolean; archived:boolean };
export function sessionChoice(raw: unknown, project: number, source: number | null, filters?: ReferenceScope): SessionChoice | undefined {
  if (!Number.isSafeInteger(project) || project <= 0 || !raw || typeof raw !== "object") return;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== "number" || !Number.isSafeInteger(row.id) || row.id <= 0 || row.id === source
      || (row.project_id !== project && !filters?.allProjects)
      || (row.project_id!==null && (typeof row.project_id!=="number"||!Number.isSafeInteger(row.project_id)||row.project_id<=0))
      || typeof row.status !== "string" || !row.status.trim()
      || !(row.side_kind === null || typeof row.side_kind === "string") || row.side_kind === "bot"
      || !(row.title === null || typeof row.title === "string")) return;
  const label = row.title === null || row.title === "" ? "未命名会话" : row.title;
  if (!label.trim() || /[\u0000-\u001f\u007f-\u009f]/u.test(label) || new TextEncoder().encode(label).length > 512) return;
  const archived=row.status==="archived"||row.project_archived===true;
  if(archived&&!filters?.archived)return;
  const choice:SessionChoice={kind:"session",value:String(row.id),label};
  if(filters){
    const name=row.project_id===null?"无项目":row.project_name;
    if(typeof name!=="string"||!name.trim()||/[\u0000-\u001f]/u.test(name)||new TextEncoder().encode(name).length>512)return;
    Object.assign(choice,{project_label:name,target_project_id:row.project_id,archived});
  }
  return choice;
}

export function confirmChoice(items: unknown, project: number, source: number | null, choice: SessionChoice) {
  if (!Array.isArray(items)) return;
  const matches = items.filter(raw => raw && typeof raw === "object" && raw.id === Number(choice.value));
  if (matches.length !== 1) return;
  // plan-align23-1 提交时核对候选的实际项目和归档状态，不能用新结果替代用户当时看到的那一项。
  const row = sessionChoice(matches[0],project,source,choice.target_project_id===undefined?undefined:
    {allProjects:choice.target_project_id!==project,archived:choice.archived===true});
  if (row?.value === choice.value && row.label === choice.label && row.target_project_id===choice.target_project_id
      && row.project_label===choice.project_label && row.archived===choice.archived) return row;
}
