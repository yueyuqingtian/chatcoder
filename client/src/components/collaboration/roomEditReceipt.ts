import type { Room } from "./model";
import type { RoomEditPayload } from "./store";

/** 真实服务端会补默认规划负责人，并可能重排成员 roles。按归属和配置核对，不能把旧映射当作清除成功。 */
function confirmedRoles(requested: NonNullable<RoomEditPayload["roles_config"]>, after: Room) {
  const saved = after.roles_config;
  if (!saved || !saved.role_owners || typeof saved.role_owners !== "object" || Array.isArray(saved.role_owners)) return false;
  if (saved.auto_review !== (requested.auto_review ?? true) ||
      saved.max_rework_rounds !== (requested.max_rework_rounds ?? 1)) return false;
  const agents = new Set(after.members.map(member => member.agent));
  if (!saved.planner_agent || !agents.has(saved.planner_agent) ||
      (requested.planner_agent && saved.planner_agent !== requested.planner_agent)) return false;
  const owners = saved.role_owners;
  const asked = requested.role_owners;
  for (const [key, owner] of Object.entries(owners)) {
    if (!owner || !agents.has(owner)) return false;
    if (asked && !Object.hasOwn(asked, key) && (key !== "planner" || owner !== saved.planner_agent)) return false;
  }
  if (asked && Object.entries(asked).some(([key, owner]) => owners[key] !== owner)) return false;
  for (const member of after.members) {
    if (!member.roles) continue;
    if (!Array.isArray(member.roles) || member.roles.some(role => owners[role] !== member.agent)) return false;
    if (Object.keys(owners).some(key => owners[key] === member.agent && !member.roles?.includes(key))) return false;
  }
  return true;
}

/** 不能把另一个房间、旧成员顺序或未重置的上下文当成当前操作的成功回执。 */
export function acceptsRoomEdit(
  id: number, before: Room | undefined, now: Room | undefined, change: RoomEditPayload, after: Room,
) {
  if (after?.id !== id || !Number.isSafeInteger(after.project) ||
      (before && before.project !== after.project) ||
      (now && (now.project !== after.project || now.updated > after.updated))) return false;
  if (!Array.isArray(after.members) || !after.members.length ||
      after.members.some(member => !member?.agent || !member.model)) return false;
  const actual = after.members.map(member => member.agent);
  if (new Set(actual).size !== actual.length) return false;
  if (change.title != null && after.title !== change.title.trim()) return false;
  if (change.roles_config && !confirmedRoles(change.roles_config, after)) return false;
  if (change.archived != null && after.archived !== change.archived) return false;
  if (change.pinned != null && !!after.pinned !== change.pinned) return false;
  if (change.default_mode != null && after.default_mode !== change.default_mode) return false;
  if (change.order && (actual.length !== change.order.length ||
      change.order.some((agent, i) => agent !== actual[i]))) return false;
  if (change.remove?.some(agent => actual.includes(agent))) return false;
  for (const choice of [...(change.add ?? []), ...(change.update ?? [])]) {
    const member = after.members.find(m => m.agent === choice.agent);
    if (member?.model !== choice.model || (choice.effort && choice.effort !== member.effort)) return false;
  }
  if (before && (change.remove || change.order || change.add || change.update || change.reset_contexts || change.roles_config)) {
    const expected = new Set(before.members.map(m => m.agent));
    for (const agent of change.remove ?? []) expected.delete(agent);
    for (const item of change.add ?? []) expected.add(item.agent);
    if (expected.size !== actual.length || actual.some(agent => !expected.has(agent))) return false;
  }
  if (change.reset_contexts?.length) {
    if (!after.contexts || typeof after.contexts !== "object" || Array.isArray(after.contexts)) return false;
    const cleared = new Set(change.reset_contexts);
    if (Object.keys(after.contexts).some(key => cleared.has("*") || cleared.has(key))) return false;
  }
  return true;
}

/** 删掉当前条目时由宿主先导航回新建页。去掉失效 ID 后合并相邻重复项，保留当前位置。 */
export function dropRoomHistory(previous: (number | null)[], at: number, removed: number) {
  const history: (number | null)[] = [];
  let index = 0;
  for (let i = 0; i < previous.length; i++) {
    const item = previous[i];
    if (item === removed) continue;
    if (history.at(-1) !== item) history.push(item);
    if (i <= at) index = history.length - 1;
  }
  if (history.length === 0) history.push(null);
  return { history, index };
}

/** 关闭窄屏弹窗再打开也不能重放同一房间的未完成写操作；不排队，不在错误后自动重试。 */
export function roomEditor(
  read: (id: number) => Room | undefined, send: (id: number, change: RoomEditPayload) => Promise<Room>,
) {
  const writing = new Set<number>();
  return async (id: number, change: RoomEditPayload) => {
    if (writing.has(id)) throw new Error("此协作会话正在保存，请稍后再试。");
    const before = read(id);
    writing.add(id);
    try {
      const after = await send(id, change);
      if (!acceptsRoomEdit(id, before, read(id), change, after)) {
        const action = change.roles_config ? "角色分工" : change.title != null ? "重命名" :
          change.remove || change.order || change.add || change.update || change.reset_contexts ? "成员调整" : "会话修改";
        throw new Error(action + "未确认，请重新读取会话后核对。");
      }
      return after;
    } finally {
      writing.delete(id);
    }
  };
}
