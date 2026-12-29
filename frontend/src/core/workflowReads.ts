/** 按会话或程序合并读。多个挂载点共享在途请求；事件通知使旧请求失效并至多排一次尾读。
 * 不做永久缓存：最后一次完成即移出 Map，断线重连和手动重进仍会拉取真实状态。
 */
export function workflowReads() {
  type Batch = { promise: Promise<void>; repeat: boolean };
  const active = new Map<number, Batch>();
  return {
    read(id: number, task: (current: () => boolean) => Promise<void>, refresh = false) {
      const pending = active.get(id);
      if (pending) {
        if (refresh) pending.repeat = true;
        return pending.promise;
      }
      const batch: Batch = { promise: Promise.resolve(), repeat: false };
      const live = () => active.get(id) === batch;
      const pull = async () => {
        try {
          do {
            batch.repeat = false;
            await task(() => live() && !batch.repeat);
          } while (live() && batch.repeat);
        } finally {
          if (live()) active.delete(id);
        }
      };
      active.set(id, batch);
      batch.promise = pull();
      return batch.promise;
    },
    /** 已经收到了更新的写入快照，旧读不能把状态盖回。 */
    supersede(id: number) {
      // 已收到更新事件的批次自行丢弃旧回包并补一次；写回不能吞掉这一事件。
      if (!active.get(id)?.repeat) active.delete(id);
    },
  };
}

export type WorkflowStamp = {
  id: number; session_id: number; status: string;
  last_seq: number; plan_rev: number; updated_at: string | null;
};
const known = (value: number) => Number.isSafeInteger(value) && value >= 0;
export function workflowOlder(a: WorkflowStamp, b: WorkflowStamp) {
  // 不依赖客户端本地时钟。保留老库没有版本号的情形；此时仅由请求代次和写回顺序裁决。
  if (known(a.plan_rev) && known(b.plan_rev) && a.plan_rev !== b.plan_rev)
    return a.plan_rev < b.plan_rev;
  return known(a.last_seq) && known(b.last_seq) && a.last_seq < b.last_seq;
}
export function sameWorkflow(a?: WorkflowStamp, b?: WorkflowStamp) {
  return !!a && !!b && a.id === b.id && a.session_id === b.session_id &&
    a.status === b.status && a.plan_rev === b.plan_rev && a.last_seq === b.last_seq &&
    a.updated_at === b.updated_at;
}
