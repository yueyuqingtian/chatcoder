import { appendDeltas, closedSide, resultRefresh, restoreTail, sideDeltas } from "../../../frontend/src/core/sideRead";
import {draftOwner} from "./drafts";
/** 侧边会话状态仓库（plan-20261017-side-session P2）。
 *
 * 侧边会话是主会话的子会话：它是一个完整会话，turn 流水线与工具调用和主会话一致。
 * 本仓库只为「右侧面板里的一个子会话」保存视图状态（消息、turn、流式缓冲、审批），
 * 与主聊天仓库（chat.ts）完全隔离：主对话的任何代码路径都不会读到侧边的状态，反之亦然。
 *
 * 数据来源：
 *  - 打开时：REST 拉取消息与 turn（以数据库为准）；
 *  - 运行中：该子会话自己的 WebSocket 事件（流式增量写入缓冲，turn 相关事件触发 REST 对账）。
 * turn 的运行状态始终以 turn 列表为准（running 即运行中），事件只作为刷新信号，避免事件乱序导致状态漂移。 */
import { questionAttachmentRefs, rejectQuestionSubmission, type QuestionAttachments } from "./questionDrafts";
import { create } from "zustand";
import { api, type ComposerRefOut, type MessageOut, type TurnOut } from "../api/client";
import { WsClient } from "../api/ws";
import { pendingActions } from "./pendingInteractions";

export interface SideApproval { approvalId: string; detail: Record<string, unknown> }

export interface SideConvo {
  sessionId: number;
  loaded: boolean;
  /** 仅含本桶已由服务明确确认切回 agent 的轮次，不记录计划正文，不广播。 */
  modeReceipt?:{turnId:number};
  messages: MessageOut[];
  turns: TurnOut[];
  streamingBuffers: Record<number, string>;
  thinkingBuffers: Record<number, string>;
  runningTurnId: number | null;
  isRunning: boolean;
  turnStatus: string | null;
  /** 待随下一条提问发送的主对话上下文（由面板「引用主对话」写入，发送后清空） */
  contextDraft: string;
  approvalQueue: SideApproval[];
  pendingApproval: SideApproval | null;
  error: string | null;
}

export interface SendSidePayload {
  content: string;
  attachments?: Record<string, unknown>[];
  reasoningEffort?: string;
  mode?: string | null;
  modelId?: number | null;
  refs?: ComposerRefOut[];
  /** 仅控制本地侧栏草稿消费，不传给服务端。 */
  fromHistory?: boolean;
}

interface SideChatState {
  convos: Record<number, SideConvo>;
  openSide: (sessionId: number) => Promise<void>;
  closeSide: (sessionId: number) => void;
  forgetSide: (sessionId:number)=>void;
  confirmSideMode:(sessionId:number,turnId:number)=>void;
  refreshSide: (sessionId: number) => Promise<void>;
  sendSide: (sessionId: number, payload: SendSidePayload) => Promise<number | null>;
  stopSide: (sessionId: number) => Promise<void>;
  respondSide: (sessionId: number, approvalId: string, approved: boolean, remember?: boolean, answer?: Record<string, unknown>,
    files?: QuestionAttachments) => boolean;
  clearSideError: (sessionId: number) => void;
  setSideContext: (sessionId: number, text: string) => void;
}

const sockets = new Map<number, WsClient>();
/** 引用计数：同一子会话可能被多个面板实例同时挂载（右侧面板的隐藏标签会保活渲染），只有最后一个释放时才断开连接 */
const refs = new Map<number, number>();

function emptyConvo(sessionId: number): SideConvo {
  return {
    sessionId,
    loaded: false,
    messages: [],
    turns: [],
    streamingBuffers: {},
    thinkingBuffers: {},
    runningTurnId: null,
    isRunning: false,
    turnStatus: null,
    contextDraft: "",
    approvalQueue: [],
    pendingApproval: null,
    error: null,
  };
}

/** 上下文块：把所选的主对话轮次格式化为一段前置文本，随子会话的第一条消息发给模型。 */
export function buildContextBlock(turns: Array<{ user: string; assistant: string }>): string {
  if (turns.length === 0) return "";
  const body = turns
    .map((t, i) => `【第 ${i + 1} 轮】\n用户：${t.user.trim()}\n助手：${t.assistant.trim()}`)
    .join("\n\n");
  return `以下是主对话中与本次任务相关的上下文（仅供参考，不必逐条复述）：\n\n${body}\n\n---\n\n`;
}

function turnKey(payload: Record<string, unknown>, fallback: number | null): number {
  const t = payload.turn_id;
  if (typeof t === "number") return t;
  return fallback ?? 0;
}

export const useSideChatStore = create<SideChatState>((set, get) => {
  const patch = (sessionId: number, fn: (c: SideConvo) => Partial<SideConvo>) => {
    set((s) => {
      const cur = s.convos[sessionId] ?? emptyConvo(sessionId);
      return { convos: { ...s.convos, [sessionId]: { ...cur, ...fn(cur) } } };
    });
  };

  /** 以 turn 列表为准派生运行状态 */
  const applyTurns = (sessionId: number, turns: TurnOut[]) => {
    const running = turns.find((t) => t.status === "running") ?? null;
    patch(sessionId, () => ({
      turns,
      runningTurnId: running ? running.id : null,
      isRunning: Boolean(running),
    }));
  };

  // 同一个 socket 内 turn.updated 和确认后的读取可能乱序；只让最后一代更新。
  const lastTurns=new WeakMap<WsClient,object>(),lastMessages=new WeakMap<WsClient,object>();
  function readLease(sessionId:number,bucket:WeakMap<WsClient,object>){
    const socket=sockets.get(sessionId);
    if(!socket)return;
    const ticket={};
    bucket.set(socket,ticket);
    return ()=>sockets.get(sessionId)===socket&&bucket.get(socket)===ticket;
  }
  const refreshTurns = async (sessionId: number) => {
    const current=readLease(sessionId,lastTurns);
    if(!current)return;
    try {
      const turns=await api.listTurns(sessionId);
      if(current())applyTurns(sessionId,turns);
    } catch (e) {
      if(current())patch(sessionId, () => ({ error: e instanceof Error ? e.message : String(e) }));
    }
  };

  const resultJobs=new WeakMap<WsClient,ReturnType<typeof resultRefresh>>();
  const streamJobs = new WeakMap<WsClient, ReturnType<typeof sideDeltas>>();
  const refreshMessages = async (sessionId: number) => {
    const socket=sockets.get(sessionId);
    if(!socket)return;
    // 显式刷新/回合结束会立即拉全量，无需再跑尚未开始的工具回读。
    resultJobs.get(socket)?.cancel();
    const initial=get().convos[sessionId]?.messages??[];
    const current=readLease(sessionId,lastMessages);
    if(!current)return;
    try {
      const messages = await api.listSessionMessages(sessionId);
      if(current())patch(sessionId,c=>({messages:restoreTail(sessionId,initial,c.messages,messages)}));
    } catch (e) {
      if(current())patch(sessionId, () => ({ error: e instanceof Error ? e.message : String(e) }));
    }
  };

  const applyEvent = (sessionId: number, ev: { event: string; payload: Record<string, unknown> }) => {
    const p = ev.payload || {};
    const cur = get().convos[sessionId] ?? emptyConvo(sessionId);
    switch (ev.event) {
      case "message.created": {
        const msg = p.msg as MessageOut | undefined;
        if (!msg || Number(msg.session_id) !== sessionId) return;
        patch(sessionId, (c) => {
          if (c.messages.some((m) => m.id === msg.id)) return {};
          // 同一 turn 的最终回复落库后，清掉对应的流式缓冲，避免文字重复显示
          const sb = { ...c.streamingBuffers };
          const tb = { ...c.thinkingBuffers };
          if (msg.turn_id != null && msg.sender_type !== "user") {
            delete sb[msg.turn_id];
            delete tb[msg.turn_id];
          }
          // 真实用户消息到达时，移除本地的乐观副本（负数临时 id）
          const isOwnUser = msg.sender_type === "user";
          const messages = [...c.messages.filter((m) => !(isOwnUser && m.id < 0)), msg];
          return { messages, streamingBuffers: sb, thinkingBuffers: tb };
        });
        return;
      }
      case "token.done":
      case "thinking.done": {
        const key = turnKey(p, cur.runningTurnId);
        patch(sessionId, (c) => {
          const next = ev.event === "token.done" ? { ...c.streamingBuffers } : { ...c.thinkingBuffers };
          delete next[key];
          return ev.event === "token.done" ? { streamingBuffers: next } : { thinkingBuffers: next };
        });
        return;
      }
      case "turn.started":
      case "turn.updated":
        void refreshTurns(sessionId);
        return;
      case "turn.completed":
      case "turn.failed":
      case "turn.interrupted": {
        const turnId = typeof p.turn_id === "number" ? p.turn_id : null;
        patch(sessionId, (c) => {
          const sb = { ...c.streamingBuffers };
          const tb = { ...c.thinkingBuffers };
          if (turnId != null) { delete sb[turnId]; delete tb[turnId]; }
          return { streamingBuffers: sb, thinkingBuffers: tb, turnStatus: null };
        });
        void refreshTurns(sessionId);
        void refreshMessages(sessionId);
        return;
      }
      case "turn.status":
        patch(sessionId, () => ({ turnStatus: p.text ? String(p.text) : null }));
        return;
      case "tool.result": {
        const socket=sockets.get(sessionId);
        if(socket)resultJobs.get(socket)?.poke();
        return;
      }
      case "approval.request": {
        const approvalId = String(p.approval_id ?? "");
        if (!approvalId) return;
        const item: SideApproval = { approvalId, detail: (p.detail as Record<string, unknown>) ?? {} };
        patch(sessionId, (c) => {
          if (c.approvalQueue.some((a) => a.approvalId === approvalId)) return {};
          const queue = [...c.approvalQueue, item];
          return { approvalQueue: queue, pendingApproval: queue[0] };
        });
        return;
      }
      case "ack": {
        const ref = String(p.ref ?? "");
        if (ref && p.resolved === false) rejectQuestionSubmission(ref, String(p.error ?? "回答提交失败，请重试。"));
        return;
      }
      case "approval.response": {
        const approvalId = String(p.approval_id ?? "");
        pendingActions.clearByApprovalId(approvalId);
        patch(sessionId, (c) => {
          const queue = c.approvalQueue.filter((a) => a.approvalId !== approvalId);
          return { approvalQueue: queue, pendingApproval: queue[0] ?? null };
        });
        return;
      }
      default:
        return;
    }
  };

  return {
    convos: {},

    openSide: async (sessionId) => {
      const first = (refs.get(sessionId) ?? 0) === 0;
      refs.set(sessionId, (refs.get(sessionId) ?? 0) + 1);
      // 侧边会话以服务端为准：首次打开（含切回）时先清空上一次的视图数据，
      // 否则切换标签会先显示旧内容，两个会话看起来就是「一模一样」。
      if (first) {
        patch(sessionId, () => ({
          messages: [], turns: [], streamingBuffers: {}, thinkingBuffers: {},
          runningTurnId: null, isRunning: false, turnStatus: null,
          pendingApproval: null, approvalQueue: [], error: null, loaded: false, modeReceipt:undefined,
        }));
      } else if (!get().convos[sessionId]) {
        patch(sessionId, () => ({}));
      }
      if (!sockets.has(sessionId)) {
        const sock = new WsClient();
        resultJobs.set(sock,resultRefresh(async()=>{
          if(sockets.get(sessionId)===sock)await refreshMessages(sessionId);
        }));
        const stream = sideDeltas((body, thought) => {
          if (sockets.get(sessionId) !== sock) return;
          patch(sessionId, c => ({
            streamingBuffers: appendDeltas(c.streamingBuffers, body),
            thinkingBuffers: appendDeltas(c.thinkingBuffers, thought),
          }));
        });
        streamJobs.set(sock, stream);
        sock.connect(sessionId);
        sock.on((ev) => {
          if (sockets.get(sessionId) !== sock) return;
          if (ev.event === "token.delta" || ev.event === "thinking.delta") {
            const payload = ev.payload ?? {};
            const key = turnKey(payload, get().convos[sessionId]?.runningTurnId ?? null);
            stream.push(key, String(payload.delta ?? ""), ev.event === "thinking.delta");
            return;
          }
          // 先提交正文，再接收 done、终态、入库消息，避免迟到的帧重新画出已结束的文字。
          if (ev.event !== "tool.result") stream.flush();
          applyEvent(sessionId, ev);
        });
        sockets.set(sessionId, sock);
      }
      const channel=sockets.get(sessionId);
      await Promise.all([refreshTurns(sessionId), refreshMessages(sessionId)]);
      if(channel&&sockets.get(sessionId)===channel)patch(sessionId, () => ({ loaded: true }));
    },

    confirmSideMode:(sessionId,turnId)=>{
      const current=get().convos[sessionId];
      if(!sockets.has(sessionId)||!current?.turns.some(t=>t.session_id===sessionId&&t.id===turnId&&!t.inherited))return;
      patch(sessionId,()=>({modeReceipt:{turnId}}));
    },
    forgetSide:sessionId=>{
      const old=sockets.get(sessionId);
      sockets.delete(sessionId);
      refs.delete(sessionId);
      if(old){ resultJobs.get(old)?.close(); streamJobs.get(old)?.close(); }
      old?.disconnect();
      set(state=>{
        if(!state.convos[sessionId])return state;
        const convos={...state.convos};
        delete convos[sessionId];
        return {convos};
      });
    },

    closeSide: (sessionId) => {
      const left = (refs.get(sessionId) ?? 1) - 1;
      if (left > 0) {
        refs.set(sessionId, left);
        return;
      }
      refs.delete(sessionId);
      const sock = sockets.get(sessionId);
      if (sock) {
        const stream = streamJobs.get(sock);
        stream?.flush();
        stream?.close();
        resultJobs.get(sock)?.close();
        sockets.delete(sessionId);
        sock.disconnect();
      }
      set(state => {
        const entry = state.convos[sessionId];
        if (!entry || refs.has(sessionId)) return state;
        const next = closedSide(entry);
        if (next === entry) return state;
        const convos = { ...state.convos };
        if (next) convos[sessionId] = next;
        else delete convos[sessionId];
        return { convos };
      });
    },

    refreshSide: async (sessionId) => {
      await Promise.all([refreshTurns(sessionId), refreshMessages(sessionId)]);
    },

    sendSide: async (sessionId, payload) => {
      const typed = payload.content ?? "";
      const hasAtts = Array.isArray(payload.attachments) && payload.attachments.length > 0;
      if (!typed.trim() && !hasAtts) return null;
      // 引用的主对话上下文只随本次提问发送一次：拼在发给模型的内容前面，本地显示仍只展示用户所写的内容
      const context = payload.fromHistory ? "" : get().convos[sessionId]?.contextDraft ?? "";
      const content = context ? `${context}${typed}` : typed;
      if (context) patch(sessionId, () => ({ contextDraft: "" }));
      // 乐观显示：临时 id 取负数，与数据库 id 不冲突；对账时整体替换为数据库消息
      const tempId = -Date.now();
      const optimistic: MessageOut = {
        id: tempId,
        session_id: sessionId,
        turn_id: null,
        thread_id: null,
        sender_type: "user",
        sender_id: null,
        msg_type: "text",
        content: hasAtts ? { text: typed, attachments: payload.attachments } : { text: typed },
        token_usage: 0,
        created_at: new Date().toISOString(),
      };
      patch(sessionId, (c) => ({ messages: [...c.messages, optimistic], isRunning: true, error: null }));
      const owns=draftOwner(String(sessionId));
      try {
        const turn = await api.createTurn({
          session_id: sessionId,
          content,
          attachments: payload.attachments,
          reasoning_effort: payload.reasoningEffort,
          mode: payload.mode ?? null,
          model_id: payload.modelId ?? undefined,
          refs: payload.refs,
        });
        // plan-20261122-message-send：输入框只在服务端实际接收本条消息后清理草稿。
        if(owns()&&sockets.has(sessionId))void Promise.all([refreshTurns(sessionId), refreshMessages(sessionId)]);
        return turn.id;
      } catch (e) {
        if(!owns())return null;
        patch(sessionId, (c) => ({
          messages: c.messages.filter((m) => m.id !== tempId),
          isRunning: false,
          // 发送失败：把已随本次提问清空的引用上下文放回去（若用户又加了新的，接在其后），避免选好的上下文被静默丢弃
          contextDraft: context ? context + c.contextDraft : c.contextDraft,
          error: e instanceof Error ? e.message : String(e),
        }));
        return null;
      }
    },

    stopSide: async (sessionId) => {
      const turnId = get().convos[sessionId]?.runningTurnId;
      if (turnId == null) return;
      const owns=draftOwner(String(sessionId));
      try {
        await api.cancelTurn(turnId);
      } catch (e) {
        if(!owns())return;
        patch(sessionId, () => ({ error: e instanceof Error ? e.message : String(e) }));
      }
    },

    respondSide: (sessionId, approvalId, approved, remember = false, answer, files) => {
      const socket = sockets.get(sessionId);
      if (!socket?.connected) {
        patch(sessionId, () => ({ error: "会话连接尚未恢复，请稍后重试。" }));
        return false;
      }
      socket.send("approval.response", {
        approval_id: approvalId, approved, remember, remember_scope: "session",
        ...(answer ? { answer } : {}),
        ...(files ? { answer_attachments: questionAttachmentRefs(files) } : {}),
      });
      if (answer) return true;
      patch(sessionId, (c) => {
        const queue = c.approvalQueue.filter((a) => a.approvalId !== approvalId);
        return { approvalQueue: queue, pendingApproval: queue[0] ?? null };
      });
      // 会话隔离修复：同步摘掉侧栏等待索引里的这一条，避免回执丢失后侧边会话一直显示等待。
      pendingActions.clearByApprovalId(approvalId);
      return true;
    },

    clearSideError: (sessionId) => patch(sessionId, () => ({ error: null })),

    setSideContext: (sessionId, text) => patch(sessionId, () => ({ contextDraft: text })),
  };
});
