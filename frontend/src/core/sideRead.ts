/** 每个侧聊 socket 有且只有一个结果刷新的时钟。只合并幂等 GET，不排队重放写操作。 */
type Timer={arm(callback:()=>void,wait:number):number;clear(id:number):void};
const normal:Timer={arm:(cb,wait)=>window.setTimeout(cb,wait),clear:id=>window.clearTimeout(id)};
export function resultRefresh(read:()=>Promise<void>,clock=normal){
  let timer:number|undefined;
  let running=false,dirty=false,ended=false;
  function arm(){
    if(ended||running||!dirty||timer!==undefined)return;
    timer=clock.arm(drain,450);
  }
  async function drain(){
    timer=undefined;
    if(!dirty||ended||running)return;
    dirty=false;running=true;
    try{await read();}
    finally{running=false;arm();}
  }
  function cancel(){
    dirty=false;
    if(timer!==undefined)clock.clear(timer);
    timer=undefined;
  }
  return {
    poke(){if(!ended){dirty=true;arm();}},
    cancel,
    close(){ended=true;cancel();},
  };
}

/** 快照优先，同时只保留读取期间（而非读取之前）由 WS 或本机追加且快照中没有的消息。
 *  不复活旧删除或回滚消息；如果有相同 id 的新快照，优先使用服务端版本。 */
export function restoreTail<T extends {id:number;session_id:number}>(
  sid:number,atStart:readonly T[],now:readonly T[],fetched:T[],
){
  const snapshot=fetched.every(m=>m.session_id===sid)?fetched:fetched.filter(m=>m.session_id===sid);
  if(now===atStart||now.length===0)return snapshot;
  const present=new Set(snapshot.map(m=>m.id));
  for(const message of atStart)present.add(message.id);
  const extra:T[]=[];
  for(const message of now){
    if(message.session_id===sid&&!present.has(message.id)){
      extra.push(message);
      present.add(message.id);
    }
  }
  return extra.length?[...snapshot,...extra]:snapshot;
}

type Frame = { arm(fn: () => void): number; cancel(handle: number): void };
type Deltas = Record<number, string>;
const frame: Frame = {
  arm: fn => window.requestAnimationFrame(fn),
  cancel: id => window.cancelAnimationFrame(id),
};

/** 同一侧聊的一帧只做一次外部状态发布；同步终态和消息边界先冲刷，断开时取消。 */
export function sideDeltas(publish: (body: Deltas, thought: Deltas) => void, clock = frame) {
  let body: Deltas = {}, thought: Deltas = {};
  let handle: number | undefined;
  let bytes = 0, count = 0, closed = false;
  function flush() {
    if (handle !== undefined) clock.cancel(handle);
    handle = undefined;
    if (!count || closed) return;
    const text = body, thinking = thought;
    body = {};
    thought = {};
    bytes = count = 0;
    publish(text, thinking);
  }
  return {
    push(key: number, delta: string, thinking = false) {
      if (!delta || closed) return;
      const dest = thinking ? thought : body;
      dest[key] = (dest[key] ?? "") + delta;
      bytes += delta.length;
      // 后台窗口暂停动画帧，限制未发布片段的体量。
      if (++count >= 256 || bytes >= 65536) flush();
      else if (handle === undefined) handle = clock.arm(() => { handle = undefined; flush(); });
    },
    flush,
    close() {
      closed = true;
      if (handle !== undefined) clock.cancel(handle);
      handle = undefined;
      body = {};
      thought = {};
    },
  };
}

export function appendDeltas(current: Deltas, incoming: Deltas) {
  const keys = Object.keys(incoming);
  if (!keys.length) return current;
  const next = { ...current };
  for (const key of keys) {
    const id = Number(key);
    next[id] = (current[id] ?? "") + incoming[id];
  }
  return next;
}

type Resident = {
  loaded: boolean; isRunning: boolean; runningTurnId: number | null; turnStatus: string | null;
  contextDraft: string; modeReceipt?: unknown; pendingApproval: unknown; approvalQueue: readonly unknown[];
  streamingBuffers: Deltas; thinkingBuffers: Deltas; error: unknown;
  messages: readonly { id: number }[]; turns: readonly { status: string }[];
};
const done = new Set(["completed", "failed", "interrupted", "cancelled", "stopped"]);

/** 最后一个视图释放后，只有明确已结束、无未决数据的历史可以丢弃；引用草稿独立保留。 */
export function closedSide<T extends Resident>(c: T) {
  if (!c.loaded || c.isRunning || c.runningTurnId !== null || c.turnStatus || c.error ||
      c.pendingApproval || c.approvalQueue.length || c.modeReceipt ||
      Object.keys(c.streamingBuffers).length || Object.keys(c.thinkingBuffers).length ||
      c.turns.some(row => !done.has(row.status)) || c.messages.some(row => row.id <= 0)) return c;
  return c.contextDraft ? { ...c, loaded: false, messages: [], turns: [] } : null;
}
