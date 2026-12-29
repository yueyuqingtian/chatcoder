import type { Choice, CollabMode, Room } from "./model";

export type CreationCheck = {
  project: number;
  title: string;
  mode: CollabMode;
  members: Choice[];
  owners: Record<string, string | undefined>;
  seen: Set<number>;
  accepted?: number;
};

export function isAmbiguous(error: unknown): boolean {
  // 超时、连接异常、无法解析回执或网关 5xx：创建有可能已经落库。
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status !== "number" || status === 408 || status < 400 || status >= 500;
}

// 一致只能用作核对提示，绝不据此自动加入同名房间。
export function resembles(request: CreationCheck, room: Room): boolean {
  if (request.title && room.title !== request.title) return false;
  if (room.default_mode !== request.mode || !Array.isArray(room.members) ||
      room.members.length !== request.members.length) return false;
  if (!request.members.every((m, i) => {
    const r = room.members[i];
    return !!r && m.agent === r.agent && String(m.model) === String(r.model);
  })) return false;
  return request.mode !== "orchestrated" || Object.entries(request.owners).every(
    ([role, owner]) => !owner || room.roles_config?.role_owners?.[role] === owner);
}

// plan-20261216-launch：仅接受明确回执与最新列表共同确认的新会话。项目内同名不表示同一请求。
export function matchesCreation(request: CreationCheck, room: Room | undefined): room is Room {
  return !!room && Number.isSafeInteger(room.id) && room.id > 0 && !request.seen.has(room.id) &&
    !room.archived && room.project === request.project && resembles(request, room);
}

