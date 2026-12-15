/** 设置 → 协作模式（plan-20261213-collab-overhaul）：
 *  本机软件接入检测与自定义路径、接力与上下文交接策略、三端执行权限与实时展示偏好。
 *  严格遵循「修改即保存」（AGENTS §2）：开关/分段即时落盘，输入框与滑块 300ms 防抖并在卸载时补发。 */
import { useEffect, useRef, useState } from "react";
import { api, type GlobalSettingsOut } from "../../api/client";
import { collabSettingsWriter } from "./collabSettingsWriter";
import { notify } from "../../store/toast";
import { IconChevronRight } from "../icons";
import { AccountQuotaPanel } from "../collaboration/AccountQuotaPanel";
import { Avatar, icon } from "../collaboration/Common";
import { agents, names, type CollabMode } from "../collaboration/model";
import { RoleManagerPanel } from "../collaboration/RoleManagerPanel";
import { useBot } from "../collaboration/store";
import { Badge, Button, CardRow, Collapse, Input, PageTransition, Section, Segmented, StepSlider, Switch, Textarea, Tooltip } from "../ui";
import "../../styles/collab-settings.css";

const ROUND_STEPS = [0, 1, 2, 4, 6, 8, 10];
const CHAR_STEPS = [2000, 4000, 8000, 16000, 32000];
const TIMEOUT_STEPS = [300, 600, 900, 1800, 0];

interface CollabConfig {
  collab_default_mode: CollabMode;
  collab_handoff_rounds: number;
  collab_handoff_max_chars: number;
  collab_handoff_include_tools: boolean;
  collab_system_prompt: string;
  collab_codex_sandbox: "read-only" | "workspace-write" | "danger-full-access";
  collab_codex_approval: "on-request" | "untrusted" | "never";
  collab_codex_path: string;
  collab_agy_mode: "auto" | "accept-edits" | "plan";
  collab_agy_skip_permissions: boolean;
  collab_agy_sandbox: boolean;
  collab_agy_path: string;
  collab_chatcoder_approval: "ask" | "auto" | "plan";
  collab_member_timeout_sec: number;
  collab_auto_expand_tools: boolean;
  collab_auto_expand_thinking: boolean;
  collab_show_context_bar: boolean;
}

const DEFAULTS: CollabConfig = {
  collab_default_mode: "relay",
  collab_handoff_rounds: 4,
  collab_handoff_max_chars: 8000,
  collab_handoff_include_tools: true,
  collab_system_prompt: "",
  collab_codex_sandbox: "workspace-write",
  collab_codex_approval: "on-request",
  collab_codex_path: "",
  collab_agy_mode: "auto",
  collab_agy_skip_permissions: false,
  collab_agy_sandbox: false,
  collab_agy_path: "",
  collab_chatcoder_approval: "ask",
  collab_member_timeout_sec: 900,
  collab_auto_expand_tools: false,
  collab_auto_expand_thinking: false,
  collab_show_context_bar: true,
};

function pickConfig(g: GlobalSettingsOut): CollabConfig {
  return {
    collab_default_mode: g.collab_default_mode ?? DEFAULTS.collab_default_mode,
    collab_handoff_rounds: g.collab_handoff_rounds ?? DEFAULTS.collab_handoff_rounds,
    collab_handoff_max_chars: g.collab_handoff_max_chars ?? DEFAULTS.collab_handoff_max_chars,
    collab_handoff_include_tools: g.collab_handoff_include_tools ?? DEFAULTS.collab_handoff_include_tools,
    collab_system_prompt: g.collab_system_prompt ?? DEFAULTS.collab_system_prompt,
    collab_codex_sandbox: g.collab_codex_sandbox ?? DEFAULTS.collab_codex_sandbox,
    collab_codex_approval: g.collab_codex_approval ?? DEFAULTS.collab_codex_approval,
    collab_codex_path: g.collab_codex_path ?? DEFAULTS.collab_codex_path,
    collab_agy_mode: g.collab_agy_mode ?? DEFAULTS.collab_agy_mode,
    collab_agy_skip_permissions: g.collab_agy_skip_permissions ?? DEFAULTS.collab_agy_skip_permissions,
    collab_agy_sandbox: g.collab_agy_sandbox ?? DEFAULTS.collab_agy_sandbox,
    collab_agy_path: g.collab_agy_path ?? DEFAULTS.collab_agy_path,
    collab_chatcoder_approval: g.collab_chatcoder_approval ?? DEFAULTS.collab_chatcoder_approval,
    collab_member_timeout_sec: g.collab_member_timeout_sec ?? DEFAULTS.collab_member_timeout_sec,
    collab_auto_expand_tools: g.collab_auto_expand_tools ?? DEFAULTS.collab_auto_expand_tools,
    collab_auto_expand_thinking: g.collab_auto_expand_thinking ?? DEFAULTS.collab_auto_expand_thinking,
    collab_show_context_bar: g.collab_show_context_bar ?? DEFAULTS.collab_show_context_bar,
  };
}

function nearestIndex(steps: number[], value: number): number {
  const exact = steps.indexOf(value);
  if (exact >= 0) return exact;
  let best = 0;
  let dist = Infinity;
  steps.forEach((s, i) => {
    if (s === 0 && value > 0) return;
    const d = Math.abs(s - value);
    if (d < dist) {
      dist = d;
      best = i;
    }
  });
  return best;
}

function timeoutLabel(sec: number): string {
  if (sec <= 0) return "不限";
  return `${Math.round(sec / 60)} 分钟`;
}

const TABS = [
  { value: "sources", label: "接入", icon: icon("api", 15) },
  { value: "accounts", label: "账号额度", icon: icon("user", 15) },
  { value: "roles", label: "角色分工", icon: icon("team", 15) },
  { value: "handoff", label: "交接", icon: icon("cluster", 15) },
  { value: "permissions", label: "权限", icon: icon("safetyCertificate", 15) },
  { value: "display", label: "显示", icon: icon("eye", 15) },
] as const;
type Tab = (typeof TABS)[number]["value"];

function applyPrefs(g: GlobalSettingsOut) {
  const picked = pickConfig(g);
  useBot.getState().applyPrefs({
    defaultMode: picked.collab_default_mode,
    autoExpandTools: picked.collab_auto_expand_tools,
    autoExpandThinking: picked.collab_auto_expand_thinking,
    showContextBar: picked.collab_show_context_bar,
  });
  return picked;
}

// 切到别页再返回时，同样要等上一次离开界面时补发的配置写入。
const writer = collabSettingsWriter<CollabConfig>(async (patch) => {
  applyPrefs(await api.setGlobalSettings(patch));
});

export function CollaborationSettingsPanel() {
  const [cfg, setCfg] = useState<CollabConfig>(DEFAULTS);
  const [tab, setTab] = useState<Tab>("sources");
  const [customPaths, setCustomPaths] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loadErr, setLoadErr] = useState("");
  const [saveErr, setSaveErr] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const sources = useBot((s) => s.sources);
  const scanning = useBot((s) => s.scanning);
  const scan = useBot((s) => s.scan);

  const mounted = useRef(false);
  const version = useRef(0);
  const pending = useRef<Partial<CollabConfig>>({});
  const timer = useRef<number>();
  async function flush(retry = false) {
    const id = ++version.current;
    window.clearTimeout(timer.current);
    const patch = pending.current;
    pending.current = {};
    if (mounted.current) setSaving(true);
    const failure = await writer.send(patch, retry);
    if (version.current === id && mounted.current) {
      setSaveErr(failure);
      setSaving(false);
      if (Object.keys(patch).length || retry) setSaved(!failure);
    } else if (failure && !mounted.current && version.current === id) {
      notify.error("协作设置未保存：" + failure);
    }
    return !failure;
  }
  function commit<K extends keyof CollabConfig>(key: K, value: CollabConfig[K], debounce = false) {
    if (!loaded) return;
    setCfg((prev) => ({ ...prev, [key]: value }));
    pending.current = { ...pending.current, [key]: value };
    version.current++;
    window.clearTimeout(timer.current);
    if (debounce) {
      setSaving(true);
      timer.current = window.setTimeout(() => void flush(), 300);
    } else void flush();
  }
  async function refresh() {
    if (refreshing || scanning) return;
    setRefreshing(true);
    if (await flush() && mounted.current) scan(true);
    if (mounted.current) setRefreshing(false);
  }
  useEffect(() => {
    mounted.current = true;
    let alive = true;
    setLoadErr("");
    void writer.settle().then(() => api.getGlobalSettings()).then((g) => {
      if (!alive) return;
      writer.discardFailures();
      const initial = applyPrefs(g);
      setCfg(initial);
      setCustomPaths(Boolean(initial.collab_agy_path || initial.collab_codex_path));
      setLoaded(true);
      scan(false);
    }).catch((e) => {
      if (alive) setLoadErr(String(e));
    });
    return () => {
      alive = false;
      mounted.current = false;
      if (Object.keys(pending.current).length) void flush();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt, scan]);

  if (loadErr) return (
    <div className="co-pref-notice" role="alert">
      <span>未能读取协作设置：{loadErr}</span>
      <Button variant="outline" icon={icon("reload", 14)} onClick={() => setAttempt((n) => n + 1)}>重试</Button>
    </div>
  );
  if (!loaded) return <div className="co-pref-loading" role="status">正在读取协作设置…</div>;

  const readyCount = agents.filter((a) => sources[a]?.models.length).length;
  return (
    <div className="co-settings-panel">
      <div className="co-pref-nav">
        <Segmented<Tab> options={[...TABS]} value={tab} onChange={setTab} aria-label="协作设置分区" />
        <span className="co-pref-state" role="status" aria-live="polite">
          {saving ? "保存中…" : saveErr ? "尚未保存" : saved ? "已保存" : "自动保存"}
        </span>
      </div>
      {saveErr && (
        <div role="alert" className="co-pref-notice">
          <span>部分设置未保存：{saveErr}</span>
          <Button variant="outline" size="sm" disabled={saving} onClick={() => void flush(true)}>重试</Button>
        </div>
      )}
      <PageTransition id={tab} direction="none" fill={false} className="co-pref-content">
        {tab === "sources" && (
          <Section flush title="本机软件" desc={scanning ? "正在检测可用模型…" : readyCount + " / " + agents.length + " 个软件可用"}
            actions={
              <Button variant="secondary" disabled={scanning || refreshing} loading={scanning || refreshing}
                icon={icon("reload", 14)} onClick={() => void refresh()}>
                {scanning || refreshing ? "扫描中" : "重新扫描"}
              </Button>
            }>
            <div className="co-set-agents" aria-busy={scanning}>
              {agents.map((a) => {
                const src = sources[a];
                const ready = Boolean(src?.models.length);
                const detail = !src ? "正在检测本机环境…" : ready
                  ? src.path || (a === "chatcoder" ? "内置引擎" : "已连接")
                  : src.error || (a === "chatcoder" ? "请先配置模型" : "请检查安装位置或自定义路径");
                return (
                  <div className="co-set-agent" key={a}>
                    <Avatar agent={a} size={28} />
                    <div className="co-set-agent-body">
                      <div className="co-set-agent-name">
                        <strong>{names[a]}</strong>
                        <Badge tone={!src ? "neutral" : ready ? "success" : "warning"}>
                          {!src ? "检测中" : ready ? src.models.length + " 个模型" : "未就绪"}
                        </Badge>
                      </div>
                      <Tooltip content={detail} disabled={!ready || !src?.path}>
                        <small className={ready && src?.path ? "co-clip is-path" : ""} tabIndex={ready && src?.path ? 0 : undefined}>{detail}</small>
                      </Tooltip>
                    </div>
                    {a === "chatcoder" && (
                      <Button size="sm" variant="outline" onClick={() =>
                        window.dispatchEvent(new CustomEvent("chatcoder:open-settings-tab", { detail: { tab: "models" } }))}>
                        模型管理
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="co-pref-disclosure">
              <Button block aria-expanded={customPaths} onClick={() => setCustomPaths((open) => !open)}
                icon={icon("folderOpen", 16)}>
                <span>自定义命令行路径</span>
                <span className={"co-caret" + (customPaths ? " is-open" : "")}><IconChevronRight size={14} /></span>
              </Button>
            </div>
            <Collapse open={customPaths}>
              <CardRow title="Codex" desc="留空时从桌面版与系统路径查找。">
                <Input size="md" aria-label="Codex CLI 路径" className="co-pref-location"
                  disabled={refreshing} placeholder="自动检测 codex.exe" value={cfg.collab_codex_path}
                  onChange={(e) => commit("collab_codex_path", e.target.value, true)} />
              </CardRow>
              <CardRow title="Antigravity" desc="修改路径后，点击上方的重新扫描。">
                <Input size="md" aria-label="Antigravity CLI 路径" className="co-pref-location"
                  disabled={refreshing} placeholder="自动检测 agy.exe" value={cfg.collab_agy_path}
                  onChange={(e) => commit("collab_agy_path", e.target.value, true)} />
              </CardRow>
            </Collapse>
          </Section>
        )}

        {tab === "accounts" && <AccountQuotaPanel />}

        {tab === "roles" && <RoleManagerPanel />}

        {tab === "handoff" && (
          <Section flush
            title="协作与交接"
            desc="选择新会话的协作方式，以及接力时各成员能看到的内容。"
          >
            <CardRow title="默认协作模式" desc="规划编排由规划者按角色拆解指派；接力按序交接；并行独立对照。">
              <Segmented<CollabMode>
                aria-label="默认协作模式"
                value={cfg.collab_default_mode}
                onChange={(v) => commit("collab_default_mode", v)}
                options={[
                  { value: "orchestrated", label: "规划编排" },
                  { value: "relay", label: "顺序接力" },
                  { value: "parallel", label: "并行对照" },
                ]}
              />
            </CardRow>
            <CardRow
              title="保留近期任务"
              desc="只传递尚未看过的任务摘要。选「仅本轮」不再附加历史。"
            >
              <div className="co-pref-range">
                <StepSlider
                  steps={ROUND_STEPS.map((n) => ({ key: String(n), label: `${n} 轮` }))}
                  index={nearestIndex(ROUND_STEPS, cfg.collab_handoff_rounds)}
                  onIndexChange={(i) => commit("collab_handoff_rounds", ROUND_STEPS[i], true)}
                  showLabels={false}
                  aria-label="附带近期全员轮次"
                />
                <output>{cfg.collab_handoff_rounds === 0 ? "仅本轮" : cfg.collab_handoff_rounds + " 轮"}</output>
              </div>
            </CardRow>
            <CardRow
              title="每位成员的交接上限"
              desc="限制上游回复的长度，减少重复上下文。"
            >
              <div className="co-pref-range">
                <StepSlider
                  steps={CHAR_STEPS.map((n) => ({ key: String(n), label: `${n / 1000}k` }))}
                  index={nearestIndex(CHAR_STEPS, cfg.collab_handoff_max_chars)}
                  onIndexChange={(i) => commit("collab_handoff_max_chars", CHAR_STEPS[i], true)}
                  showLabels={false}
                  aria-label="上游交接字数上限"
                />
                <output>{cfg.collab_handoff_max_chars.toLocaleString("zh-CN") + " 字"}</output>
              </div>
            </CardRow>
            <CardRow
              title="附带工具摘要"
              desc="让下一位成员看到变更文件清单和命令次数。"
            >
              <Switch
                checked={cfg.collab_handoff_include_tools}
                onChange={(v) => commit("collab_handoff_include_tools", v)}
              />
            </CardRow>
            <CardRow title="单成员等待超时" desc="成员持续无输出时，超过该时长停止等待。">
              <div className="co-pref-range">
                <StepSlider
                  steps={TIMEOUT_STEPS.map((n) => ({ key: String(n), label: timeoutLabel(n) }))}
                  index={nearestIndex(TIMEOUT_STEPS, cfg.collab_member_timeout_sec)}
                  onIndexChange={(i) => commit("collab_member_timeout_sec", TIMEOUT_STEPS[i], true)}
                  showLabels={false}
                  aria-label="单成员等待超时"
                />
                <output>{timeoutLabel(cfg.collab_member_timeout_sec)}</output>
              </div>
            </CardRow>
            <div className="co-set-block">
              <div className="co-set-block-head">
                <b>协作附加提示词（可选）</b>
                <small>自动附加到每轮协作任务提示词中，可用于统一代码规范、回复语言或分工偏好。</small>
              </div>
              <Textarea
                aria-label="协作附加提示词"
                rows={4}
                disabled={!loaded}
                placeholder="例如：优先保持最小改动；修改代码后必须运行对应单测并在交接中说明结果。"
                value={cfg.collab_system_prompt}
                onChange={(e) => commit("collab_system_prompt", e.target.value, true)}
              />
            </div>
          </Section>
        )}

        {tab === "permissions" && (
          <>
            <Section
              title={<span className="co-pref-provider"><Avatar agent="codex" size={21} />Codex</span>}
            >
              <CardRow title="沙盒范围" desc="控制 Codex 对项目目录和本机环境的读写范围">
                <Segmented
                  aria-label="Codex 沙盒范围"
                  value={cfg.collab_codex_sandbox}
                  onChange={(v) => commit("collab_codex_sandbox", v)}
                  options={[
                    { value: "read-only", label: "只读" },
                    { value: "workspace-write", label: "工作区可写" },
                    { value: "danger-full-access", label: "完全访问" },
                  ]}
                />
              </CardRow>
              <CardRow title="命令审批" desc="命令执行与额外文件写入何时弹出确认卡片">
                <Segmented
                  aria-label="Codex 命令审批"
                  value={cfg.collab_codex_approval}
                  onChange={(v) => commit("collab_codex_approval", v)}
                  options={[
                    { value: "on-request", label: "按需确认" },
                    { value: "untrusted", label: "非安全命令" },
                    { value: "never", label: "自动允许" },
                  ]}
                />
              </CardRow>
            </Section>
            <Section title={<span className="co-pref-provider"><Avatar agent="antigravity" size={21} />Antigravity</span>}>
              <CardRow title="执行模式" desc="选择 Antigravity 在会话内的执行方式。">
                <Segmented
                  aria-label="Antigravity 执行模式"
                  value={cfg.collab_agy_mode}
                  onChange={(v) => commit("collab_agy_mode", v)}
                  options={[
                    { value: "auto", label: "自动" },
                    { value: "accept-edits", label: "自动编辑" },
                    { value: "plan", label: "仅规划" },
                  ]}
                />
              </CardRow>
              <CardRow
                title="跳过权限询问"
                desc="高风险：跳过工具操作前的权限确认。请仅在可信环境使用。"
              >
                <Switch
                  checked={cfg.collab_agy_skip_permissions}
                  onChange={(v) => commit("collab_agy_skip_permissions", v)}
                />
              </CardRow>
              <CardRow title="限制终端操作" desc="在 Antigravity 的沙盒内运行终端操作。">
                <Switch
                  checked={cfg.collab_agy_sandbox}
                  onChange={(v) => commit("collab_agy_sandbox", v)}
                />
              </CardRow>
            </Section>
            <Section title={<span className="co-pref-provider"><Avatar agent="chatcoder" size={21} />ChatCoder</span>}>
              <CardRow title="协作权限" desc="控制 ChatCoder 作为协作成员时的工具审批和执行模式">
                <Segmented
                  aria-label="ChatCoder 协作权限"
                  value={cfg.collab_chatcoder_approval}
                  onChange={(v) => commit("collab_chatcoder_approval", v)}
                  options={[
                    { value: "ask", label: "按需确认" },
                    { value: "auto", label: "自动执行" },
                    { value: "plan", label: "仅规划" },
                  ]}
                />
              </CardRow>
            </Section>
          </>
        )}

        {tab === "display" && (
          <Section title="实时展示" desc="这些选项影响进行中的协作会话。">
            <CardRow
              title="执行中自动展开工具调用"
              desc="关闭时默认折叠多工具调用并展示实时预览轮播，点击可随时展开明细"
            >
              <Switch
                checked={cfg.collab_auto_expand_tools}
                onChange={(v) => commit("collab_auto_expand_tools", v)}
              />
            </CardRow>
            <CardRow
              title="执行中自动展开思考正文"
              desc="关闭时默认显示单行实时思考滚动预览，点击可随时展开全文"
            >
              <Switch
                checked={cfg.collab_auto_expand_thinking}
                onChange={(v) => commit("collab_auto_expand_thinking", v)}
              />
            </CardRow>
            <CardRow
              title="显示实时上下文占用条"
              desc="在成员卡片和消息行实时呈现上下文 Token 用量、上限与占用比例"
            >
              <Switch
                checked={cfg.collab_show_context_bar}
                onChange={(v) => commit("collab_show_context_bar", v)}
              />
            </CardRow>
          </Section>
        )}
      </PageTransition>
    </div>
  );
}
