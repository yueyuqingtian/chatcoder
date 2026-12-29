import { roleWriter } from "../../../../frontend/src/core/roleWrites";
import { botApi, useBot } from "./store";
import type { CollabRole } from "./model";

/** 共享提交门不依赖弹窗的挂载状态。保留已确认的改动，随后复核目录。 */
export const roleChanges = roleWriter<CollabRole>({
  rows: () => useBot.getState().roles,
  create: body => botApi.createRole(body),
  update: (key, body) => botApi.updateRole(key, body),
  remove: key => botApi.deleteRole(key),
  changed: change => { void useBot.getState().loadRoles(change, !change); },
});
