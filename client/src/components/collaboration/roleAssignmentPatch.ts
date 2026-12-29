import type { Agent, RolesConfig, Room } from "./model";
import type { RoomEditPayload } from "./store";

type Owners = NonNullable<RolesConfig["role_owners"]>;

/** 较早的房间记录只有 members[].roles；不能把未显示的已有自定义角色当成本次撤回项。 */
export function readAssignment(room: Room): RolesConfig {
  const saved = room.roles_config;
  const owners: Owners = { ...saved?.role_owners };
  for (const member of room.members) {
    for (const key of member.roles ?? []) {
      if (!Object.hasOwn(owners, key)) owners[key] = member.agent;
    }
  }
  const planner = saved?.planner_agent || owners.planner || room.members[0]?.agent;
  if (planner && owners.planner) owners.planner = planner;
  return {
    planner_agent: planner,
    role_owners: owners,
    auto_review: saved?.auto_review ?? true,
    max_rework_rounds: saved?.max_rework_rounds ?? 1,
  };
}

/** 不比较标题、更新时间或普通流式状态。只在组员/分工真的变了时要求重新打开。 */
export function assignmentStamp(room: Room) {
  const draft = readAssignment(room);
  const owners = draft.role_owners ?? {};
  return JSON.stringify([
    room.id, room.project, room.members.map(m => m.agent),
    draft.planner_agent, draft.auto_review, draft.max_rework_rounds,
    Object.keys(owners).sort().map(key => [key, owners[key]]),
  ]);
}

/** 仅撤回已有分工需要完整替换；旧服务不支持时绝不补发合并式 PATCH。 */
export function assignmentChange(opened: string, room: Room | undefined, draft: RolesConfig): RoomEditPayload {
  if (!room || opened !== assignmentStamp(room)) {
    throw new Error("成员或角色分工已变更，请关闭后重新打开核对。");
  }
  const prior = readAssignment(room);
  const role_owners: Owners = { ...(draft.role_owners ?? prior.role_owners) };
  const planner_agent = draft.planner_agent || role_owners.planner || prior.planner_agent;
  const agents = new Set<Agent>(room.members.map(member => member.agent));
  if (!planner_agent || !agents.has(planner_agent) ||
      Object.values(role_owners).some(owner => !owner || !agents.has(owner))) {
    throw new Error("负责人已不在当前会话内，请重新分配。");
  }
  if (role_owners.planner || prior.role_owners?.planner) role_owners.planner = planner_agent;
  const max_rework_rounds = draft.max_rework_rounds ?? prior.max_rework_rounds ?? 1;
  if (!Number.isInteger(max_rework_rounds) || max_rework_rounds < 0 || max_rework_rounds > 3) {
    throw new Error("返工次数应为 0 至 3 的整数。");
  }
  const withdrew = Object.keys(prior.role_owners ?? {}).some(key => !Object.hasOwn(role_owners, key));
  return {
    roles_config: {
      planner_agent, role_owners,
      auto_review: draft.auto_review ?? prior.auto_review ?? true,
      max_rework_rounds,
    },
    ...(withdrew ? { replace_role_owners: true } : {}),
  };
}
