import { create } from "zustand";
import { api, collaborationHttp as http } from "../../api/client";
import {
  agents,
  type AccountLoginState,
  type AccountProvider,
  type Agent,
  type AttachedFileRef,
  type Choice,
  type CollabAccount,
  type CollabMode,
  type CollabPrefs,
  type CollabRole,
  type CollabSessionCandidate,
  type HandoffInfo,
  type Page,
  type QueuedRound,
  type ResumePreview,
  type ResumeStrategy,
  type RoleColor,
  type RolesConfig,
  type Room,
  type Round,
  type Source,
} from "./model";

import { EMPTY_RESOURCES, resourcePayload, type ExtensionOption, type ResourceDraft, type SharedResources } from "./inputResources";

const base = "/collaboration";
const roomsPath = base + "/rooms";
const path = (id: number) => roomsPath + "/" + id;

export type RoomEditPayload = {
  title?: string;
  archived?: boolean;
  pinned?: boolean;
  default_mode?: CollabMode;
  roles_config?: RolesConfig;
  add?: Choice[];
  update?: Choice[];
  order?: Agent[];
  remove?: Agent[];
  reset_contexts?: string[];
};

export type RoleInput = {
  key?: string;
  name: string;
  description?: string;
  responsibilities?: string;
  system_prompt?: string;
  color?: RoleColor;
  can_plan?: boolean;
};

export const botApi = {
  rooms: () => http.get<Room[]>(roomsPath),
  create: (
    project: number,
    members: Choice[],
    title = "",
    default_mode?: CollabMode,
    roles_config?: RolesConfig,
  ) =>
    http.post<Room>(roomsPath, {
      project,
      members,
      title,
      ...(default_mode ? { default_mode } : {}),
      ...(roles_config ? { roles_config } : {}),
    }),
  edit: (id: number, changes: RoomEditPayload) => http.patch<Room>(path(id), changes),
  remove: (id: number) => http.del<boolean>(path(id)),
  handoff: (id: number) => http.get<HandoffInfo>(path(id) + "/handoff"),
  page: (id: number, query = "") => http.get<Page>(path(id) + query),
  outline: (id: number) => http.get<Pick<Round, "id" | "prompt" | "started" | "resources">[]>(path(id) + "/outline"),
  resources: () => http.get<ExtensionOption[]>(base + "/resources"),
  sessionCandidates: (params: {
    room_id?: number;
    project_id?: number;
    all_projects?: boolean;
    query?: string;
    include_archived?: boolean;
    limit?: number;
  }) => {
    const q = new URLSearchParams();
    if (params.room_id != null) q.set("room_id", String(params.room_id));
    if (params.project_id != null) q.set("project_id", String(params.project_id));
    if (params.all_projects) q.set("all_projects", "true");
    if (params.query) q.set("query", params.query);
    if (params.include_archived) q.set("include_archived", "true");
    if (params.limit != null) q.set("limit", String(params.limit));
    return http.get<CollabSessionCandidate[]>(base + "/session-candidates?" + q.toString());
  },
  // ── 多账号额度、登录与一键切号续接 ──
  accounts: (provider?: AccountProvider, refresh = false) => {
    const q = new URLSearchParams();
    if (provider) q.set("provider", provider);
    if (refresh) q.set("refresh", "true");
    const qs = q.toString();
    return http.get<CollabAccount[]>(base + "/accounts" + (qs ? "?" + qs : ""));
  },
  startAccountLogin: (payload: {
    provider: AccountProvider;
    method?: "browser" | "no_browser" | "chatgpt" | "device" | "api_key";
    api_key?: string;
    label?: string;
    activate?: boolean;
  }) => http.post<AccountLoginState>(base + "/accounts/login/start", payload),
  accountLoginStatus: (loginId: string) =>
    http.get<AccountLoginState>(base + "/accounts/login/" + encodeURIComponent(loginId)),
  completeAccountLogin: (loginId: string, code: string) =>
    http.post<AccountLoginState>(base + "/accounts/login/" + encodeURIComponent(loginId) + "/complete", { code }),
  cancelAccountLogin: (loginId: string) =>
    http.post<boolean>(base + "/accounts/login/" + encodeURIComponent(loginId) + "/cancel", {}),
  activateAccount: (accountId: number) =>
    http.post<CollabAccount>(base + "/accounts/" + accountId + "/activate", {}),
  refreshAccount: (accountId: number) =>
    http.post<CollabAccount>(base + "/accounts/" + accountId + "/refresh", {}),
  renameAccount: (accountId: number, label: string) =>
    http.patch<CollabAccount>(base + "/accounts/" + accountId, { label }),
  deleteAccount: (accountId: number) => http.del<boolean>(base + "/accounts/" + accountId),
  resumePreview: (roomId: number, agent: AccountProvider, roundId?: number) => {
    const q = new URLSearchParams({ agent });
    if (roundId != null) q.set("round_id", String(roundId));
    return http.get<ResumePreview>(path(roomId) + "/resume-preview?" + q.toString());
  },
  switchResume: (
    roomId: number,
    payload: {
      agent: AccountProvider;
      account_id: number;
      strategy: ResumeStrategy;
      prompt_override?: string;
      round_id?: number;
    },
  ) =>
    http.post<{ account: CollabAccount; room: Room; round: Round; strategy: ResumeStrategy }>(
      path(roomId) + "/switch-resume",
      payload,
    ),
  // ── 角色注册表 CRUD ──
  roles: () => http.get<CollabRole[]>(base + "/roles"),
  createRole: (payload: RoleInput) => http.post<CollabRole>(base + "/roles", payload),
  updateRole: (key: string, payload: Partial<RoleInput>) =>
    http.patch<CollabRole>(base + "/roles/" + encodeURIComponent(key), payload),
  deleteRole: (key: string) => http.del<boolean>(base + "/roles/" + encodeURIComponent(key)),
  send: (id: number, prompt: string, targets: Agent[], mode?: CollabMode, resources?: SharedResources | null) =>
    http.post<Round>(path(id) + "/send", { prompt, targets, ...(mode ? { mode } : {}), ...resourcePayload(resources) }),
  queue: (id: number, prompt: string, targets: Agent[], mode?: CollabMode, resources?: SharedResources | null) =>
    http.post<{ queued: boolean; item?: QueuedRound; round?: Round; queue: QueuedRound[] }>(
      path(id) + "/queue",
      { prompt, targets, ...(mode ? { mode } : {}), ...resourcePayload(resources) },
    ),
  removeQueued: (id: number, itemId: string) =>
    http.del<{ removed: boolean; queue: QueuedRound[] }>(path(id) + "/queue/" + encodeURIComponent(itemId)),
  flushQueued: (id: number, itemId: string) =>
    http.post<{ started: boolean; flushing?: boolean; round?: Round; queue: QueuedRound[] }>(
      path(id) + "/queue/" + encodeURIComponent(itemId) + "/flush",
      {},
    ),
  stop: (id: number, roundId?: number) => http.postCancel(path(id) + "/stop" + (roundId == null ? "" : "?round_id=" + roundId)),
  answer: (id: number, pendingId: string, approved: boolean, answers: Record<string, string | string[]>) =>
    http.post(path(id) + "/answer", { id: pendingId, approved, answers }),
};

/** plan-20261213-collab-overhaul：复用桌面端与开发态端口解析规则建立实时协作 WebSocket。 */
export function openCollabSocket(
  wsPath: string,
  onEvent: (ev: { event: string; payload?: unknown }) => void,
  onStatus?: (connected: boolean) => void,
): () => void {
  let disposed = false;
  let sock: WebSocket | null = null;
  let timer: number | null = null;
  let attempt = 0;

  const isElectron = typeof window !== "undefined" && Boolean((window as Window).chatcoderAPI);
  const env = (import.meta as { env?: { DEV?: boolean; VITE_API_PORT?: string } }).env;
  const isDev = Boolean(env?.DEV);
  const devPort = Number(env?.VITE_API_PORT) || 12973;

  const connect = () => {
    if (disposed || typeof WebSocket === "undefined") return;
    const portPromise = isElectron
      ? (window as Window).chatcoderAPI?.getBackendPort?.() ?? Promise.resolve(12973)
      : Promise.resolve(devPort);
    void portPromise
      .then((port) => {
        if (disposed) return;
        const p = Number.isFinite(port) && port > 0 ? port : 12973;
        const url =
          isElectron || isDev
            ? `ws://127.0.0.1:${p}${wsPath}`
            : `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}${wsPath}`;
        const ws = new WebSocket(url);
        sock = ws;
        ws.onopen = () => {
          if (disposed || sock !== ws) return;
          attempt = 0;
          onStatus?.(true);
        };
        ws.onmessage = (e) => {
          if (disposed || sock !== ws) return;
          try {
            const parsed = JSON.parse(String(e.data));
            if (parsed && typeof parsed === "object" && typeof parsed.event === "string") {
              onEvent(parsed);
            }
          } catch {
            /* 忽略非法心跳帧 */
          }
        };
        ws.onclose = () => {
          if (sock === ws) sock = null;
          onStatus?.(false);
          if (disposed) return;
          const delay = Math.min(15000, 1200 * Math.pow(1.6, attempt)) + Math.random() * 400;
          attempt += 1;
          timer = window.setTimeout(connect, delay);
        };
        ws.onerror = () => {
          /* onclose 负责重连 */
        };
      })
      .catch(() => {
        if (!disposed) timer = window.setTimeout(connect, 2500);
      });
  };

  connect();
  return () => {
    disposed = true;
    onStatus?.(false);
    if (timer != null) window.clearTimeout(timer);
    if (sock) {
      sock.onclose = null;
      sock.onmessage = null;
      sock.close();
      sock = null;
    }
  };
}

const DEFAULT_PREFS: CollabPrefs = {
  defaultMode: "relay",
  autoExpandTools: false,
  autoExpandThinking: false,
  showContextBar: true,
};

type State = {
  enabled: boolean;
  rooms: Room[];
  id: number | null;
  project: number | null;
  sources: Partial<Record<Agent, Source>>;
  scanning: boolean;
  history: (number | null)[];
  index: number;
  drafts: Record<number, string>;
  quotes: Record<number, { source: Agent; target: Agent; text: string } | null>;
  resources: Record<number, ResourceDraft>;
  updateResources: (id: number, update: (value: ResourceDraft) => ResourceDraft) => void;
  refs: Record<number, AttachedFileRef[]>;
  modeDrafts: Record<number, CollabMode>;
  prefs: CollabPrefs;
  accounts: CollabAccount[];
  accountsLoading: boolean;
  refreshingAccountIds: number[];
  roles: CollabRole[];
  rolesLoading: boolean;
  issue: string;
  toggle: (value: boolean) => void;
  reload: () => Promise<void>;
  loadPrefs: () => Promise<void>;
  applyPrefs: (next: Partial<CollabPrefs>) => void;
  loadAccounts: (refresh?: boolean) => Promise<CollabAccount[]>;
  refreshAccount: (accountId: number) => Promise<CollabAccount>;
  loadRoles: () => Promise<CollabRole[]>;
  scan: (refresh?: boolean) => void;
  go: (id: number | null, project?: number) => void;
  step: (dir: number) => void;
  draft: (id: number, value: string) => void;
  setRefs: (id: number, refs: AttachedFileRef[]) => void;
  setRoomMode: (id: number, mode: CollabMode) => void;
  patchLocalRoom: (room: Room) => void;
};

const initialId = Number(localStorage.getItem("cc.collaboration.room")) || null;
const saveId = (id: number | null) => localStorage.setItem("cc.collaboration.room", String(id ?? ""));
let revision = 0;
let accountsRevision = 0;
let latestForcedLoadSeq = 0;
let inFlightForcedLoads = 0;
let latestLoadSeq = 0;
let activeAccountsLoads = 0;
let lastCompletedLoadSeq = 0;
const accountLatestSeq: Record<number, number> = {};
const pendingAccountRefreshes = new Map<number, Promise<CollabAccount>>();

export const useBot = create<State>((set, get) => ({
  enabled: localStorage.getItem("cc.collaboration.mode") === "true",
  id: initialId,
  history: [initialId],
  index: 0,
  project: null,
  sources: {},
  rooms: [],
  drafts: {},
  quotes: {},
  refs: {},
  resources: {},
  updateResources: (id, update) => set((s) => ({
    resources: { ...s.resources, [id]: update(s.resources[id] ?? EMPTY_RESOURCES) },
  })),
  modeDrafts: {},
  prefs: DEFAULT_PREFS,
  accounts: [],
  accountsLoading: false,
  refreshingAccountIds: [],
  roles: [],
  rolesLoading: false,
  issue: "",
  scanning: false,
  toggle: (enabled) => {
    localStorage.setItem("cc.collaboration.mode", String(enabled));
    set({ enabled });
  },
  reload: async () => {
    const seq = ++revision;
    try {
      const rooms = await botApi.rooms();
      if (seq !== revision) return;
      const { id } = get();
      if (id && !rooms.some((r) => r.id === id && !r.archived)) {
        saveId(null);
        set({ id: null, index: 0, history: [null] });
      }
      set({ rooms, issue: "" });
    } catch (e) {
      if (seq === revision) set({ issue: String(e) });
    }
  },
  loadPrefs: async () => {
    try {
      const g = await api.getGlobalSettings();
      set({
        prefs: {
          defaultMode: g.collab_default_mode ?? DEFAULT_PREFS.defaultMode,
          autoExpandTools: g.collab_auto_expand_tools ?? DEFAULT_PREFS.autoExpandTools,
          autoExpandThinking: g.collab_auto_expand_thinking ?? DEFAULT_PREFS.autoExpandThinking,
          showContextBar: g.collab_show_context_bar ?? DEFAULT_PREFS.showContextBar,
        },
      });
    } catch {
      /* 使用默认值 */
    }
  },
  applyPrefs: (next) => set((s) => ({ prefs: { ...s.prefs, ...next } })),
  loadAccounts: async (refresh = false) => {
    const batchSeq = ++accountsRevision;
    const loadSeq = ++latestLoadSeq;
    if (refresh) {
      latestForcedLoadSeq = batchSeq;
      inFlightForcedLoads += 1;
    }
    activeAccountsLoads += 1;
    set({ accountsLoading: true });
    try {
      const list = await botApi.accounts(undefined, refresh);
      const currentAccounts = get().accounts;
      if (!refresh && currentAccounts.length > 0) {
        if (inFlightForcedLoads > 0 || latestForcedLoadSeq > batchSeq || loadSeq < latestLoadSeq) {
          return currentAccounts;
        }
      } else if (refresh && batchSeq < latestForcedLoadSeq && currentAccounts.length > 0) {
        return currentAccounts;
      }
      lastCompletedLoadSeq = Math.max(lastCompletedLoadSeq, batchSeq);
      set((s) => {
        const currentById = new Map(s.accounts.map((a) => [a.id, a]));
        return {
          accounts: list.map((item) => {
            const knownSeq = accountLatestSeq[item.id] ?? 0;
            if (knownSeq > batchSeq && currentById.has(item.id)) {
              return currentById.get(item.id)!;
            }
            accountLatestSeq[item.id] = Math.max(knownSeq, batchSeq);
            return item;
          }),
        };
      });
      return get().accounts;
    } catch {
      return get().accounts;
    } finally {
      if (refresh) inFlightForcedLoads = Math.max(0, inFlightForcedLoads - 1);
      activeAccountsLoads = Math.max(0, activeAccountsLoads - 1);
      if (activeAccountsLoads === 0) {
        set({ accountsLoading: false });
      }
    }
  },
  refreshAccount: (accountId) => {
    const inflight = pendingAccountRefreshes.get(accountId);
    if (inflight) return inflight;
    const reqSeq = ++accountsRevision;
    set((s) => ({
      refreshingAccountIds: s.refreshingAccountIds.includes(accountId)
        ? s.refreshingAccountIds
        : [...s.refreshingAccountIds, accountId],
    }));
    const req = botApi
      .refreshAccount(accountId)
      .then((updated) => {
        const knownSeq = accountLatestSeq[updated.id] ?? 0;
        if (knownSeq > reqSeq) {
          return get().accounts.find((a) => a.id === updated.id) ?? updated;
        }
        let landed = updated;
        set((s) => {
          const exists = s.accounts.some((a) => a.id === updated.id);
          if (!exists && lastCompletedLoadSeq >= reqSeq) {
            return s;
          }
          accountLatestSeq[updated.id] = reqSeq;
          landed = updated;
          return {
            accounts: exists
              ? s.accounts.map((a) => (a.id === updated.id ? updated : a))
              : [...s.accounts, updated],
          };
        });
        return landed;
      })
      .finally(() => {
        pendingAccountRefreshes.delete(accountId);
        set((s) => ({
          refreshingAccountIds: s.refreshingAccountIds.filter((id) => id !== accountId),
        }));
      });
    pendingAccountRefreshes.set(accountId, req);
    return req;
  },
  loadRoles: async () => {
    set({ rolesLoading: true });
    try {
      const list = await botApi.roles();
      set({ roles: list });
      return list;
    } catch {
      return get().roles;
    } finally {
      set({ rolesLoading: false });
    }
  },
  scan: (refresh = false) => {
    if (get().scanning) return;
    set({ scanning: true });
    void Promise.all(
      agents.map(async (agent) => {
        let source: Source;
        try {
          source = await http.get<Source>(base + "/agents/" + agent + "?refresh=" + refresh);
        } catch (e) {
          source = { agent, installed: false, models: [], error: String(e), path: "" };
        }
        set((s) => ({ sources: { ...s.sources, [agent]: source } }));
      }),
    ).finally(() => set({ scanning: false }));
  },
  go: (id, project) => {
    const state = get();
    const history = state.history.slice(0, state.index + 1);
    if (id !== state.id) history.push(id);
    saveId(id);
    set({
      id,
      project: project ?? state.rooms.find((r) => r.id === id)?.project ?? state.project,
      history,
      index: history.length - 1,
    });
  },
  step: (dir) => {
    const s = get();
    let index = s.index + dir;
    while (index >= 0 && index < s.history.length) {
      const id = s.history[index];
      if (!id || s.rooms.some((r) => r.id === id && !r.archived)) {
        saveId(id);
        set({ id, index });
        return;
      }
      index += dir;
    }
  },
  draft: (id, value) => set((s) => ({ drafts: { ...s.drafts, [id]: value } })),
  setRefs: (id, refs) => set((s) => ({ refs: { ...s.refs, [id]: refs } })),
  setRoomMode: (id, mode) => set((s) => ({ modeDrafts: { ...s.modeDrafts, [id]: mode } })),
  patchLocalRoom: (room) =>
    set((s) => ({
      rooms: s.rooms.map((r) => (r.id === room.id ? room : r)),
    })),
}));
