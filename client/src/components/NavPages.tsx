/** 左侧导航页（v7 对齐 ZCode；plan-248-1258 M4 统一为「自动化」并复用共享创建弹窗）。
 *  plan-282-1441（#6/#9）：原 SkillsPage / McpPage 已移除——技能与连接器并入「拓展」；
 *  plan-41-198：左面板「拓展」= 市场视图（MarketPanel），设置页「拓展」= 已安装管理（InstalledPanel）。 */
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type ScheduledTaskOut } from "../api/client";
import { useChatStore } from "../store/chat";
import {
  IconCalendar, IconCheckSquare, IconFileText, IconMoreHorizontal, IconPlus,
  IconTarget, IconTrash, IconZap,
} from "./icons";
import { ScheduledTaskFormModal, cronToForm, describeCron, type TaskForm } from "./settings/ScheduledTaskFormModal";
import { Button, CardRow, IconButton, Menu, PageShell, Section, Switch } from "./ui";
import { ConfirmDialog } from "./ConfirmDialog";

/** 任务模板（对齐 zcode 自动化页） */
const REVIEW_TEMPLATES = [
  // 「站会摘要」与下面的「发布简报」同为「读代码现状、产出摘要文档」，用同一个文档图形；
  // 原先用 IconClipboard 画出来是复制图标，同列表里两种摘要用了不同语义的图。
  { icon: <IconFileText size={15} />, name: "Git 站会摘要", desc: "每周五总结这一周发生的事情。", cron: "0 13 * * 5", prompt: "总结本周 git 提交、模块变化与待跟进事项，生成站会摘要。" },
  { icon: <IconZap size={15} />, name: "CI 失败与不稳定测试报告", desc: "汇总近期 CI 失败和不稳定测试，并分析可能原因。", cron: "0 13 * * *", prompt: "汇总近期 CI 失败和不稳定测试，并分析可能原因。" },
  { icon: <IconCheckSquare size={15} />, name: "文档同步检查", desc: "检查 README、docs、配置说明和使用示例是否与当前代码一致。", cron: "0 13 * * 3", prompt: "检查 README、docs、配置说明和使用示例是否与当前代码一致，列出不一致处。" },
];
const CRON_TEMPLATES = [
  { icon: <IconTarget size={15} />, name: "晨会动态", desc: "汇总上一个工作日以来的提交、模块变化与待跟进事项。", cron: "0 9 * * 1-5", prompt: "汇总上一个工作日以来的 git 提交、模块变化与待跟进事项。" },
  { icon: <IconZap size={15} />, name: "风险扫描", desc: "检查最近 24 小时的代码变更，报告有直接证据的高置信风险。", cron: "0 10 * * *", prompt: "检查最近 24 小时的代码变更，报告有直接证据的高置信风险。" },
  { icon: <IconFileText size={15} />, name: "发布简报", desc: "整理本周已合并变更，生成团队版与用户版发布摘要。", cron: "0 16 * * 5", prompt: "整理本周已合并变更，生成团队版与用户版发布摘要。" },
  { icon: <IconCheckSquare size={15} />, name: "文档同步检查", desc: "对照近期实现变更，找出可能遗漏的文档更新。", cron: "0 15 * * 3", prompt: "对照近期实现变更，找出可能遗漏的文档更新。" },
];

// plan-20261213-2：模板与编辑弹窗从同一份表达式生成时间，避免用户选中后看到另一种计划。
const templates = [
  { title: "检查与回顾", items: REVIEW_TEMPLATES },
  { title: "日常协作", items: CRON_TEMPLATES },
];

export function ScheduledPage() {
  const [tasks, setTasks] = useState<ScheduledTaskOut[] | null>(null);
  const latestLoad = useRef(0);
  const [deleting, setDeleting] = useState<ScheduledTaskOut | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<ScheduledTaskOut | null>(null);
  const [initial, setInitial] = useState<Partial<TaskForm> | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [keepAwake, setKeepAwake] = useState(() => localStorage.getItem("chatcoder.keepAwake") === "1");

  const load = useCallback(async () => {
    // plan-20261213-pages：区分未加载、失败和空列表，避免重试或快速改动后旧请求覆盖新状态。
    const request = ++latestLoad.current;
    setLoadError(false);
    try {
      const rows = await api.listScheduledTasks();
      if (request === latestLoad.current) setTasks(rows);
    } catch { if (request === latestLoad.current) setLoadError(true); }
  }, []);

  useEffect(() => { load(); }, [load]);

  // S3（plan-41-197）：开关语义 = “运行会话时保持电脑唤醒”——偏好只在运行期生效：
  //   有任何会话在跑（含后台/自动化任务）时才向主进程申请防休眠，全部跑完自动释放；
  //   主进程侧已改用 prevent-display-sleep（阻止显示器休眠，见 electron/main.cjs）。
  const anyRunning = useChatStore((s) => s.isRunning || s.sessions.some((x) => x.has_running || x.workflow_running));
  useEffect(() => {
    void window.chatcoderAPI?.setKeepAwake?.(keepAwake && anyRunning);
    localStorage.setItem("chatcoder.keepAwake", keepAwake ? "1" : "0");
  }, [keepAwake, anyRunning]);

  /** 模板 → 打开共享弹窗并预填（plan-248-1258 M4：与设置页同一表单） */
  const applyTemplate = (tpl: { name: string; cron: string; prompt: string }) => {
    const parsed = cronToForm(tpl.cron);
    setInitial({ name: tpl.name, prompt: tpl.prompt, ...parsed });
    setEditing(null);
    setShowForm(true);
  };

  const runNow = async (t: ScheduledTaskOut) => {
    setBusyId(t.id);
    try { await api.runScheduledTask(t.id); await load(); } catch { useChatStore.setState({ error: "试跑失败，请稍后重试。" }); }
    finally { setBusyId(null); }
  };

  const removeTask = async () => {
    if (!deleting || deletingBusy) return;
    setDeletingBusy(true);
    try {
      await api.deleteScheduledTask(deleting.id);
      setDeleting(null);
      await load();
    } catch {
      useChatStore.setState({ error: "删除失败，请稍后重试。" });
    } finally {
      setDeletingBusy(false);
    }
  };

  return (
    <PageShell width="wide" icon={<IconCalendar size={22} />} title="自动化"
      subtitle="按计划运行任务，或选择模板后调整时间和内容。"
      actions={<Button variant="primary" size="md" icon={<IconPlus size={15} />}
        onClick={() => { setEditing(null); setInitial(null); setShowForm(true); }}>新建自动化</Button>}>
      <Section title="我的任务" flush>
        {loadError ? (
          <CardRow title="任务列表加载失败">
            <Button variant="secondary" size="sm" onClick={() => void load()}>重试</Button>
          </CardRow>
        ) : !tasks ? (
          <CardRow title={<span role="status">正在加载任务…</span>} />
        ) : tasks.length === 0 ? (
          <CardRow title="还没有自动化任务" desc="点击右上角「新建自动化」，或从下方模板开始。" />
        ) : tasks.map((task) => (
          <CardRow key={task.id} title={task.name} desc={describeCron(task.cron)} className="automation-item">
            <IconButton icon={<IconZap size={15} />} title="立即试跑" aria-label={"立即试跑 " + task.name} disabled={busyId !== null} onClick={() => void runNow(task)} />
            <Button variant="secondary" size="sm" aria-label={"编辑 " + task.name} onClick={() => { setEditing(task); setInitial(null); setShowForm(true); }}>编辑</Button>
            <Switch aria-label={"启用" + task.name} checked={task.enabled} onChange={async (enabled) => {
              try { await api.updateScheduledTask(task.id, { enabled }); await load(); }
              catch { useChatStore.setState({ error: "未能更新任务状态，请稍后重试。" }); }
            }} />
            <Menu align="end" trigger={<IconButton aria-label={"更多操作 " + task.name} icon={<IconMoreHorizontal size={16} />} />}
              entries={[{ label: "删除任务", icon: <IconTrash size={14} />, danger: true, onSelect: () => setDeleting(task) }]} />
          </CardRow>
        ))}
        <CardRow title="运行会话时保持电脑唤醒">
          <Switch aria-label="保持电脑唤醒" checked={keepAwake} onChange={setKeepAwake} />
        </CardRow>
      </Section>
      {templates.map(({ title, items }) => (
        <Section key={title} title={title} bare>
          <div className="automation-grid">
            {items.map((item) => (
              <Button type="button" variant="outline" size="lg" key={item.name} className="automation-tpl" onClick={() => applyTemplate(item)}>
                <span className="automation-tpl-head">{item.icon} {item.name}</span>
                <span className="automation-tpl-desc">{item.desc}</span>
                <span className="automation-tpl-sched">{describeCron(item.cron)}</span>
              </Button>
            ))}
          </div>
        </Section>
      ))}
      <ConfirmDialog open={!!deleting} danger title="删除自动化任务" confirmLabel="删除" busy={deletingBusy}
        message={"确定删除「" + (deleting?.name ?? "") + "」？删除后将不再按计划运行。"}
        onCancel={() => setDeleting(null)} onConfirm={() => void removeTask()} />
      <ScheduledTaskFormModal
        open={showForm}
        editing={editing}
        initial={initial}
        onClose={() => { setShowForm(false); setEditing(null); setInitial(null); }}
        onSaved={() => void load()}
      />
    </PageShell>
  );
}
