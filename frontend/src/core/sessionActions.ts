/** plan-20261216：dsh-v0.3.0-rc.2 会话标题动作的受审子集。
 * 仅单个会话的不可变 sessionId/running；不是 projection、文件、凭据或远端执行服务。 */
import { WebKernel, type ClientPlugin, type SessionGate } from "./slots";
import { inspectDsh } from "./dsh";

export const CONVERSATION_MODULE = "@deepseek-ai/dsh-client-ui-conversation";
export const SESSION_MODULE = "@deepseek-ai/dsh-client-ui-session";
export const HEADER_ACTIONS = "conversation.session.header.actions";
export const HEADER_UTILITIES = "conversation.session.header.utilities";
export type HeaderSlot = typeof HEADER_ACTIONS | typeof HEADER_UTILITIES;
const isHeader = (name: string): name is HeaderSlot => name === HEADER_ACTIONS || name === HEADER_UTILITIES;
export interface HeaderSnapshot {
  readonly sessionId: string;
  readonly running: boolean;
}
export interface HeaderProps {
  readonly sessionId: string;
  useSession<T>(selector: (snapshot: HeaderSnapshot) => T): T;
}

type Done = () => void;
type HeaderGrant = { name: HeaderSlot; id: string; priority?: number; order?: number };
export interface ApprovedHeaderAction<T> {
  readonly id: string;
  /** 一份静态授权对应且只对应一个列表。未指明时保持原有操作菜单。 */
  readonly slot?: HeaderSlot;
  readonly manifest: unknown;
  readonly factory: () => {
    readonly inject: readonly string[];
    apply(ctx: { slots: {
      inject(name: HeaderSlot, attach: () => void | Done): Done;
      register(grant: HeaderGrant, component: T): Done;
    } }, config: Readonly<Record<string, never>>): void | Done;
  };
}

/** 由宿主静态组装的精确对象清单。禁止从网络、包名或客户端自报描述寻找工厂。 */
export function headerLinker<T>(allowed: readonly ApprovedHeaderAction<T>[]) {
  const known = new Map(allowed.map(item => [item, {
    factory: item.factory, id: item.id, slot: item.slot ?? HEADER_ACTIONS, detection: inspectDsh(item.manifest),
  }] as const));
  return (item: ApprovedHeaderAction<T>): ClientPlugin => {
    const record = known.get(item);
    if (!record || record.detection.state !== "web" || !record.id.trim() || !isHeader(record.slot))
      throw new Error("未审核的会话标题动作");
    const { manifest } = record.detection;
    const { inject, external } = manifest.dsh.client;
    const needs = [SESSION_MODULE, CONVERSATION_MODULE];
    if (!inject || !needs.every(id => inject.includes(id)) || inject.some(id => !needs.includes(id)) || external?.length)
      throw new Error("会话动作要求已审核的会话与标题依赖");
    return {
      manifest,
      activate({ slots, effect }) {
        const addon = record.factory();
        if (!addon.inject.includes("slots") || addon.inject.some(k => k !== "slots"))
          throw new Error("未提供会话动作请求的服务");
        const release = addon.apply({ slots: {
          inject(name, install) {
            if (name !== record.slot) throw new Error("越出会话动作范围");
            return slots.inject(name, install);
          },
          register({name, id, order, priority}, component) {
            if (name !== record.slot || id !== record.id) throw new Error("未审核的会话动作项");
            return slots.register({slot: name, id, order, priority, component});
          },
        } }, Object.freeze({}));
        if (typeof release === "function") effect(release);
      },
    };
  };
}

function owner(name: string, dependencies: string[], activate: ClientPlugin["activate"]): ClientPlugin {
  return { manifest: { name, exports: { "./client": "./client.js" },
    dsh: { client: { platform: "web", inject: dependencies } } }, activate };
}

/** 根渲染器只向当前会话发放绑定，能力对象不是常量 SessionId；退出后显式失效。 */
export function createHeaderOutlet<T>(
  state: () => { currentSessionId: number | null; isRunning: boolean },
  allowed: readonly ApprovedHeaderAction<T>[],
) {
  let active = true;
  const issued = new WeakMap<object, number>();
  const gate: SessionGate = {
    supports: isHeader,
    live: binding => active && issued.has(binding) && issued.get(binding) === state().currentSessionId,
  };
  const kernel = new WebKernel({}, gate);
  const session = owner(SESSION_MODULE, [], () => {});
  const conversation = owner(CONVERSATION_MODULE, [SESSION_MODULE], ({slots}) => {
    slots.declare("root", "single");
    slots.register({slot:"root", id:"session-header", component:"session-header",
      children: {
        [HEADER_ACTIONS]: { kind:"list", scope:"session" },
        [HEADER_UTILITIES]: { kind:"list", scope:"session" },
      }});
  });
  const link = headerLinker(allowed);
  const plugins = allowed.map(link);
  const deactivate = kernel.boot([session, conversation, ...plugins]);
  const slots = kernel.slots;
  function bind(id: number) {
    const key = Object.freeze({});
    if (!active || !Number.isSafeInteger(id) || id < 1 || state().currentSessionId !== id) return null;
    issued.set(key, id);
    const sessionId = String(id);
    let value: HeaderSnapshot = Object.freeze({ sessionId, running: state().isRunning });
    function read() {
      if (gate.live(key)) {
        const running = state().isRunning;
        if (value.running !== running) value = Object.freeze({sessionId, running});
      }
      return value;
    }
    return {
      sessionId, read, close() { issued.delete(key); },
      current: () => gate.live(key),
      entries(slot: HeaderSlot = HEADER_ACTIONS) {
        if (!isHeader(slot)) return [];
        const root = slots.resolve("root")[0];
        if (!root) return [];
        return slots.resolveSessionChild(root, slot, key).map(row => ({
          id: row.id, view: row.component as T,
        }));
      },
    };
  }
  return { bind, dispose() { active = false; deactivate(); }, version: (slot: HeaderSlot = HEADER_ACTIONS) => slots.version(slot),
    subscribe: (fn: Done, slot: HeaderSlot = HEADER_ACTIONS) => slots.subscribeTo(slot, fn) };
}
