import { changedMenu } from "./client.menu";
/** 后端 API 基址:桌面版直连 127.0.0.1:12973,网页版用相对路径走代理。
 * v6.4: 开发模式直连后端，绕过 vite 代理（Node 18+ Happy Eyeballs IPv6 问题）。
 * v2.1: 打包版端口由主进程探活后透传（getBackendPort），端口冲突自动换空闲端口。 */
const IS_ELECTRON = typeof window !== "undefined" && Boolean((window as Window).chatcoderAPI);

/** plan-549-2281 复盘：`import.meta.env` 只在 Vite 注入时存在（ws.ts 早已防御性访问）。
 *  这里是 store/chat.ts 的传递依赖，直接读 `.DEV` 会让 Node 单测一 import 就抛
 *  「Cannot read properties of undefined」——前端纯函数回归测试因此完全跑不起来。 */
const _env = (import.meta as { env?: { DEV?: boolean; VITE_API_PORT?: string } }).env;

const IS_DEV = Boolean(_env?.DEV);

/** plan-20261009-ui D0：开发态可用 VITE_API_PORT 指向独立的开发后端（隔离测试库），
 *  避免浏览器调试时读写已安装版本的真实数据；未设置时保持 12973。 */
export const DEV_API_PORT = Number(_env?.VITE_API_PORT) || 12973;

/** 桌面版后端端口（主进程透传，Promise 缓存） */
let _backendPortPromise: Promise<number> | null = null;

function backendPort(): Promise<number> {
  if (!_backendPortPromise) {
    const api = (window as Window).chatcoderAPI as { getBackendPort?: () => Promise<number> };
    _backendPortPromise = (api?.getBackendPort?.() ?? Promise.resolve(12973))
      .then((p) => (Number.isFinite(p) && p > 0 ? p : 12973))
      .catch(() => 12973);
  }
  return _backendPortPromise;
}

/** 桌面版/开发模式的 API 基址（异步解析端口） */
async function directBase(): Promise<string> {
  const port = IS_ELECTRON ? await backendPort() : DEV_API_PORT;
  return `http://127.0.0.1:${port}/api`;
}

/** 默认基址：同步兜底（12973），实际请求前会用 directBase 修正 */
const BASE = IS_ELECTRON ? "http://127.0.0.1:12973/api" : IS_DEV ? `http://127.0.0.1:${DEV_API_PORT}/api` : "/api";

/** 已解析的直接基址缓存 */
let _directBase: string | null = null;

async function baseForFetch(): Promise<string> {
  if (IS_ELECTRON || IS_DEV) {
    if (!_directBase) _directBase = await directBase();
    return _directBase;
  }
  return BASE;
}

/** 单次请求的超时时间（旧实现写在 fetchWithRetry 内部，提取出来便于统一口径） */
const REQUEST_TIMEOUT_MS = 10_000;

/** 只有幂等方法才允许「失败后自动重发」。
 *  plan-549-2281 复盘：PATCH / PUT / DELETE 走的是同一封装，桌面端 maxRetries=8——
 *  超时后会把一次结果未知的写入重放成最多 9 次（审核状态、设置写入可能被重复提交，
 *  或按过期值覆盖后来的写入）。写操作失败应当是「报错给用户、由用户决定是否重试」。 */
const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** 带重试的 fetch — 后端启动中时自动重试,避免 "Failed to fetch" */
async function fetchWithRetry(
  input: string,
  init?: RequestInit,
  maxRetries: number = IS_ELECTRON ? 8 : 0,
  beforePatch?:()=>boolean,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  const method = String(init?.method ?? "GET").toUpperCase();
  const retries = IDEMPOTENT_METHODS.has(method) ? maxRetries : 0;
  let lastErr: unknown;
  for (let i = 0; i <= retries; i++) {
    const controller = new AbortController();
    const abort = () => controller.abort(init?.signal?.reason);
    if (init?.signal?.aborted) abort();
    else init?.signal?.addEventListener("abort", abort, { once: true });
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      if(beforePatch){
        let allow=false;
        try{allow=beforePatch()===true;}catch{/* stale local editor */}
        if(!allow)throw new PatchNotSent();
      }
      // No yield between the optional PATCH owner check and the actual fetch.
      return await fetch(input, { ...init, signal: controller.signal });
    } catch (err) {
      if (init?.signal?.aborted) throw err;
      lastErr = err;
      if (i < retries) {
        await new Promise<void>((resolve, reject) => {
          const abortWait = () => { clearTimeout(wait); init?.signal?.removeEventListener("abort", abortWait); reject(new DOMException("请求已取消", "AbortError")); };
          const wait = setTimeout(() => { init?.signal?.removeEventListener("abort", abortWait); resolve(); }, 300 * Math.pow(2, i));
          if (init?.signal?.aborted) abortWait();
          else init?.signal?.addEventListener("abort", abortWait, { once: true });
        });
      }
    } finally {
      /* plan-549-2281 复盘：旧实现只在成功路径 clearTimeout——抛错（含 10s 超时 abort）
       * 时定时器要一直挂到触发为止，请求失败越多泄漏越多；重试循环里每次都新建一个，
       * 于是 N 次失败留下 N 个待触发定时器。清理必须放进 finally。 */
      clearTimeout(timeoutId);
      init?.signal?.removeEventListener("abort", abort);
    }
  }
  throw lastErr;
}

/** 统一错误解析：后端返回 {"error":{code,message}}（部分路由为 FastAPI 的 {"detail":...}）。 */
function errorMessage(res: Response, raw: string): string {
  const parsed = parseErrorBody(raw);
  if (parsed?.message) return parsed.message;
  if (parsed?.code) return `[${parsed.code}]`;
  return `HTTP ${res.status}: ${raw.slice(0, 200)}`;
}

/** plan-278-1391: 结构化解析错误响应体，供调用方按 code 分支处理（如「项目已归档」）。 */
function parseErrorBody(raw: string): { message?: string; code?: string; data?: unknown } | null {
  try {
    const body = JSON.parse(raw) as {
      error?: { message?: string; code?: string; detail?: unknown };
      detail?: unknown;
    };
    if (body?.error?.message || body?.error?.code) {
      // 服务端保留的结构化详情（HTTPException 的 dict 详情）优先：界面按它分支处理
      const structured = body.error.detail;
      if (structured && typeof structured === "object" && !Array.isArray(structured)) {
        const s = structured as { message?: string; code?: string };
        return { message: s.message ?? body.error.message, code: s.code ?? body.error.code, data: structured };
      }
      return { message: body.error?.message, code: body.error?.code, data: body.error };
    }
    const d = body?.detail;
    if (d && typeof d === "object" && !Array.isArray(d)) {
      const dobj = d as { message?: string; code?: string };
      return { message: dobj.message, code: dobj.code, data: d };
    }
    if (typeof d === "string") return { message: d, data: d };
  } catch { /* 非 JSON */ }
  return null;
}

/** API 错误：携带 status / code / detail，便于调用方做结构化分支。 */
export class ApiError extends Error {
  status: number;
  code?: string;
  detail?: unknown;
  constructor(message: string, status: number, code?: string, detail?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

/** 由响应构造 ApiError（统一入口，避免各处重复解析）。 */
function toApiError(res: Response, raw: string): ApiError {
  const parsed = parseErrorBody(raw);
  return new ApiError(errorMessage(res, raw), res.status, parsed?.code, parsed?.data);
}

/** A known local veto, distinct from a request whose delivery could not be confirmed. */
export class PostNotSent extends Error {
  constructor(){super("原操作已失效，未提交");this.name="PostNotSent";}
}

export class PatchNotSent extends Error {
  constructor(){super("原编辑操作已失效，未提交");this.name="PatchNotSent";}
}

function post<T>(path: string, body?: unknown, beforeSend?:()=>boolean, redirect?: "error"): Promise<T> {
  return sendPost<T>(path,body,beforeSend,redirect);
}

/** Only the existing manual memory scope write gets a no-follow, exact-owner path. */
export async function postMemoryScopeChange(id:number, target_scope:"session"|"project"|"global",
  current:()=>boolean):Promise<unknown>{
  if(!Number.isSafeInteger(id)||id<1||typeof current!=="function"||
    !["session","project","global"].includes(target_scope))throw new PostNotSent();
  return sendPost<unknown>(`/memories/${id}/promote`,{target_scope},current,"error");
}

async function sendPost<T>(path:string,body:unknown,beforeSend:(()=>boolean)|undefined,redirect?:"error"):Promise<T>{
  // POST 不可重试——防止 LLM 慢响应时重复创建数据
  const url=`${await baseForFetch()}${path}`;
  const init:RequestInit={
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    ...(redirect?{redirect}:{}),
    signal: AbortSignal.timeout(600_000),
  };
  if(beforeSend){
    let allow=false;
    try{allow=beforeSend()===true;}catch{/* stale local owner */}
    if(!allow)throw new PostNotSent();
  }
  // Do not await anything between the optional owner check and the single dispatch.
  const res=await fetch(url,init);
  if (!res.ok) {
    const detail = await res.text();
    throw toApiError(res, detail);
  }
  invalidateDisplay(path);
  return res.json() as Promise<T>;
}

/** 取消是控制信号，不应继承普通 POST 的 10 分钟 LLM 超时。 */
async function postCancel<T>(path: string): Promise<T> {
  const res = await fetch(`${await baseForFetch()}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(2500),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw toApiError(res, detail);
  }
  return res.json() as Promise<T>;
}

async function get<T>(
  path: string,
  signal?: AbortSignal,
  freshness?: "refresh"|{verifyCurrent:()=>boolean},
  opts?: { timeoutMs?: number; maxRetries?: number },
): Promise<T> {
  // 只读热点短时间合并；写入请求在后端使全部在途快照失效。
  const snapshot = /^\/(git\/(repos|status|status-all|diff-stat|log|branches|stashes)|projects\/\d+\/(files\/search|repo-candidates))(\?|$)/.test(path);
  const url=`${await baseForFetch()}${path}`;
  const check=typeof freshness==="object"?freshness.verifyCurrent:undefined;
  if(check){
    signal?.throwIfAborted();
    if(!check())throw new DOMException("原编辑操作已失效","AbortError");
  }
  const timeoutMs = opts?.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const maxRetries = opts?.maxRetries ?? (IS_ELECTRON ? 8 : 0);
  const res = check
    ? await fetchWithRetry(url,{signal,cache:"no-store",redirect:"error"},0,undefined,timeoutMs)
    : await fetchWithRetry(url,{signal,headers:snapshot?{"X-ChatCoder-Snapshot":freshness==="refresh"?"refresh":"1"}:undefined},maxRetries,undefined,timeoutMs);
  if (!res.ok) {
    const detail = await res.text();
    throw toApiError(res, detail);
  }
  return res.json();
}

interface PendingSettingsRead {
  controller: AbortController;
  request: Promise<unknown>;
  consumers: number;
}

const pendingSettingsReads = new Map<string, PendingSettingsRead>();

function invalidateDisplay(path: string) {
  if (!changedMenu(path)) return;
  // 新请求不能复用写入前的在途响应；原消费者由版本检查保护。
  for (const key of ["/plugins/installed", "/skills?summary=true", "/mcp-servers?summary=true"])
    pendingSettingsReads.delete(key);
}

/** 同路径的设置请求共享网络读取。最后一个调用方退出时取消底层请求。 */
function getSettings<T>(path: string, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  let read = pendingSettingsReads.get(path);
  if (!read) {
    const controller = new AbortController();
    const created: PendingSettingsRead = {
      controller,
      request: get<T>(path, controller.signal).finally(() => {
        if (pendingSettingsReads.get(path) === created) pendingSettingsReads.delete(path);
      }),
      consumers: 0,
    };
    pendingSettingsReads.set(path, created);
    read = created;
  }
  const shared = read;
  shared.consumers++;
  return new Promise<T>((resolve, reject) => {
    const release = () => {
      signal?.removeEventListener("abort", abort);
      if (--shared.consumers === 0 && pendingSettingsReads.get(path) === shared) {
        pendingSettingsReads.delete(path);
        shared.controller.abort();
      }
    };
    let active = true;
    const finish = (deliver: () => void) => {
      if (!active) return;
      active = false;
      release();
      deliver();
    };
    const abort = () => finish(() => reject(signal?.reason));
    signal?.addEventListener("abort", abort, { once: true });
    void shared.request.then((data) => finish(() => resolve(data as T)), (error) => finish(() => reject(error)));
  });
}

async function patch<T>(path: string, body?: unknown, beforeSend?:()=>boolean): Promise<T> {
  const res = await fetchWithRetry(`${await baseForFetch()}${path}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    ...(beforeSend?{redirect:"error" as const}:{}),
  },undefined,beforeSend);
  if (!res.ok) {
    const detail = await res.text();
    throw toApiError(res, detail);
  }
  invalidateDisplay(path);
  return res.json();
}

async function del<T>(path: string): Promise<T> {
  const res = await fetchWithRetry(`${await baseForFetch()}${path}`, { method: "DELETE" });
  if (!res.ok) {
    const detail = await res.text();
    throw toApiError(res, detail);
  }
  invalidateDisplay(path);
  return res.json();
}

async function put<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetchWithRetry(`${await baseForFetch()}${path}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const detail = await res.text();
    throw toApiError(res, detail);
  }
  invalidateDisplay(path);
  return res.json();
}

export { BASE, _directBase, baseForFetch, del, get, getSettings, patch, post, postCancel, put, toApiError };
