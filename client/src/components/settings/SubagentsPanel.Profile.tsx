import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
    api, type GlobalSettingsIn, type GlobalSettingsOut, type ModelOut, type SubagentExecutionMode,
    type SubagentProfileDetail, type SubagentProfileInput, type SubagentProfileOut,
  } from "../../api/client";
import { IconAlertCircle, IconCheckCircle, IconRotateCcw, IconSpinner, IconTrash } from "../icons";
import { type MenuEntry } from "../ui";
import {
    INHERITED_EFFORTS, clampConcurrency, type DialogKind, type Pending, type PreviewFormat, type PromptTab,
    type PromptView,
  } from "./SubagentsPanel.shared";

function useSubagentsPanelProfile() {
  const [members, setMembers] = useState<SubagentProfileOut[]>([]);
  const [models, setModels] = useState<ModelOut[]>([]);
  const [settings, setSettings] = useState<GlobalSettingsOut | null>(null);
  const [loadError, setLoadError] = useState("");
  const [settingsError, setSettingsError] = useState("");
  const [limitText, setLimitText] = useState("");
  const [selected, setSelected] = useState<number | null>(null);
  const [narrowDetail, setNarrowDetail] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const [, redraw] = useState(0);
  const [detailError, setDetailError] = useState("");
  const [modelOpen, setModelOpen] = useState(false);
  const [promptView, setPromptView] = useState<PromptView>("edit");
  const [previewFormat, setPreviewFormat] = useState<PreviewFormat>("standard");
  const [preview, setPreview] = useState<SubagentProfileDetail["preview"] | null>(null);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [dialogError, setDialogError] = useState("");
  const [busy, setBusy] = useState(false);
  const [newName, setNewName] = useState("");
  const [newMode, setNewMode] = useState<SubagentExecutionMode>("readonly");
  const [newDesc, setNewDesc] = useState("");

  const records = useRef(new Map<number, Pending>());
  const settingsChain = useRef(Promise.resolve());
  const limitTimer = useRef<ReturnType<typeof setTimeout>>();
  const pendingLimit = useRef<number>();
  const currentSelection = useRef<number | null>(null);
  const mounted = useRef(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout>>();

  const nameId = useId();
  const descId = useId();
  const newNameId = useId();
  const newDescId = useId();

  const load = useCallback(async () => {
    setLoadError("");
    const [team, config, availableModels] = await Promise.allSettled([
      api.listSubagents(), api.getGlobalSettings(), api.listModels(),
    ]);
    if (!mounted.current) return;
    if (team.status === "fulfilled") {
      const sorted = [...team.value].sort((a, b) =>
        Number(b.builtin) - Number(a.builtin)
        || (a.builtin && b.builtin ? Number(a.execution_mode === "agent") - Number(b.execution_mode === "agent") : a.id - b.id));
      setMembers(sorted);
      setSelected((previous) => previous ?? sorted[0]?.id ?? null);
    }
    if (config.status === "fulfilled") {
      setSettings(config.value);
      setLimitText(String(config.value.max_concurrent_subagents ?? 4));
    }
    if (availableModels.status === "fulfilled") setModels(availableModels.value.filter((model) => model.is_active));
    if ([team, config, availableModels].some((value) => value.status === "rejected")) {
      setLoadError("部分团队设置加载失败，请重试。");
    }
  }, []);

  const saveMember = useCallback(async function flush(id: number): Promise<void> {
    const entry = records.current.get(id);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    if (entry.saving) {
      await entry.saving;
      if (entry.error) return;
      return flush(id);
    }
    if (!Object.keys(entry.draft).length) return;
    const sent = entry.draft;
    entry.error = undefined;
    entry.draft = {};
    entry.sending = sent;
    entry.saving = (async () => {
      try {
        const saved = await api.updateSubagent(id, { ...sent, revision: entry.saved.revision });
        entry.saved = {
          ...entry.saved, ...saved,
          system_prompt: sent.reset ? null : sent.system_prompt === undefined ? entry.saved.system_prompt : sent.system_prompt,
        };
        if (sent.reset || sent.execution_mode) {
          entry.saved = await api.getSubagent(id).catch(() => entry.saved);
        }
        if (mounted.current) setMembers((items) => items.map((row) => row.id === id ? saved : row));
      } catch (error) {
        entry.draft = { ...sent, ...entry.draft };
        entry.error = String(error);
      } finally {
        entry.sending = undefined;
        entry.saving = undefined;
        if (mounted.current) redraw((version) => version + 1);
      }
    })();
    if (mounted.current) redraw((version) => version + 1);
    await entry.saving;
  }, []);

  const saveSettings = useCallback((patch: GlobalSettingsIn) => {
    if (mounted.current) {
      setSettings((current) => current ? { ...current, ...patch } : current);
      setSettingsError("");
    }
    settingsChain.current = settingsChain.current.then(async () => {
      try {
        await api.setGlobalSettings(patch);
      } catch (error) {
        if (mounted.current) {
          setSettingsError("保存团队设置失败。" + String(error));
          const config = await api.getGlobalSettings().catch(() => null);
          if (config && mounted.current) {
            setSettings((current) => current ? {
              ...current,
              ...Object.fromEntries(Object.keys(patch).map((key) => [key, config[key as keyof GlobalSettingsOut]])),
            } : config);
            if (patch.max_concurrent_subagents !== undefined) {
              setLimitText(String(config.max_concurrent_subagents ?? 4));
            }
          }
        }
      }
    });
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
      for (const id of records.current.keys()) void saveMember(id);
      clearTimeout(limitTimer.current);
      clearTimeout(copyTimer.current);
      if (pendingLimit.current !== undefined) saveSettings({ max_concurrent_subagents: pendingLimit.current });
    };
  }, [load, saveMember, saveSettings]);

  const openDetail = useCallback(async (id: number) => {
    setDetailError("");
    if (records.current.has(id)) return;
    try {
      const data = await api.getSubagent(id);
      if (!records.current.has(id)) records.current.set(id, { saved: data, draft: {} });
      if (mounted.current) redraw((version) => version + 1);
    } catch (error) {
      if (mounted.current && currentSelection.current === id) setDetailError(String(error));
    }
  }, []);

  useEffect(() => {
    currentSelection.current = selected;
    setModelOpen(false);
    setPromptView("edit");
    setPreview(null);
    setCopiedPrompt(false);
    if (selected === null) return;
    void openDetail(selected);
    return () => { void saveMember(selected); };
  }, [openDetail, saveMember, selected]);

  const edit = (patch: SubagentProfileInput, delayed = false) => {
    if (selected === null) return;
    const entry = records.current.get(selected);
    if (!entry) return;
    entry.draft = { ...entry.draft, ...patch };
    redraw((version) => version + 1);
    clearTimeout(entry.timer);
    if (delayed) entry.timer = setTimeout(() => { void saveMember(selected); }, 300);
    else void saveMember(selected);
  };

  const selectPromptView = async (value: PromptView) => {
    setPromptView(value);
    if (value === "standard" || value === "ta3") setPreviewFormat(value);
    if (selected === null || (value !== "standard" && value !== "ta3")) return;
    const id = selected;
    setPreview(null);
    await saveMember(id);
    if (records.current.get(id)?.error) {
      if (currentSelection.current === id) setPromptView("edit");
      return;
    }
    try {
      const data = await api.getSubagent(id);
      if (currentSelection.current === id) setPreview(data.preview);
    } catch (error) {
      if (currentSelection.current === id) setDetailError(String(error));
    }
  };

  const switchPromptTab = (tab: PromptTab) => {
    if (tab === "preview") void selectPromptView(previewFormat);
    else void selectPromptView(tab);
  };

  const changeLimit = (raw: string, immediate = false) => {
    setLimitText(raw);
    clearTimeout(limitTimer.current);
    pendingLimit.current = undefined;
    const parsed = Number(raw);
    if (!raw.trim() || !Number.isFinite(parsed)) return;
    const value = clampConcurrency(parsed);
    if (immediate) {
      setLimitText(String(value));
      saveSettings({ max_concurrent_subagents: value });
      return;
    }
    pendingLimit.current = value;
    limitTimer.current = setTimeout(() => {
      pendingLimit.current = undefined;
      setLimitText(String(value));
      saveSettings({ max_concurrent_subagents: value });
    }, 300);
  };

  const stepLimit = (delta: number) => {
    const base = Number(limitText);
    const current = Number.isFinite(base) && limitText.trim() ? base : (settings?.max_concurrent_subagents ?? 4);
    changeLimit(String(clampConcurrency(current + delta)), true);
  };

  const entry = selected === null ? undefined : records.current.get(selected);
  const saved = entry?.saved;
  const draft = { ...entry?.sending, ...entry?.draft };
  const member = saved && {
    ...saved, ...draft,
    display_name: draft?.name ?? saved.display_name,
  };
  const selectedModel = models.find((model) => model.id === member?.model_id);
  const effortOptions = member?.model_id ? selectedModel?.reasoning_efforts ?? [] : INHERITED_EFFORTS;
  const effortUnsupported = Boolean(member?.model_id && effortOptions.length === 0);
  const draftPrompt = draft?.system_prompt === undefined ? saved?.system_prompt : draft.system_prompt;
  const isPromptCustomized = draftPrompt !== null && draftPrompt !== undefined;
  const shownPrompt = promptView === "edit" ? draftPrompt ?? saved?.default_prompt
    : promptView === "default" ? saved?.default_prompt
    : preview?.[promptView === "ta3" ? "ta3" : "standard"];
  const promptTopTab: PromptTab = promptView === "edit" || promptView === "default" ? promptView : "preview";

  const memberGroups = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    const visible = members.filter((row) =>
      !q || row.display_name.toLowerCase().includes(q) || (row.description ?? "").toLowerCase().includes(q));
    return [
      { key: "builtin", title: "内置角色", items: visible.filter((row) => row.builtin) },
      { key: "custom", title: "自定义成员", items: visible.filter((row) => !row.builtin) },
    ].filter((group) => group.items.length > 0);
  }, [filterQuery, members]);

  const showDialog = (kind: DialogKind) => {
    setDialogError("");
    if (kind === "create") {
      setNewName("");
      setNewMode("readonly");
      setNewDesc("");
    }
    setDialog(kind);
  };

  const confirmDialog = async () => {
    setBusy(true);
    setDialogError("");
    try {
      if (dialog === "create") {
        const payload: SubagentProfileInput & { name: string } = {
          name: newName.trim(),
          execution_mode: newMode,
          ...(newDesc.trim() ? { description: newDesc.trim() } : {}),
        };
        const data = await api.createSubagent(payload);
        records.current.set(data.id, { saved: data, draft: {} });
        setMembers((items) => [...items, data]);
        setSelected(data.id);
        setNarrowDetail(true);
      } else if (selected !== null && dialog === "delete") {
        await saveMember(selected);
        await api.deleteSubagent(selected);
        records.current.delete(selected);
        const remaining = members.filter((item) => item.id !== selected);
        setMembers(remaining);
        setSelected(remaining[0]?.id ?? null);
        setNarrowDetail(false);
      } else if (selected !== null && entry && dialog === "reset") {
        clearTimeout(entry.timer);
        entry.timer = undefined;
        entry.draft = {};
        await saveMember(selected);
        if (entry.error) throw new Error(entry.error);
        await api.updateSubagent(selected, { reset: "all", revision: entry.saved.revision });
        entry.saved = await api.getSubagent(selected);
        setMembers((items) => items.map((item) => item.id === selected ? entry.saved : item));
        setPromptView("edit");
      } else if (selected !== null && entry && dialog === "resetPrompt") {
        clearTimeout(entry.timer);
        entry.timer = undefined;
        delete entry.draft.system_prompt;
        await saveMember(selected);
        if (entry.error) throw new Error(entry.error);
        const updated = await api.updateSubagent(selected, { reset: "prompt", revision: entry.saved.revision });
        entry.saved = { ...entry.saved, ...updated, system_prompt: null };
        entry.saved = await api.getSubagent(selected).catch(() => entry.saved);
        setMembers((items) => items.map((item) => item.id === selected ? entry.saved : item));
        setPromptView("edit");
      }
      setDialog(null);
    } catch (error) {
      setDialogError(String(error));
    } finally {
      setBusy(false);
    }
  };

  const copyDefaultPrompt = () => {
    const text = saved?.default_prompt ?? "";
    if (!text) return;
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedPrompt(true);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopiedPrompt(false), 1200);
    }).catch(() => {});
  };

  const limitNum = clampConcurrency(Number(limitText) || (settings?.max_concurrent_subagents ?? 4));
  const teamEnabled = settings?.subagent_enabled !== false;

  const menuEntries: MenuEntry[] = member ? [
    member.builtin
      ? {
          key: "reset",
          label: "恢复默认配置",
          icon: <IconRotateCcw size={13} />,
          onSelect: () => showDialog("reset"),
        }
      : {
          key: "delete",
          label: "删除成员",
          icon: <IconTrash size={13} />,
          danger: true,
          onSelect: () => showDialog("delete"),
        },
  ] : [];

  const saveIndicator = entry?.error
    ? { tone: "is-error", icon: <IconAlertCircle size={13} />, text: "保存失败" }
    : entry?.saving || (entry && Object.keys(entry.draft).length > 0)
    ? { tone: "is-saving", icon: <IconSpinner size={13} />, text: "正在保存…" }
    : { tone: "is-saved", icon: <IconCheckCircle size={13} />, text: "已保存" };
  return {
    members, models, settings, loadError, settingsError, limitText, setLimitText, selected, setSelected,
    narrowDetail, setNarrowDetail, filterQuery, setFilterQuery, redraw, detailError, setDetailError, modelOpen,
    setModelOpen, promptView, setPromptView, previewFormat, rulesOpen, setRulesOpen, copiedPrompt, dialog,
    setDialog, dialogError, busy, newName, setNewName, newMode, setNewMode, newDesc, setNewDesc, pendingLimit,
    nameId, descId, newNameId, newDescId, load, saveMember, saveSettings, openDetail, edit, selectPromptView,
    switchPromptTab, changeLimit, stepLimit, entry, saved, member, selectedModel, effortOptions, effortUnsupported,
    isPromptCustomized, shownPrompt, promptTopTab, memberGroups, showDialog, confirmDialog, copyDefaultPrompt,
    limitNum, teamEnabled, menuEntries, saveIndicator,
  } as const;
}

export { useSubagentsPanelProfile };
