import type { ChatState } from "./chat.contracts";

type View = Pick<ChatState, "runningTurnId" | "interruptedTurnId" | "turns">;
const terminal = new Set(["completed", "failed", "interrupted", "cancelled", "blocked", "awaiting_confirmation"]);

/**
 * POST 建轮和 WS 发布的顺序没有保证。仅为在途请求记录同会话已出现的轮次，
 * 不保存正文，绝不据此补发请求或把网络失败当发送成功。
 */
export class TurnReceipt {
  private started = new Set<number>();
  private ended = new Set<number>();
  private pairedTurn: number | undefined;
  readonly optimisticId: number;

  constructor(id: number) { this.optimisticId = id; }

  observe(event: string, payload: Record<string, unknown>) {
    const id = Number(payload.turn_id);
    if (!Number.isSafeInteger(id) || id <= 0) return;
    const status = event === "turn.updated" ? String(payload.status) : event.slice(5);
    if (status === "started" || status === "running") this.started.add(id);
    else if (terminal.has(status)) this.ended.add(id);
  }

  /** 只复用消息合并过程中一对一替换的占位符，不拿“最后一条消息”推断。 */
  paired(placeholder: number, id: number | null) {
    if (placeholder === this.optimisticId && id != null && id > 0) this.pairedTurn = id;
  }

  /** 权威端已经进入同一轮流程，不能再把它替换成“未开始”的 UI。 */
  witnessed(): boolean {
    const id = this.pairedTurn;
    return id != null && (this.started.has(id) || this.ended.has(id));
  }

  /** 明确停止、已结束或已被更新轮次取代时，HTTP 只能确定这次送达。 */
  superseded(id: number, view?: View) {
    if (this.ended.has(id)) return true;
    for (const started of this.started) if (started > id) return true;
    if (!view) return false;
    if (view.runningTurnId != null) return view.runningTurnId > id;
    if (view.interruptedTurnId === id) return true;
    return view.turns.some(t => t.id === id && terminal.has(t.status));
  }
}
