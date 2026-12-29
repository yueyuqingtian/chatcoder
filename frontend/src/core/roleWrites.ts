/** 设置角色目录、兼容版和房间内编辑器共用的提交门。
 * 只接受明确回执；更换页面不释放进行中的写入。这里不存放草稿、提示词或显示状态。
 */
export const ROLE_COLORS = [
  { value: "info", label: "海蓝" },
  { value: "accent", label: "主题色" },
  { value: "success", label: "翠绿" },
  { value: "warning", label: "琥珀" },
  { value: "purple", label: "丁香紫" },
  { value: "neutral", label: "中性灰" },
] as const;

export type RoleDraft = {
  name: string;
  description: string;
  responsibilities: string;
  system_prompt: string;
  color: typeof ROLE_COLORS[number]["value"];
  can_plan: boolean;
};
export type RoleRecord = RoleDraft & { id: number; key: string; is_builtin: boolean };

export type RoleIO<T extends RoleRecord> = {
  rows(): readonly T[];
  create(values: RoleDraft): Promise<T>;
  update(key: string, values: RoleDraft): Promise<T>;
  remove(key: string): Promise<boolean>;
  changed(change?: { saved: T } | { removed: T }): void;
};

export function roleDraft(row?: RoleRecord | null): RoleDraft {
  return {
    name: row?.name ?? "", description: row?.description ?? "",
    responsibilities: row?.responsibilities ?? "", system_prompt: row?.system_prompt ?? "",
    color: row?.color ?? "info", can_plan: row?.can_plan ?? false,
  };
}

export function matchingRoleValues(a: RoleDraft, b: RoleDraft): boolean {
  return a.name === b.name && a.description === b.description &&
    a.responsibilities === b.responsibilities && a.system_prompt === b.system_prompt &&
    a.color === b.color && a.can_plan === b.can_plan;
}

/** 服务端按 Unicode 码点限长。不要截断并悄悄保存半条执行指引。 */
function prepare(input: RoleDraft): RoleDraft {
  function checked(text: string, limit: number, label: string) {
    const value = text.trim();
    if (Array.from(value).length > limit) throw new Error(label + "最多 " + limit + " 个字符。");
    return value;
  }
  const name = checked(input.name, 60, "角色名称");
  if (!name) throw new Error("请填写角色名称。");
  if (!ROLE_COLORS.some(c => c.value === input.color) || typeof input.can_plan !== "boolean") {
    throw new Error("请检查徽标颜色和规划权限。");
  }
  return {
    name, description: checked(input.description, 240, "一句话定位"),
    responsibilities: checked(input.responsibilities, 1200, "核心职责范围"),
    system_prompt: checked(input.system_prompt, 4000, "角色执行提示词"),
    color: input.color, can_plan: input.can_plan,
  };
}

function hasId(row: RoleRecord | null | undefined): row is RoleRecord {
  return !!row && Number.isSafeInteger(row.id) && row.id > 0 &&
    typeof row.key === "string" && !!row.key.trim() && typeof row.is_builtin === "boolean";
}

function sameRole(a: RoleRecord, b: RoleRecord) {
  return a.id === b.id && a.key === b.key && a.is_builtin === b.is_builtin;
}

/** 仅页面内明确告诉用户核对的失败。未拿到有效回执不作为成功，避免同一弹窗误重发。 */
export class ReviewRoleError extends Error {
  readonly reviewRole = true;
}

export function roleWriter<T extends RoleRecord>(io: RoleIO<T>) {
  let busy = false;
  const listeners = new Set<() => void>();
  function signal(value: boolean) {
    busy = value;
    for (const fn of [...listeners]) fn();
  }
  async function one<R>(action: () => Promise<R>) {
    if (busy) throw new Error("另一个角色变更正在提交，请稍后再试。");
    try { signal(true); return await action(); }
    finally { signal(false); }
  }
  function verifyTarget(role: T) {
    const current = io.rows().filter(row => row.id === role.id || row.key === role.key);
    if (!hasId(role) || current.length !== 1 || !sameRole(current[0], role) ||
        !matchingRoleValues(current[0], role)) {
      throw new ReviewRoleError("角色信息已变化，请先核对角色列表。");
    }
  }
  function stillConsistent(original: T | null | undefined, saved: T) {
    // HTTP 往返期间可能另有目录读取。只接受原版本或恰好是同一回执的版本，不能以旧操作覆盖同名新角色。
    const matches = io.rows().filter(item => item.key === saved.key || item.id === saved.id);
    if (!matches.length) return !original;
    if (matches.length !== 1 || !sameRole(matches[0], saved)) return false;
    return matchingRoleValues(matches[0], saved) ||
      (!!original && matchingRoleValues(matches[0], original));
  }
  function uncertain(): never {
    io.changed();
    throw new ReviewRoleError("未收到对应的角色变更确认。已重新请求列表，请先核对，不要重复提交。");
  }
  async function receipt<R>(send: () => Promise<R>): Promise<R> {
    try { return await send(); }
    catch (error) {
      const status = (error as { status?: number } | null)?.status;
      // 409 / 422 等明确未写入的拒绝保留原稿供用户修正。断线、解析失败或 5xx 不暗示可以直接重发。
      if (typeof status === "number" && status >= 400 && status < 500 &&
          status !== 404 && status !== 408) throw error;
      return uncertain();
    }
  }
  return {
    busy: () => busy,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    save(original: T | null | undefined, input: RoleDraft) {
      return one(async () => {
        const values = prepare(input);
        if (original) verifyTarget(original);
        const before = io.rows();
        const saved = await receipt(() => original ? io.update(original.key, values) : io.create(values));
        if (!hasId(saved) || !matchingRoleValues(saved, values)) return uncertain();
        if (original ? !sameRole(original, saved) :
          saved.is_builtin || before.some(row => row.key === saved.key || row.id === saved.id)) return uncertain();
        if (!stillConsistent(original, saved)) return uncertain();
        io.changed({ saved });
        return saved;
      });
    },
    remove(role: T) {
      return one(async () => {
        verifyTarget(role);
        if (role.is_builtin) throw new Error("内置角色不可删除。");
        if (await receipt(() => io.remove(role.key)) !== true) return uncertain();
        const now = io.rows().filter(item => item.id === role.id || item.key === role.key);
        if (now.length && (now.length !== 1 || !sameRole(now[0], role) ||
            !matchingRoleValues(now[0], role))) return uncertain();
        io.changed({ removed: role });
      });
    },
  };
}
