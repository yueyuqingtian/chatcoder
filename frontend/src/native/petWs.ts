/**
 * plan-pet-realtime-1：新版桌宠专用 WebSocket 通道。
 *
 * 与老版 petEvents.ts 的差异：
 *  ① 会话级通道建立/重连时主动发送 sync.request(last_seq=0, cursor_generation=null)，
 *     触发 server-rs 立即补发 session.live 快照（任务运行途中打开或切换主任务时零等待恢复）；
 *  ② 增加轻量 ping 心跳保活（30s），避免空闲长连接被异常回收；
 *  ③ 保留代次令牌与先摘回调再关闭，杜绝切换主任务时的双连接/僵尸连接；
 *  ④ 支持注入 socketFactory 便于 Node 单测验证协议握手与竞态。
 */
export interface PetServerEvent {
  event: string;
  seq?: number;
  payload: Record<string, unknown>;
}

export const CONNECTED_EVENT = "__pet_connected";
export const RECONNECTED_EVENT = "__pet_session_reconnected";

const BASE_DELAY_MS = 1200;
const MAX_DELAY_MS = 15000;
const PING_INTERVAL_MS = 30000;

export interface SocketLike {
  readyState: number;
  onopen: ((ev: Event) => unknown) | null;
  onmessage: ((ev: MessageEvent) => unknown) | null;
  onclose: ((ev: CloseEvent) => unknown) | null;
  onerror: ((ev: Event) => unknown) | null;
  send(data: string): void;
  close(): void;
}

const WS_OPEN = 1;
const defaultSocketFactory = (url: string): SocketLike => new WebSocket(url);

function normalizePort(port: number): number {
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
}

export class PetGlobalWs {
  private ws: SocketLike | null = null;
  private handlers = new Set<(e: PetServerEvent) => void>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private attempt = 0;
  private closed = true;
  private port = 0;
  private gen = 0;

  constructor(private readonly createSocket: (url: string) => SocketLike = defaultSocketFactory) {}

  connect(port: number) {
    const nextPort = normalizePort(port);
    if (!nextPort) return;
    if (!this.closed && this.port === nextPort && this.ws) return;
    this.close();
    this.port = nextPort;
    this.closed = false;
    this.attempt = 0;
    this.gen++;
    this.open(this.gen);
  }

  private open(gen: number) {
    if (this.closed || !this.port || gen !== this.gen) return;
    let sock: SocketLike;
    try {
      sock = this.createSocket(`ws://127.0.0.1:${this.port}/ws/global`);
    } catch {
      this.scheduleReconnect(gen);
      return;
    }
    this.ws = sock;
    sock.onopen = () => {
      if (gen !== this.gen || this.ws !== sock) return;
      this.attempt = 0;
      this.startPing(sock, gen);
      this.emit({ event: CONNECTED_EVENT, payload: {} });
    };
    sock.onmessage = (e) => {
      if (gen !== this.gen || this.ws !== sock) return;
      if (typeof e.data !== "string") return;
      try {
        const data = JSON.parse(e.data) as PetServerEvent;
        if (data && typeof data.event === "string" && data.event !== "pong") {
          this.emit({ event: data.event, seq: data.seq, payload: data.payload || {} });
        }
      } catch {
        // 忽略损坏帧，不影响后续实时流
      }
    };
    sock.onclose = () => {
      if (gen !== this.gen || this.ws !== sock) return;
      this.stopPing();
      this.ws = null;
      this.scheduleReconnect(gen);
    };
    sock.onerror = () => {};
  }

  private startPing(sock: SocketLike, gen: number) {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (gen !== this.gen || this.ws !== sock || sock.readyState !== WS_OPEN) return;
      try { sock.send(JSON.stringify({ event: "ping", payload: {} })); } catch { /* 交由 onclose 重连 */ }
    }, PING_INTERVAL_MS);
  }

  private stopPing() {
    if (this.pingTimer != null) { clearInterval(this.pingTimer); this.pingTimer = null; }
  }

  private scheduleReconnect(gen: number) {
    if (this.closed || gen !== this.gen) return;
    this.attempt++;
    const delay = Math.min(BASE_DELAY_MS * 2 ** (this.attempt - 1), MAX_DELAY_MS) + Math.random() * 400;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.open(gen);
    }, delay);
  }

  private emit(ev: PetServerEvent) {
    this.handlers.forEach((h) => h(ev));
  }

  on(handler: (e: PetServerEvent) => void) {
    this.handlers.add(handler);
    return () => { this.handlers.delete(handler); };
  }

  close() {
    this.closed = true;
    this.gen++;
    this.stopPing();
    if (this.retryTimer != null) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    const sock = this.ws;
    this.ws = null;
    if (!sock) return;
    sock.onopen = null;
    sock.onmessage = null;
    sock.onclose = null;
    sock.onerror = null;
    try { sock.close(); } catch { /* 忽略关闭竞态 */ }
  }

  get connected() {
    return this.ws?.readyState === WS_OPEN;
  }
}

export class PetSessionWs {
  private ws: SocketLike | null = null;
  private handlers = new Set<(e: PetServerEvent) => void>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private attempt = 0;
  private closed = true;
  private port = 0;
  private sessionId = 0;
  private gen = 0;
  private everOpen = false;

  constructor(private readonly createSocket: (url: string) => SocketLike = defaultSocketFactory) {}

  /** 切换监听会话；同会话同端口且连接健在时保持幂等。 */
  watch(sessionId: number, port: number) {
    const nextPort = normalizePort(port);
    if (!Number.isSafeInteger(sessionId) || sessionId <= 0 || !nextPort) {
      this.disconnect();
      return;
    }
    if (!this.closed && this.sessionId === sessionId && this.port === nextPort && this.ws) return;
    this.teardown();
    this.sessionId = sessionId;
    this.port = nextPort;
    this.closed = false;
    this.attempt = 0;
    this.everOpen = false;
    this.gen++;
    this.open(this.gen);
  }

  private teardown() {
    this.stopPing();
    if (this.retryTimer != null) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    const sock = this.ws;
    this.ws = null;
    if (!sock) return;
    sock.onopen = null;
    sock.onmessage = null;
    sock.onclose = null;
    sock.onerror = null;
    try { sock.close(); } catch { /* 忽略关闭竞态 */ }
  }

  private open(gen: number) {
    if (this.closed || !this.sessionId || !this.port || gen !== this.gen) return;
    let sock: SocketLike;
    try {
      sock = this.createSocket(`ws://127.0.0.1:${this.port}/ws/sessions/${this.sessionId}`);
    } catch {
      this.scheduleReconnect(gen);
      return;
    }
    this.ws = sock;
    sock.onopen = () => {
      if (gen !== this.gen || this.ws !== sock) return;
      this.attempt = 0;
      this.startPing(sock, gen);
      // 主动发起 cursor 协商 reset_only=true，促使 server-rs 立即下发 session.live 快照，
      // 消除中途打开桌宠或切换主任务时等待下一帧增量的空白期。
      try {
        sock.send(JSON.stringify({
          event: "sync.request",
          payload: { last_seq: 0, cursor_generation: null },
        }));
      } catch { /* 交由后续实时帧或重连兜底 */ }
      if (this.everOpen) {
        this.emit({ event: RECONNECTED_EVENT, payload: { session_id: this.sessionId } });
      }
      this.everOpen = true;
    };
    sock.onmessage = (e) => {
      if (gen !== this.gen || this.ws !== sock) return;
      if (typeof e.data !== "string") return;
      try {
        const data = JSON.parse(e.data) as PetServerEvent;
        if (data && typeof data.event === "string" && data.event !== "pong") {
          this.emit({ event: data.event, seq: data.seq, payload: data.payload || {} });
        }
      } catch {
        // 忽略非法帧
      }
    };
    sock.onclose = () => {
      if (gen !== this.gen || this.ws !== sock) return;
      this.stopPing();
      this.ws = null;
      this.scheduleReconnect(gen);
    };
    sock.onerror = () => {};
  }

  private startPing(sock: SocketLike, gen: number) {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (gen !== this.gen || this.ws !== sock || sock.readyState !== WS_OPEN) return;
      try { sock.send(JSON.stringify({ event: "ping", payload: {} })); } catch { /* 交由 onclose 重连 */ }
    }, PING_INTERVAL_MS);
  }

  private stopPing() {
    if (this.pingTimer != null) { clearInterval(this.pingTimer); this.pingTimer = null; }
  }

  private scheduleReconnect(gen: number) {
    if (this.closed || gen !== this.gen) return;
    this.attempt++;
    const delay = Math.min(BASE_DELAY_MS * 2 ** (this.attempt - 1), MAX_DELAY_MS) + Math.random() * 400;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.open(gen);
    }, delay);
  }

  private emit(ev: PetServerEvent) {
    this.handlers.forEach((h) => h(ev));
  }

  on(handler: (e: PetServerEvent) => void) {
    this.handlers.add(handler);
    return () => { this.handlers.delete(handler); };
  }

  disconnect() {
    this.closed = true;
    this.gen++;
    this.teardown();
    this.sessionId = 0;
    this.everOpen = false;
  }

  get currentSessionId() {
    return this.sessionId;
  }
}

export const petGlobalWs = new PetGlobalWs();
export const petSessionWs = new PetSessionWs();
