/** WebSocket 客户端：连接会话通道，接收实时事件。
 *
 * v1.0: 指数退避重连 + 断线补偿 + handler 清理。
 * v2.1: 会话级事件序号跟踪（lastSeq），重连后发 sync.request 补发断线期间事件。
 * v2.2: 只派发当前 socket 的事件——旧连接 close() 前已入队的迟到消息不得串到新会话。
 */

import { SessionCursor } from "./sessionCursor.ts";

export interface ServerEvent {
  event: string;
  seq?: number;
  payload: Record<string, unknown>;
  /** plan-549-2281 复盘：该事件是否属于「重连/进会话时的补发批次」。
   *
   *  补发（sync.request → sync.response 之间缓存的那批事件）由 WsClient 在派发前统一打标，
   *  消费侧（store）据此判定「这条是旧数据的重放」还是「这条是实时事件」。
   *  此前 store 靠「切回会话后 1 秒内一律忽略增量」的时间窗保护，把同窗口内到达的
   *  真实 token/thinking 增量也一起丢了（文字停一秒后突然跳出）。
   *
   *  仅新增可选字段：既有的 event / seq / payload 语义与 WsClient 的方法签名不变，
   *  不识别本字段的消费方照旧工作。 */
  replay?: boolean;
}

type Handler = (event: ServerEvent) => void;

const _BASE_DELAY = 2000;
const _MAX_DELAY = 30000;
const _MAX_JITTER = 1000;

/** plan-568-2333：服务端不写入补偿缓冲的高频流式增量（见 gateway/ws.py 的
 *  _STREAM_NO_BUFFER_EVENTS）。补发批次里不可能出现这些事件，因此同一窗口内收到的
 *  一定是实时增量，不能按重放处理——否则切回运行中会话时文字会停住、然后整段跳出。 */
const _REALTIME_ONLY_EVENTS = new Set(["token.delta", "thinking.delta", "approval.explain.delta"]);

export class WsClient {
  private ws: WebSocket | null = null;
  private handlers: Set<Handler> = new Set();
  private reconnectTimer: number | null = null;
  private reconnectAttempt = 0;
  private currentSessionId: number | null = null;
  private intentionalClose = false;
  /** 会话级事件序号（断线补偿：重连后请求补发 seq > lastSeq 的事件） */
  private lastSeq = 0;
  /** plan-20261025-shell（需求 10）：补发阶段——从发出 sync.request 到收到 sync.response。
   *  进会话时 lastSeq=0，服务端会把缓冲里本会话的全部历史事件（最多 500 条）逐条补发；
   *  此前每条都在单独的 onmessage 任务里派发、各自渲染一帧，界面就按时间线把整段工作「重演」一遍：
   *  工具行逐个冒出、输入框随提问事件切成提问卡又切回、审批卡闪一下，最后才落到底部的回复。
   *  现在补发期间先缓存，收到 sync.response 后在同一个任务里按序一次派发——处理逻辑与顺序完全不变，
   *  React 18 会把这一串 store 更新合并成一次渲染，界面直接落到终态。 */
  private syncing = false;
  private syncBuffer: ServerEvent[] = [];
  /** 用全局 setTimeout（不经 window）：WsClient 也在 Node 单测里跑，那里的 window 只是桩对象 */
  private syncTimer: ReturnType<typeof setTimeout> | null = null;

  private selection = 0;
  private cursor?: SessionCursor;
  private cursorAttempt?: ReturnType<SessionCursor["begin"]>;
  private onCursorDisconnect?: () => void;

  confirmCursorSnapshot() { this.cursor?.confirmSnapshot(); }

  connect(sessionId: number, cursorOptions?: { onDisconnect: () => void }) {
    this.disconnect();
    this.cursor = cursorOptions ? new SessionCursor() : undefined;
    this.onCursorDisconnect = cursorOptions?.onDisconnect;
    this.currentSessionId = sessionId;
    this.intentionalClose = false;
    this.reconnectAttempt = 0;
    this.lastSeq = 0;
    this._doConnect(sessionId);
  }

  private _doConnect(sessionId: number) {
    const selection = this.selection;
    // 桌面版直连后端;网页版走同源代理
    // v6.4: 开发模式直连后端，绕过 vite ws 代理
    // v2.1: 打包版端口由主进程透传（getBackendPort），端口冲突自动换空闲端口
    const isElectron = typeof window !== "undefined" && Boolean((window as Window).chatcoderAPI);
    // v2.2: 防御性访问 import.meta.env（非 Vite 环境如 Node 测试/打包变体下 env 不存在）
    const isDev = Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV);
    const devPort = Number((import.meta as { env?: { VITE_API_PORT?: string } }).env?.VITE_API_PORT) || 12973;
    const portPromise = isElectron
      ? (window as Window).chatcoderAPI?.getBackendPort?.() ?? Promise.resolve(12973)
      : Promise.resolve(devPort);
    void portPromise
      .then((port) => {
        // v2.2: 端口解析期间若已切换会话，丢弃旧会话的连接（避免打开旧通道）
        if (this.selection !== selection || this.currentSessionId !== sessionId) return;
        if (!Number.isFinite(port) || port <= 0) port = 12973;
        const wsUrl = (isElectron || isDev)
          ? `ws://127.0.0.1:${port}/ws/sessions/${sessionId}`
          : `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws/sessions/${sessionId}`;
        this._open(sessionId, wsUrl);
      })
      .catch(() => {
        if (this.selection !== selection || this.currentSessionId !== sessionId) return;
        const wsUrl = `ws://127.0.0.1:12973/ws/sessions/${sessionId}`;
        this._open(sessionId, wsUrl);
      });
  }

  private _open(sessionId: number, wsUrl: string) {
    const sock = new WebSocket(wsUrl);
    this.ws = sock;

    sock.onopen = () => {
      // 只处理当前连接的会话（切换/重连后旧 socket 的 onopen 忽略）
      if (this.ws !== sock || this.currentSessionId !== sessionId) return;
      // v1.0: 重连成功，重置计数
      this.reconnectAttempt = 0;
      // v2.1: 断线补偿——请求补发 lastSeq 之后的事件
      if (this.cursor) {
        this.cursorAttempt = this.cursor.begin(
          frame => { for (const handler of [...this.handlers]) {
            if (this.ws !== sock) break;
            try { handler(frame); }
            catch {
              // A consumer did not apply this batch. Never carry its cursor forward.
              this.cursor?.invalidate();
              this.cursorAttempt?.close();
              sock.close();
              break;
            }
          }},
          () => { if (this.ws === sock) sock.close(); },
        );
        this.send("sync.request", this.cursorAttempt.payload);
        return;
      }
      this.beginSync();
      this.send("sync.request", { last_seq: this.lastSeq });
    };

    sock.onmessage = (e) => {
      // v2.2: 只派发当前 socket 的事件——切会话/重连后，旧连接在 close() 前
      // 已收到但尚未派发的消息（事件循环中排队的 macrotask）会被浏览器继续回调，
      // 若放行会把旧会话的 turn.completed/session.completed 等事件串到新会话，
      // 导致"新会话刚发消息，运行态却被旧会话结束事件清掉"。
      if (this.ws !== sock || this.currentSessionId !== sessionId) return;
      try {
        const data = JSON.parse(e.data) as ServerEvent;
        if (this.cursor) {
          if (typeof data?.event === "string" && data.payload && typeof data.payload === "object"
              && (data.payload.session_id == null || data.payload.session_id === sessionId))
            this.cursorAttempt?.receive(data);
          return;
        }
        // plan-20261101-performance：服务端重启后 seq 从零开始，重同步时重建本地基线。
        if (data.event === "sync.response" && data.payload.reset_required && typeof data.payload.current_seq === "number") {
          this.lastSeq = data.payload.current_seq;
        }
        // v2.1: 推进事件序号（sync.response 的 seq=0 不参与推进）
        if (typeof data.seq === "number" && data.seq > this.lastSeq) {
          this.lastSeq = data.seq;
        }
        if (this.syncing) {
          // 补发阶段：先缓存，结束帧到达时连同它一起按序派发
          if (data.event === "sync.response") this.finishSync(data);
          else this.syncBuffer.push(data);
          return;
        }
        this.handlers.forEach((h) => h(data));
      } catch {
        // ignore invalid
      }
    };

    sock.onclose = () => {
      // v1.0: 指数退避重连 + 随机抖动
      if (this.intentionalClose) return;
      // v2.2: 旧连接（已被切换/替换）的 close 事件不触发重连
      if (this.ws !== sock || this.currentSessionId !== sessionId) return;
      // 补发途中断线：已收到的事件照常派发（lastSeq 已越过它们，重连后不会再补）
      if (this.cursor) {
        this.cursorAttempt?.close();
        this.cursorAttempt = undefined;
        this.ws = null;
        this.onCursorDisconnect?.();
      } else if (this.syncing) this.finishSync();
      const selection = this.selection;
      this.reconnectAttempt++;
      const delay = Math.min(
        _BASE_DELAY * Math.pow(2, this.reconnectAttempt - 1),
        _MAX_DELAY
      ) + Math.random() * _MAX_JITTER;
      this.reconnectTimer = window.setTimeout(() => {
        if (this.selection === selection && this.currentSessionId === sessionId) {
          this._doConnect(sessionId);
        }
      }, delay);
    };
  }

  /** 进入补发阶段；兜底计时：旧后端或丢帧时结束帧可能不来，到点照常派发已缓存的事件 */
  private beginSync() {
    this.syncing = true;
    this.syncBuffer = [];
    if (this.syncTimer != null) clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      if (this.syncing) this.finishSync();
    }, 3000);
  }

  /** 结束补发阶段：在同一个任务里按序派发缓存事件（tail = 结束帧本身，排在最后） */
  private finishSync(tail?: ServerEvent) {
    if (this.syncTimer != null) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.syncing = false;
    const batch = this.syncBuffer;
    this.syncBuffer = [];
    if (tail) batch.push(tail);
    /* plan-549-2281 复盘：给补发批次逐条打上 replay 标记。
     * 消费侧不再用「切回会话后 1 秒内忽略增量」这种时间窗去盖补发——
     * 那个窗口会把同期间到达的**实时**增量一起丢掉。有了批次标记，判定与时间无关：
     * 批次内的事件带 replay=true，批次结束后派发的一律不带。
     * 注意只改副本字段，不改事件名 / payload / seq 语义。 */
    for (const ev of batch) {
      // plan-568-2333：只给「可能来自补偿缓冲」的事件打标。高频流式增量服务端不写入
      // 补偿缓冲（_STREAM_NO_BUFFER_EVENTS），批次里出现的一定是本窗口内的实时事件，
      // 打上 replay 会被 store 当成重放丢弃（切回运行中会话时文字停住再整段跳出）。
      if (ev.event !== "sync.response" && !_REALTIME_ONLY_EVENTS.has(ev.event)) ev.replay = true;
    }
    for (const ev of batch) this.handlers.forEach((h) => h(ev));
  }

  disconnect() {
    this.selection++;
    this.cursorAttempt?.close();
    this.cursorAttempt = this.cursor = this.onCursorDisconnect = undefined;
    this.intentionalClose = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    // 主动断开（切会话）：缓存的补发事件属于旧会话，直接丢弃
    if (this.syncTimer != null) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.syncing = false;
    this.syncBuffer = [];
    this.ws?.close();
    this.ws = null;
    this.currentSessionId = null;
    this.lastSeq = 0;
    // v1.0: 清理所有 handler，避免累积泄漏
    this.handlers.clear();
  }

  send(event: string, payload: Record<string, unknown>) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ event, payload }));
    }
  }

  on(handler: Handler) {
    this.handlers.delete(handler);  // v4.5: 先删除确保不重复注册
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  get connected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }
}

export const wsClient = new WsClient();

/**
 * 全局状态客户端（v37）：连接 /ws/global，接收跨会话状态事件。
 *
 * 会话级 WsClient 只为「当前聚焦会话」派发事件（切会话即 disconnect 重建），
 * 因此后台会话的 session.completed / turn.completed 前端收不到——
 * 侧栏 has_running 一直停在 sendTurn 乐观置的 true，只能靠整表刷新修正。
 *
 * 本类与会话级客户端完全解耦：不共享 lastSeq、不共享 handlers、不影响
 * ws-concurrency 测试断言的会话级隔离语义。只做指数退避重连与 handler 派发。
 */
export class GlobalWsClient {
  private ws: WebSocket | null = null;
  private handlers: Set<Handler> = new Set();
  /** plan-20261015-browser-agent：每次（重）连上时回调——内置浏览器宿主借此重新登记 */
  private openHandlers: Set<() => void> = new Set();
  private reconnectTimer: number | null = null;
  private reconnectAttempt = 0;
  private intentionalClose = false;

  connect() {
    if (this.ws) return;
    this.intentionalClose = false;
    this.reconnectAttempt = 0;
    this._doConnect();
  }

  private _doConnect() {
    const isElectron = typeof window !== "undefined" && Boolean((window as Window).chatcoderAPI);
    const isDev = Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV);
    const devPort = Number((import.meta as { env?: { VITE_API_PORT?: string } }).env?.VITE_API_PORT) || 12973;
    const portPromise = isElectron
      ? (window as Window).chatcoderAPI?.getBackendPort?.() ?? Promise.resolve(12973)
      : Promise.resolve(devPort);
    void portPromise
      .then((port) => {
        if (this.ws) return;
        if (!Number.isFinite(port) || port <= 0) port = 12973;
        const wsUrl = (isElectron || isDev)
          ? `ws://127.0.0.1:${port}/ws/global`
          : `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws/global`;
        this._open(wsUrl);
      })
      .catch(() => {
        if (this.ws) return;
        this._open(`ws://127.0.0.1:12973/ws/global`);
      });
  }

  private _open(wsUrl: string) {
    const sock = new WebSocket(wsUrl);
    this.ws = sock;

    sock.onopen = () => {
      if (this.ws !== sock) return;
      this.reconnectAttempt = 0;
      this.openHandlers.forEach((h) => { try { h(); } catch { /* 回调异常不影响连接 */ } });
    };

    sock.onmessage = (e) => {
      if (this.ws !== sock) return;
      try {
        const data = JSON.parse(e.data) as ServerEvent;
        this.handlers.forEach((h) => h(data));
      } catch {
        // ignore invalid
      }
    };

    sock.onclose = () => {
      if (this.intentionalClose) return;
      if (this.ws !== sock) return;
      this.ws = null;
      this.reconnectAttempt++;
      const delay = Math.min(
        _BASE_DELAY * Math.pow(2, this.reconnectAttempt - 1),
        _MAX_DELAY,
      ) + Math.random() * _MAX_JITTER;
      this.reconnectTimer = window.setTimeout(() => {
        if (!this.intentionalClose) this._doConnect();
      }, delay);
    };
  }

  disconnect() {
    this.intentionalClose = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
    this.ws = null;
    this.handlers.clear();
  }

  on(handler: Handler) {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  /** 连上（含重连）时回调；若当前已连上会立即回调一次。 */
  onOpen(handler: () => void) {
    this.openHandlers.add(handler);
    if (this.ws?.readyState === WebSocket.OPEN) handler();
    return () => this.openHandlers.delete(handler);
  }

  /** plan-20261015-browser-agent：全局通道此前只收不发；内置浏览器宿主经它回传执行结果。 */
  send(event: string, payload: Record<string, unknown>): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify({ event, payload }));
      return true;
    } catch {
      return false;
    }
  }

  get connected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }
}

export const globalWsClient = new GlobalWsClient();
