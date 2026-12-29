/** 只调度整个协作目录的 GET，不承接写命令。后台通知、聚焦与显式核对可共用一次后续读取。 */
export function directoryReader(read: (superseded: () => boolean) => Promise<boolean>) {
  let busy = false;
  let following: Promise<boolean> | undefined;
  let finish: ((ok: boolean) => void) | undefined;
  async function start(): Promise<boolean> {
    busy = true;
    try {
      // 第一次核对尚未返回就收到了新的状态通知，不应把旧值作为已确认结果。
      return await read(() => !!following);
    } finally {
      const resolve = finish;
      following = finish = undefined;
      if (resolve) void start().then(resolve, () => resolve(false));
      else busy = false;
    }
  }
  return function request() {
    if (!busy) return start();
    return following ??= new Promise<boolean>(resolve => { finish = resolve; });
  };
}

type Row = { id: number; project: number; updated: number; members: readonly { agent: string }[] };

function valid(row: Row) {
  return Number.isSafeInteger(row?.id) && Number.isSafeInteger(row.project) && Number.isFinite(row.updated) &&
    Array.isArray(row.members) && row.members.every(member => typeof member?.agent === "string");
}

/** 只更新已有的同项目房间。不让迟到推送撤销保存或复活已移除的房间。 */
export function patchDirectory<T extends Row>(rows: T[], incoming: T): T[] {
  if (!valid(incoming)) return rows;
  const at = rows.findIndex(row => row.id === incoming.id);
  if (at < 0) return rows;
  const current = rows[at];
  if (current === incoming || current.project !== incoming.project || current.updated > incoming.updated) return rows;
  const next = rows.slice();
  next[at] = incoming;
  return next;
}

/**
 * 列表和房间推送不是同一通道。旧的 GET 不能撤回更新的推送，即便二者时间戳相同；
 * 下一次独立 GET 若仍缺少该房间，才按真实移除处理。只在并发写入时建第二个索引。
 */
export function reconcileDirectory<T extends Row>(opened: T[], current: T[], incoming: T[]): T[] {
  if (!Array.isArray(incoming)) throw new Error("未收到有效的会话列表。");
  const now = new Map(current.map(row => [row.id, row]));
  const prior = current === opened ? undefined : new Map(opened.map(row => [row.id, row]));
  const seen = new Set<number>();
  const rows = incoming.map(row => {
    if (!valid(row) || seen.has(row.id)) throw new Error("协作列表不完整，请刷新后核对。");
    seen.add(row.id);
    const live = now.get(row.id);
    if (!live) return row;
    if (live.project !== row.project) throw new Error("协作所属项目发生变化，请刷新后核对。");
    const changed = prior && prior.get(row.id) !== live;
    if (live.updated > row.updated || (live.updated === row.updated && changed)) return live;
    return row;
  });
  if (prior) {
    for (const row of current) {
      if (!seen.has(row.id) && prior.get(row.id) !== row) rows.push(row);
    }
  }
  return rows;
}
