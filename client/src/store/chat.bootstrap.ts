import {claimDraft} from "./drafts";
import { api } from "../api/client";
import { ApiError } from "../api/client";
import type { SessionOut } from "../api/client";
import { type ChatGet, type ChatSet, type ChatState } from "./chat.contracts";
import { chatRuntime } from "./chat.runtime";
import { _startHeartbeat, patchSession, setSessionRunning } from "./chat.lifecycle";
import { _snapshotSlice } from "./chat.snapshot";
import { _resetSessionState } from "./chat.recovery";

function createBootstrapActions(set: ChatSet, get: ChatGet) {
  return {

    loadSubsessionIndex: async () => {
      // plan-156-620：启动 / 子会话创建 / 建议卡接受可能并发触发——只认最后一次请求的结果，
      // 先发后回的旧响应不得覆盖新数据（否则刚建的子会话行会被抹掉）
      const seq = ++chatRuntime._subsessionIndexSeq;
      try {
        const list = await api.listSubsessionIndex();
        if (seq !== chatRuntime._subsessionIndexSeq) return;
        const buckets: Record<number, SessionOut[]> = {};
        for (const c of list) {
          if (c.side_parent_id == null) continue;
          (buckets[c.side_parent_id] ||= []).push(c);
        }
        set({ subsessionsByParent: buckets });
      } catch {
        // 拉取失败保持旧值（同 loadSubsessions）
      }
    },

    /** plan-156-619 S10：拉取当前会话的待处理建议。
     *  接口只返回 pending，因此「取消过」的建议刷新后天然不再出现，无需前端额外过滤。 */
    loadSuggestion: async (sessionId) => {
      try {
        const res = await api.getLatestSuggestion(sessionId);
        // 请求返回时会话可能已经切走：只在仍是当前会话时写入，避免卡片串到别的会话
        if (get().currentSessionId !== sessionId) return;
        set({ pendingSuggestion: res.suggestion ?? null });
      } catch {
        // 拉取失败不清空：宁可保留已有卡片，也不要因一次网络抖动把它抹掉
      }
    },

    /** plan-156-619 S10：取消建议。
     *  先请求后端置 dismissed（保证跨刷新不再出现），成功后再清本地；
     *  失败则保留卡片并提示，否则用户会以为「点了取消但其实没生效」。 */
    dismissSuggestion: async () => {
      const cur = get().pendingSuggestion;
      if (!cur) return;
      try {
        await api.dismissSuggestion(cur.id);
        set({ pendingSuggestion: null });
      } catch (e) {
        // 后端已是终态（已取消 / 已接受 / 已不存在）：本地卡片是过期残留，直接清掉，不当作失败
        if (e instanceof ApiError && /已处理过|不存在/.test(e.message)) {
          if (get().pendingSuggestion?.id === cur.id) set({ pendingSuggestion: null });
          return;
        }
        set({ error: "取消建议失败：" + String(e) });
      }
    },

    /** plan-560-2311 E4：接受建议的收尾统一收进 store。
     *
     * 为什么必须放这里：此前是卡片组件自己 await 接口 → 立刻清 pendingSuggestion → 再刷新。
     * 清掉 pendingSuggestion 会让卡片当场卸载，随后 refreshTurns / refreshMessages 抛错时
     * 组件的 setError 写在一个已卸载的组件上，用户看不到任何失败信息；同时「左栏该会话运行态」
     * 也没更新（只有顶层 isRunning 被置位），心跳未启动，60s 内无事件就永远停在旧状态。
     *
     * 这里按顺序做四件事，任一步失败都返回错误交给调用方展示：
     *   1) 调接口（后端在当前会话里开新一轮）；
     *   2) 归属校验后置顶层运行态；
     *   3) patchSession 更新左栏会话的 has_running（走统一入口，含 running_started_at）；
     *   4) 启动心跳兜底，再刷新 turns / messages。
     * **不清 pendingSuggestion**：由卡片在刷新成功后自行移除，失败时卡片仍挂载可重试。
     */
    acceptSuggestion: async (suggestionId) => {
      let res: { session_id: number; turn_id: number };
      try {
        res = await api.acceptSuggestion(suggestionId);
      } catch (e) {
        // 后端已是终态（已处理过 / 已不存在）：卡片是过期残留，交给调用方决定移除
        if (e instanceof ApiError && /已处理过|不存在/.test(e.message)) return { ok: false, stale: true };
        return { ok: false, error: "开始执行失败：" + String(e) };
      }

      const sid = get().currentSessionId;
      if (res?.session_id != null && res.session_id === sid) {
        set((s) => ({
          isRunning: true,
          runningTurnId: res.turn_id ?? null,
          interruptedTurnId: null,
          ...(sid != null ? patchSession(s, sid, (x) => setSessionRunning(x, true)) : {}),
        }));
        _startHeartbeat();
      }
      try {
        await get().refreshTurns();
        await get().refreshMessages();
      } catch (e) {
        // 刷新失败不影响「这一轮确实开始了」：运行态已置位，WS 事件仍会把内容推入
        return { ok: true, error: "刷新消息失败：" + String(e) };
      }
      return { ok: true };
    },

    loadModels: async () => {
      // allSettled：单边请求失败时保留旧值；成功的空结果必须生效，
      // 否则「删除/停用最后一个模型」后选择器仍展示陈旧列表。
      const [modelsRes, providersRes] = await Promise.allSettled([api.listModels(), api.listProviders()]);
      set({
        models: modelsRes.status === "fulfilled" ? modelsRes.value : get().models,
        providers: providersRes.status === "fulfilled" ? providersRes.value : get().providers,
      });
    },

    loadBootstrap: async () => {
      set({ loading: true, error: null });
      try {
        const [projects, sessions, models, providers] = await Promise.all([
          api.listProjects(),
          api.listSessions(),
          api.listModels().catch(() => []),
          api.listProviders().catch(() => []),
        ]);
        // 清理已归档或已删除的旧项目 ID。
        const activeProjects = projects.filter((p) => !p.archived);
        const current = get();
        const currentProject = activeProjects.find((p) => p.id === current.currentProjectId);
        const sessionProject = current.currentSessionId == null
          ? null
          : activeProjects.find((p) => p.id === sessions.find((s) => s.id === current.currentSessionId)?.project_id);
        set({
          projects,
          sessions,
          models: models.length > 0 ? models : get().models,
          providers: providers.length > 0 ? providers : get().providers,
          loading: false,
          currentProjectId: currentProject?.id ?? sessionProject?.id ?? activeProjects[0]?.id ?? null,
        });
        // 用户要求：启动后默认停留空态首页（新建任务），不自动进入最近会话
        if (activeProjects.length > 0 && !get().currentProjectId) {
          set({ currentProjectId: activeProjects[0].id });
        }
        // plan-156-620：子会话桶随会话列表一次性重建（左栏缩进展示的唯一来源）
        void get().loadSubsessionIndex();
      } catch (e) {
        set({ loading: false, error: String(e) });
      }
    },

    createProject: async (path, name, look) => {
      try {
        const project = await api.createProject({ path, name, icon: look?.icon ?? null, color: look?.color ?? null });
        // plan-20261009-ui U1：同路径幂等返回既有项目时替换原条目，而不是再前插一份（此前侧栏会出现重复项）
        set((s) => ({
          projects: s.projects.some((p) => p.id === project.id)
            ? s.projects.map((p) => (p.id === project.id ? project : p))
            : [project, ...s.projects],
          currentProjectId: project.id,
        }));
        return project;
      } catch (e) {
        // plan-278-1391: 同路径项目已归档 → 不做泛红报错，改为弹「恢复并打开」提示。
        // 后端返回 409 + detail{code:"project_archived", project_id, name}。
        if (e instanceof ApiError && (e.status === 409 || e.code === "project_archived")) {
          const d = (e.detail ?? {}) as { project_id?: number; name?: string; path?: string };
          const pid = Number(d.project_id ?? 0);
          if (pid > 0) {
            set({
              archivedProjectPrompt: {
                projectId: pid,
                name: String(d.name ?? ""),
                path: String(d.path ?? path),
              },
              error: null,
            });
            return null;
          }
        }
        set({ error: String(e) });
        return null;
      }
    },

    updateProjectLook: async (id, patch) => {
      try {
        const project = await api.updateProject(id, patch);
        set((s) => ({ projects: s.projects.map((p) => (p.id === id ? project : p)) }));
        return true;
      } catch (e) {
        set({ error: `保存项目失败：${String(e)}` });
        return false;
      }
    },

    /** plan-278-1391: 恢复被归档项目并选中（用户确认「恢复并打开」）。 */
    restoreArchivedProject: async (projectId) => {
      try {
        await api.updateProject(projectId, { archived: false });
        set({ archivedProjectPrompt: null });
        await get().loadBootstrap();
        await get().selectProject(projectId);
      } catch (e) {
        set({ error: String(e), archivedProjectPrompt: null });
      }
    },

    /** plan-278-1391: 关闭归档项目提示（用户取消）。 */
    dismissArchivedProjectPrompt: () => set({ archivedProjectPrompt: null }),

    selectProject: async (projectId) => {
      // v2.2: 切项目前快照当前会话（与 switchSession 保持一致的分桶语义）
      const prev = get();
      if (prev.currentSessionId != null) {
        const slice = _snapshotSlice(prev);
        set((s) => ({ sessionState: { ...s.sessionState, [prev.currentSessionId as number]: slice } }));
      }
      set({ currentProjectId: projectId, currentSessionId: null, ..._resetSessionState() });
      try {
        const sessions = await api.listSessions(projectId);
        set({ sessions });
        const active = sessions.find((s) => s.status !== "archived");
        if (active) await get().switchSession(active.id);
      } catch (e) {
        set({ error: String(e) });
      }
    },

    createSession: async (projectId, title, opts) => {
      const navigation = chatRuntime._sessionNavigationVersion;
      const { currentSessionId, currentProjectId } = get();
      try {
        // plan-547: 模型与权限模式在创建时一次落准（避免事后 updateSession 竞态与 UI 不同步）
        // plan-676: 首页目标同样随创建一次落准
        // plan-75-332: 权限模式 approval_mode 一并落准
        const session = await api.createSession({
          project_id: projectId,
          title,
          model_id: opts?.model_id ?? undefined,
          permission_mode: opts?.permission_mode ?? undefined,
          approval_mode: opts?.approval_mode ?? undefined,
          // 首页所选思考深度随创建一次落准——新会话从诞生起就有自己的档位，不靠全局最近值兜底
          reasoning_effort: opts?.reasoning_effort ?? undefined,
          goal_text: opts?.goal_text ?? undefined,
        });
        claimDraft(session.id,session.created_at,true);
        set((s) => ({ sessions: [session, ...s.sessions] }));
        // plan-20261122-message-send：创建请求迟到时，首条消息不能打断已发生的会话切换。
        if (chatRuntime._sessionNavigationVersion === navigation && get().currentSessionId === currentSessionId
          && get().currentProjectId === currentProjectId) await get().switchSession(session.id);
        return session.id;
      } catch (e) {
        set({ error: String(e) });
        return null;
      }
    },
  } satisfies Partial<ChatState>;
}

export { createBootstrapActions };
