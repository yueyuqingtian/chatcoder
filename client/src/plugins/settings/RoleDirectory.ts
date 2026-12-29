import { defineComponent, h } from "vue";
import { useBot } from "../../components/collaboration/store";
import { roleChanges } from "../../components/collaboration/roleWrites";
import type { CollabRole } from "../../components/collaboration/model";
import { notify } from "../../store/toast";
import { describeRole, symbol } from "../roleProjection";
import { roleDraft } from "../../../../frontend/src/core/roleWrites";
import { RoleSettings, type DirectoryPort } from "../../../../frontend/src/room-roles/Settings";
import type { RoleSelection } from "../../../../frontend/src/room-roles/RoleDialog";

function edit(role?: CollabRole): RoleSelection {
  return {
    kind: role ? "edit" : "create", label: role?.name ?? "", initial: roleDraft(role),
    save: async values => (await roleChanges.save(role, values)).name,
  };
}

/** 仅在用户选择角色分工后载入。与账号授权、常驻房间和其他页面不共享视图实例。 */
const entries = new WeakMap<CollabRole[], ReturnType<DirectoryPort["read"]>["items"]>();
function directory(rows: CollabRole[]) {
  let result = entries.get(rows);
  if (!result) {
    result = rows.map(item => ({
      role: describeRole(item),
      edit: () => edit(item),
      remove: item.is_builtin ? undefined : () => roleChanges.remove(item),
    }));
    entries.set(rows, result);
  }
  return result;
}

const port: DirectoryPort = {
  symbol,
  subscribe(receive) {
    const list = useBot.subscribe((next, before) => {
      if (next.roles !== before.roles || next.rolesLoading !== before.rolesLoading ||
        next.rolesIssue !== before.rolesIssue) receive();
    });
    const write = roleChanges.subscribe(receive);
    return () => { write(); list(); };
  },
  read() {
    const state = useBot.getState();
    return {
      items: directory(state.roles),
      loading: state.rolesLoading, busy: roleChanges.busy(), warning: state.rolesIssue,
    };
  },
  refresh: () => { void useBot.getState().loadRoles(); },
  create: () => edit(),
  success: message => notify.success(message),
};

export default defineComponent({
  name: "RoleDirectory",
  setup: () => () => h(RoleSettings, { port }),
});
