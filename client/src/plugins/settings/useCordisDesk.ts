/** plan-20261216-extensions：以一次桌面状态推送为准；迟到读、操作回执和旧详情不能覆盖新列表。 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { Entry, DeskView } from "../../../../frontend/src/installed/CordisInventory";

export interface DesktopPlugin extends Entry { dir: string; error: string | null; warnings: string[] }
type Outcome = { ok: boolean; canceled?: boolean; error?: string; plugin?: DesktopPlugin; plugins?: DesktopPlugin[] };
type Note = { plugin: string; message: string };
type Bridge = {
  cordisStatus?: () => Promise<DesktopPlugin[]>;
  cordisReload?: () => Promise<DesktopPlugin[]>;
  cordisInstall?: () => Promise<Outcome>;
  cordisUninstall?: (name: string) => Promise<Outcome>;
  cordisSetEnabled?: (name: string, enabled: boolean) => Promise<Outcome>;
  onCordisNotify?: (fn: (p: Note) => void) => () => void;
  onCordisChanged?: (fn: (data: DesktopPlugin[]) => void) => () => void;
};

export const DSH_SOURCE = "第三方插件（DSH）";
const bounded = (x: unknown, n = 2000) => typeof x === "string" ? x.slice(0, n) : "";
const identity = (p: DesktopPlugin) => JSON.stringify([p.id, p.name, p.version, p.dir]);

function projectList(data: unknown) {
  if (!Array.isArray(data)) return;
  const ids = new Set<string>();
  const rows: DesktopPlugin[] = [];
  for (const raw of data) {
    if (!raw || typeof raw.id !== "string" || !raw.id || ids.has(raw.id) ||
        typeof raw.name !== "string" || !raw.name.trim() ||
        !["loading", "loaded", "failed", "disabled"].includes(raw.status)) return;
    ids.add(raw.id);
    const warnings = Array.isArray(raw.warnings)
      ? raw.warnings.slice(0, 20).map((x: unknown) => bounded(x)).filter(Boolean) : [];
    rows.push({
      id: raw.id, name: raw.name, dir: bounded(raw.dir), version: bounded(raw.version) || null,
      description: bounded(raw.description), error: bounded(raw.error) || null, status: raw.status,
      warnings, warningCount: warnings.length,
      hasClient: raw.hasClient === true, clientPlatform: bounded(raw.clientPlatform) || null,
    });
  }
  return rows;
}

type Intent = { kind: "reload" } | { kind: "install" } | { kind: "remove"; row: DesktopPlugin } |
  { kind: "toggle"; row: DesktopPlugin; next: boolean };
const notifications = new WeakMap<Bridge, Note[]>();

function verified(action: Intent, result: Outcome, rows: DesktopPlugin[]) {
  if (action.kind === "reload") return true;
  if (action.kind === "remove") {
    return !rows.some(row => row.name === action.row.name || row.id === action.row.id);
  }
  const expected = action.kind === "install" ? projectList([result.plugin])?.[0] : action.row;
  if (!expected?.dir) return false;
  const named = rows.filter(row => row.name === expected.name);
  if (named.length !== 1 || identity(named[0]) !== identity(expected)) return false;
  const status = named[0].status;
  if (action.kind === "toggle") return status === (action.next ? "loaded" : "disabled");
  return (status === "loaded" || status === "disabled") && status === expected.status;
}

export function useCordisDesk(query: string) {
  const api = (window as unknown as { chatcoderAPI?: Bridge }).chatcoderAPI;
  const [stage, setStage] = useState<DeskView["stage"]>(api?.cordisStatus ? "loading" : "desktop");
  const [list, setList] = useState<DesktopPlugin[]>([]);
  const [action, setAction] = useState<Intent["kind"] | null>(null);
  const busy = action !== null;
  const [notice, setNotice] = useState<DeskView["notice"]>(null);
  const [notes, setNotes] = useState<Note[]>(() => api ? notifications.get(api) ?? [] : []);
  const [detailKey, select] = useState("");
  const [removeKey, confirm] = useState("");
  const current = useRef({ live: false, ready: false, revision: 0, writing: false, rows: [] as DesktopPlugin[] });

  function accept(raw: unknown) {
    const state = current.current;
    const rows = projectList(raw);
    state.ready = !!rows;
    if (!rows) { setStage("error"); return; }
    state.rows = rows;
    setList(rows);
    setStage("ready");
    select(prev => prev && rows.some(r => identity(r) === prev) ? prev : "");
    confirm(prev => prev && rows.some(r => identity(r) === prev) ? prev : "");
  }

  async function read() {
    const state = current.current;
    if (!api?.cordisStatus || !state.live || state.writing) return;
    const revision = ++state.revision;
    setStage("loading");
    state.ready = false;
    try {
      const rows = await api.cordisStatus();
      if (state.live && revision === state.revision) accept(rows);
    } catch {
      if (state.live && revision === state.revision) setStage("error");
    }
  }

  useEffect(() => {
    if (!api?.cordisStatus) return;
    const state = current.current;
    state.live = true;
    const unlist = api.onCordisChanged?.(rows => {
      if (!state.live) return;
      state.revision++;
      accept(rows);
    });
    const unnote = api.onCordisNotify?.(p => {
      if (!state.live || !p) return;
      const note = { plugin: bounded(p.plugin, 160), message: bounded(p.message, 1024) };
      if (note.message) {
        const next = [note, ...(notifications.get(api) ?? [])].slice(0, 8);
        notifications.set(api, next);
        setNotes(next);
      }
    });
    void read();
    return () => {
      state.live = false;
      state.revision++;
      unlist?.();
      unnote?.();
    };
  }, [api]);

  async function run(action: Intent, fn: () => Promise<Outcome>) {
    const state = current.current;
    if (!state.live || state.writing || (!state.ready && action.kind !== "reload")) return;
    state.writing = true;
    const revision = ++state.revision;
    setAction(action.kind);
    setNotice(null);
    let check = false;
    try {
      const res = await fn();
      if (!state.live || res?.canceled === true) return;
      if (res?.ok !== true) {
        setNotice({ error: true, text: bounded(res?.error) || "插件操作未完成，请重新读取列表核对。" });
        check = revision === state.revision;
        return;
      }
      // 主进程可能先推送新目录再返回旧快照；仅以当前已确认的完整列表判定操作。
      if (revision === state.revision) accept(res.plugins);
      if (!state.ready || !verified(action, res, state.rows)) {
        setNotice({ error: true, text: "操作结果与插件列表不一致，请核对插件状态，不要重复执行。" });
        check = !state.ready || revision === state.revision;
        return;
      }
      if (action.kind === "install") setNotice({ error: false, text: "插件已安装，请核对加载状态。" });
      if (action.kind === "remove") setNotice({ error: false, text: "已卸载 " + action.row.name });
    } catch {
      if (!state.live) return;
      setNotice({ error: true, text: "未收到操作结果，请核对插件状态，不要重复执行。" });
      check = revision === state.revision;
    } finally {
      state.writing = false;
      if (state.live) {
        setAction(null);
        if (check) void read();
      }
    }
  }

  const names = useMemo(() => {
    const count = new Map<string, number>();
    for (const row of list) count.set(row.name, 1 + (count.get(row.name) ?? 0));
    return count;
  }, [list]);
  const byId = useMemo(() => new Map(list.map(p => [p.id, p])), [list]);
  const normalized = query.trim().toLowerCase();
  const matches = useMemo(() => {
    const result: Entry[] = [];
    for (const p of list) {
      if (normalized && ![p.name, p.description, "dsh"].some(s => s.toLowerCase().includes(normalized))) continue;
      result.push({ id: p.id, name: p.name, description: p.description, version: p.version, status: p.status,
        warningCount: p.warningCount, hasClient: p.hasClient });
    }
    return result;
  }, [list, normalized]);
  const detail = detailKey ? list.find(p => identity(p) === detailKey) : undefined;
  const pending = removeKey ? list.find(p => identity(p) === removeKey) : undefined;

  function writable(row?: DesktopPlugin) {
    const state = current.current;
    return !!row?.dir && state.ready && state.live && !state.writing &&
      row.status !== "loading" && names.get(row.name) === 1 &&
      state.rows.some(item => item === row);
  }
  const desk: DeskView = {
    stage, query: normalized, matches, total: list.length, busy,
    enabled: list.filter(p => p.status === "loaded").length, notice, notifications: notes,
    canInstall: !!api?.cordisInstall && stage === "ready", canReload: !!api?.cordisReload,
    retry: () => void read(),
    reload: () => {
      if (api?.cordisReload) void run({ kind: "reload" }, async () => ({ ok: true, plugins: await api.cordisReload!() }));
    },
    install: () => {
      if (api?.cordisInstall) void run({ kind: "install" }, api.cordisInstall);
    },
    details(id) {
      const row = byId.get(id);
      if (row && current.current.rows.includes(row)) select(identity(row));
    },
    canSwitch(id) {
      const row = byId.get(id);
      return !!row?.dir && row.status !== "loading" && !!api?.cordisSetEnabled && names.get(row.name) === 1 && stage === "ready";
    },
    change(id, next) {
      const row = byId.get(id);
      if (!row || !api?.cordisSetEnabled || !writable(row) || (row.status === "disabled") !== next) return;
      void run({ kind: "toggle", row, next }, () => api.cordisSetEnabled!(row.name, next));
    },
  };

  return {
    desk, detail, pending, list, action,
    canRemoveRow: (id: string) => !!api?.cordisUninstall && writable(byId.get(id)),
    askRemoveRow(id: string) {
      const target = byId.get(id);
      if (target && api?.cordisUninstall && writable(target)) confirm(identity(target));
    },
    close: () => select(""), cancel: () => confirm(""),
    canRemove: !!api?.cordisUninstall && writable(detail),
    askRemove() {
      if (!detail || !writable(detail)) return;
      confirm(identity(detail));
      select("");
    },
    remove() {
      if (!pending || !api?.cordisUninstall || !writable(pending)) return;
      void run({ kind: "remove", row: pending }, () => api.cordisUninstall!(pending.name))
        .finally(() => confirm(""));
    },
  };
}
