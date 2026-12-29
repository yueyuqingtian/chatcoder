/**
 * plan-20261216：按真实需要扩展到命中位置，后续定位复用已扫前缀。
 * 旧 findIndex 是从左找首个消息或合并轮命中；不能单取消息 Id，否则工具条目的合并轮会偏移。
 * 外层会话仍负责判断所需消息是否完整加载，缺页绝不因轮号相同而绕过补读。
 */
type Row = { kind: string; msg?: { id: number } };
type Entry =
  | { kind: "turn"; turnId: number | null; turnIds?: readonly number[]; items: readonly Row[] }
  | { kind: "standalone"; msg: { id: number } };

export function createMessageLocations(entries: readonly Entry[]) {
  let end = 0;
  const messages = new Map<number,number>(), turns = new Map<number,number>(), users = new Map<number,number>();
  function remember(map: Map<number,number>, id: number | null) {
    if (id != null && !Number.isNaN(id) && !map.has(id)) map.set(id,end);
  }
  function extend() {
    const entry = entries[end];
    if (entry.kind === "standalone") remember(messages, entry.msg.id);
    else {
      remember(turns, entry.turnId);
      if (entry.turnIds) for (const id of entry.turnIds) remember(turns, id);
      for (const item of entry.items) if (item.msg) {
        remember(messages, item.msg.id);
        if (item.kind === "user") remember(users, Number(item.msg.id));
      }
    }
    end++;
  }
  return {
    find(id: number | null, turn: number | null) {
      for (;;) {
        const m = id != null ? messages.get(id) : undefined;
        const t = turn != null ? turns.get(turn) : undefined;
        if (m !== undefined || t !== undefined) return Math.min(m ?? Infinity, t ?? Infinity);
        if (end === entries.length) return -1;
        extend();
      }
    },
    user(id: number) {
      while (end < entries.length && !users.has(id)) extend();
      return users.get(id) ?? -1;
    },
  };
}

/** 流式尾部只需要确认活跃轮是否入列，不需要分配完整的定位表。常见情况在尾项即命中。
 * 与正文语义一致：合并轮存在 turnIds 时以列表为准，后台可能仍在更新较早的轮次。 */
export function containsRunningTurn(entries: readonly Entry[], id: number | null | undefined): boolean {
  if (id == null) return false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const row = entries[i];
    if (row.kind !== "turn") continue;
    if (row.turnIds ? row.turnIds.includes(id) : row.turnId === id || (Number.isNaN(row.turnId) && Number.isNaN(id))) return true;
  }
  return false;
}
