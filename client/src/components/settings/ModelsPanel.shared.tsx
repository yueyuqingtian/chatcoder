import { useEffect, useState } from "react";
import { api, type ProviderAntigravityFields, type ProviderCredentialOut, type ProviderOut } from "../../api/client";
import { useChatStore } from "../../store/chat";
import { Modal } from "../Modal";
import { Button, Input } from "../ui";
import { Sw } from "./shared";
import { OAUTH_FORMATS } from "../chat/modelGroups";

/** 非阻塞提示：Electron 中 window.alert 是原生模态框，关闭后会破坏窗口焦点
 * （返回会话后输入框无法聚焦），统一改用全局 Toast。 */
function notify(msg: string) {
  useChatStore.setState({ error: msg });
}

const REASONING_OPTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

const PROVIDER_OPTS = ["openai", "anthropic", "commandcode", "openai_compatible", "azure_openai", "google", "deepseek", "qwen", "zhipu", "moonshot", "yi", "baichuan", "minimax", "custom"];

// 账号登录类供应商（无 Base URL/Key，走 OAuth）的集合 OAUTH_FORMATS 定义在 chat/modelGroups——
// plan-20261025-composer：输入框模型浮层的「API / 账号」标签与这里共用同一口径
const OAUTH_DEFAULT_BASE: Record<string, string> = {
  ta3: "https://newcoder-inner.yinhaiyun.com/ta3api",
  workbuddy: "https://copilot.tencent.com",
  trae: "https://trae-api-cn.mchost.guru",
  commandcode: "https://api.commandcode.ai",
  // plan-116-456：kiro 的 Base URL 存端点地址（默认为 us-east-1 区域端点；
  // 留空时后端也按区域自动推导，但显式存值界面与「测试连接」都更直观）
  kiro: "https://q.us-east-1.amazonaws.com",
  // antigravity 与 kiro 同为「端点覆盖」语义：留空时后端按默认网关地址推导
  antigravity: "https://daily-cloudcode-pa.googleapis.com",
};

const API_FORMAT_LABEL: Record<string, string> = {
  openai: "openai（兼容接口）",
  anthropic: "anthropic",
  commandcode: "commandcode",
  ta3: "ta3（Ta+3 牛码）",
  workbuddy: "workbuddy（腾讯 CodeBuddy）",
  trae: "trae（TRAE SOLO）",
  kiro: "kiro（AWS Kiro）",
  antigravity: "antigravity（Google Antigravity）",
};

/** 暂不对外开放的格式：trae 兼容性还没做好，先隐藏新增入口，避免用户建出用不了的供应商。
 *  标签仍保留在 API_FORMAT_LABEL，存量的 trae 供应商在详情里照常显示格式名。 */
const HIDDEN_API_FORMATS = new Set(["trae"]);

/** API 格式下拉选项：过滤隐藏项；但 current 本身是隐藏项时补回，
 *  否则存量 trae 供应商在详情里会退化成 placeholder。 */
function apiFormatOptions(current?: string) {
  return Object.entries(API_FORMAT_LABEL)
    .filter(([v]) => !HIDDEN_API_FORMATS.has(v) || v === current)
    .map(([v, label]) => ({ value: v, label }));
}

/** antigravity 应用内登录：浏览器授权由后端发起，前端轮询结果（1.5s 一次，最长 120s） */
const ANTIGRAVITY_POLL_MS = 1500;

const ANTIGRAVITY_POLL_DEADLINE_MS = 120_000;

/** 代理模式选项（plan-248-1258 M2.3） */
const PROXY_MODES: Array<{ value: string; label: string; desc: string }> = [
  { value: "inherit", label: "跟随全局", desc: "使用软件全局代理设置" },
  { value: "global", label: "强制全局", desc: "忽略供应商自定义，固定走全局代理" },
  { value: "custom", label: "自定义", desc: "为这个供应商单独指定代理地址" },
  { value: "direct", label: "直连", desc: "不使用任何代理（含忽略环境变量）" },
];

/** plan-271-1364 M3.2: 凭据取用策略（多 Key/多账号取用顺序） */
const STRATEGY_OPTS: Array<{ value: string; label: string; desc: string }> = [
  { value: "sticky", label: "粘性优先", desc: "最近一次成功的凭据优先，失败后自动切换（默认）" },
  { value: "round_robin", label: "按优先级", desc: "严格按设定优先级取用，近期失败的暂缓到队尾" },
];

/** 状态徽标颜色类 */
function statusDotClass(p: ProviderOut) {
  if (!p.is_active) return "models-dot off";
  if (OAUTH_FORMATS.has(p.api_format) && p.auth_status !== "logged_in") return "models-dot warn";
  return "models-dot on";
}

/** antigravity 详情区常显信息：档位与 project（后端 ProviderOut 新增字段，其它供应商恒为空）。
 *  两者都为空时返回空串，调用方据此整行不渲染。 */
function describeAntigravityAccount(p: ProviderOut): string {
  const meta = p as ProviderOut & ProviderAntigravityFields;
  return [
    meta.antigravity_tier ? `档位 ${meta.antigravity_tier}` : "",
    meta.antigravity_project ? `项目 ${meta.antigravity_project}` : "",
  ].filter(Boolean).join(" · ");
}

// ─────────────────────────────────────────────
// 弹窗：扫描模型
// ─────────────────────────────────────────────
interface ScanItem { name: string; enabled: boolean; context_window: string; is_multimodal: boolean; existing: boolean }

// ─────────────────────────────────────────────
// 弹窗：批量配置模型（plan-20261123-ux-fixes）
// ─────────────────────────────────────────────
type TriState = "keep" | "on" | "off";

type EffortBatchMode = "keep" | "set" | "clear";

const CONTEXT_PRESETS: ReadonlyArray<{ label: string; value: number }> = [
  { label: "128K", value: 128000 },
  { label: "200K", value: 200000 },
  { label: "512K", value: 512000 },
  { label: "1M", value: 1000000 },
];

// ─────────────────────────────────────────────
// 弹窗：凭据（API Key / 账号）编辑
// ─────────────────────────────────────────────
function CredentialFormModal({ open, providerId, editing, onClose, onSaved }: {
  open: boolean; providerId: number | null; editing: ProviderCredentialOut | null;
  onClose: () => void; onSaved: () => void;
}) {
  const [label, setLabel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [priority, setPriority] = useState("0");
  const [isActive, setIsActive] = useState(true);
  useEffect(() => {
    if (editing) {
      setLabel(editing.label || "");
      setApiKey("");
      setPriority(String(editing.priority ?? 0));
      setIsActive(editing.is_active);
    } else {
      setLabel(""); setApiKey(""); setPriority("0"); setIsActive(true);
    }
  }, [editing, open]);
  const handleSave = async () => {
    if (providerId == null) return;
    try {
      const data: Record<string, unknown> = {
        label: label.trim() || null,
        priority: Number(priority) || 0,
        is_active: isActive,
      };
      if (apiKey) data.api_key = apiKey;
      if (editing) await api.updateProviderCredential(editing.id, data);
      else await api.createProviderCredential(providerId, data as never);
      onSaved();
      onClose();
    } catch (e) { notify(String(e)); }
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={editing ? "编辑凭据" : "添加 API Key"}
      width={460}
      height="auto"
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={onClose}>取消</Button>
          <Button variant="primary" size="sm" onClick={handleSave}>{editing ? "保存" : "添加"}</Button>
        </>
      }
    >
      <div className="settings-modal-form" style={{ padding: 18 }}>
        <div className="settings-modal-form-row"><label>备注名</label><Input placeholder="如 主 Key / 备用 Key" value={label} onChange={(e) => setLabel(e.target.value)} /></div>
        <div className="settings-modal-form-row"><label>API Key {editing && "(留空不修改)"}</label><Input type="password" placeholder="sk-..." value={apiKey} onChange={(e) => setApiKey(e.target.value)} /></div>
        <div className="settings-modal-form-row"><label>优先级（小的先用）</label><Input value={priority} onChange={(e) => setPriority(e.target.value)} /></div>
        <div className="settings-modal-form-row"><label>启用</label><Sw checked={isActive} onChange={setIsActive} /></div>
        <div className="models-hint">同一供应商可配置多个 Key：粘性模式优先用最近一次成功的 Key；优先级模式按设定顺序取用。失败的 Key 只是暂时靠后，其他 Key 都不可用时会自动回头重试，不会永久停用。</div>
      </div>
    </Modal>
  );
}

/** 凭据区块标题：OAuth 账号型供应商强调「账号」语义（plan-271-1364 M4.2）。 */
function credentialsSectionTitle(apiFormat: string): string {
  if (apiFormat === "workbuddy") return "账号（多账号轮转）";
  if (OAUTH_FORMATS.has(apiFormat)) return "凭据（多账号）";
  return "凭据（多 Key 轮转）";
}

/** 凭据行副标题：区分 API Key 与登录账号（避免账号被显示成「无 Key」）。 */
function credDesc(c: ProviderCredentialOut, apiFormat: string): string {
  if (apiFormat === "workbuddy" || OAUTH_FORMATS.has(apiFormat)) {
    if (c.api_key_preview) return c.api_key_preview;
    return c.extra ? "账号已登录" : "账号未登录";
  }
  return c.api_key_preview || (c.token_ref ? "账号登录" : "无 Key");
}

/** 名称就地编辑：先改本地状态（避免受控 input 抖动），失焦时提交。 */
function patchProviderLocal(setProviders: React.Dispatch<React.SetStateAction<ProviderOut[]>>,
  id: number, value: string, key: keyof ProviderOut,
) {
  setProviders((prev) => prev.map((p) => (p.id === id ? { ...p, [key]: value } : p)));
}

function credStatusClass(status: string, isActive?: boolean, demoted?: boolean): string {
  // plan-271-1364 修复：停用统一走 muted，避免关掉开关后仍显示绿色「可用」。
  if (isActive === false) return "muted";
  // plan-20261020-retry-cred-perf：暂缓只是降级、不是不可用，用 warn 而非 err
  if (demoted) return "warn";
  if (status === "ok") return "ok";
  if (status === "cooldown") return "warn";
  if (status === "error") return "err";
  return "muted";
}

function credStatusLabel(status: string, isActive?: boolean, demoted?: boolean): string {
  // plan-271-1364 修复：停用的凭据不应再显示「可用」——此前只看 status，
  // 用户关掉开关后徽标仍显示可用，与实际取用行为不一致。
  if (isActive === false) return "已停用";
  // plan-20261020-retry-cred-perf：失败不再踢出池子，只是短暂靠后 → 文案改「暂缓使用」
  if (demoted || status === "cooldown") return "暂缓使用";
  if (status === "ok") return "可用";
  if (status === "error") return "异常";
  return "未启用";
}

function formatCredits(v: number): string {
  return v.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
}

export {
    ANTIGRAVITY_POLL_DEADLINE_MS, ANTIGRAVITY_POLL_MS, API_FORMAT_LABEL, CONTEXT_PRESETS, CredentialFormModal,
    OAUTH_DEFAULT_BASE, PROVIDER_OPTS, PROXY_MODES, REASONING_OPTS, STRATEGY_OPTS, apiFormatOptions, credDesc,
    credStatusClass, credStatusLabel, credentialsSectionTitle, describeAntigravityAccount, formatCredits, notify,
    patchProviderLocal, statusDotClass,
  };
export type { EffortBatchMode, ScanItem, TriState };
