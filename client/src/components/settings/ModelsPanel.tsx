/** 设置中心：模型设置（plan-248-1258 M2.5 重写，参照 zcode 双栏布局）。
 *
 * 布局：左侧供应商列表（内置/自定义分组 + 启用状态点 + 凭据数），
 *       右侧详情面板：名称/启用状态、Base URL、API 格式、凭据管理（多 Key/多账号）、
 *       代理配置（跟随全局/自定义/直连）、模型列表。
 *
 * 相对旧版（手风琴列表）的改进：
 * - 一屏内完成「选供应商 → 改配置 → 管凭据/模型」，不再层层展开；
 * - 多凭据（多 API Key / 多登录账号）自动轮询，一个失败自动切下一个；
 * - workbuddy 账号可查看积分余额、刷新、一键「Buddy 加油站」签到；
 * - 每供应商可选独立代理（自定义地址）或跟随全局 / 直连。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api, type ModelOut, type ProviderAntigravityFields, type ProviderCredentialOut, type ProviderOut,
} from "../../api/client";
import { useChatStore } from "../../store/chat";
import {
  IconRefresh, IconPlus, IconX, IconTrash, IconPencil, IconEye, IconEyeOff,
  IconCopy, IconCheck, IconInfo, IconSearch, IconMoreHorizontal,
} from "../icons";
import { Modal } from "../Modal";
import { ConfirmDialog } from "../ConfirmDialog";
import {
  Badge, Button, Checkbox, Collapse, Dialog, Empty, Field, IconButton, Input,
  Menu, PageActions, Segmented, Select, Switch, Tag, Tooltip, type MenuEntry,
} from "../ui";
import { Sw } from "./shared";
import { Ta3QuotaSection } from "./Ta3QuotaSection";
import { Ta3ConnectionFields } from "./Ta3ConnectionFields";
import { KiroQuotaSection } from "./KiroQuotaSection";
import { AntigravityQuotaSection } from "./AntigravityQuotaSection";
import { ProviderSideList } from "./ProviderSideList";
import { ProviderAvatar } from "./ProviderAvatar";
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
// 弹窗：供应商编辑
// ─────────────────────────────────────────────
function ProviderFormModal({ open, editing, onClose, onSaved }: { open: boolean; editing: ProviderOut | null; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState({ name: "", base_url: "", api_key: "", api_format: "openai", is_active: true, proxy_mode: "inherit", proxy_url: "" });
  const isOAuthFormat = OAUTH_FORMATS.has(form.api_format);
  // kiro / antigravity 虽为账号登录型，但 base_url 是「端点覆盖」语义（可留空，留空按默认值推导）
  const isKiro = form.api_format === "kiro";
  const isAntigravity = form.api_format === "antigravity";
  /** 两者共用「可留空 + 留空用内置默认端点」这条路径 */
  const isBlankableOAuth = isKiro || isAntigravity;
  useEffect(() => {
    if (editing) {
      setForm({
        name: editing.name, base_url: editing.base_url || "", api_key: "", api_format: editing.api_format || "openai",
        is_active: editing.is_active, proxy_mode: editing.proxy_mode || "inherit", proxy_url: editing.proxy_url || "",
      });
    } else {
      setForm({ name: "", base_url: "", api_key: "", api_format: "openai", is_active: true, proxy_mode: "inherit", proxy_url: "" });
    }
  }, [editing, open]);
  const handleSave = async () => {
    if (!form.name.trim()) return;
    if (!isOAuthFormat && !form.base_url.trim()) return;
    try {
      const trimmedBase = form.base_url.trim();
      const finalBase = form.api_format === "commandcode" && !trimmedBase
        ? OAUTH_DEFAULT_BASE.commandcode
        : isBlankableOAuth
          ? (trimmedBase || OAUTH_DEFAULT_BASE[form.api_format])
          : isOAuthFormat
            ? (form.api_format === "ta3" && trimmedBase ? trimmedBase : OAUTH_DEFAULT_BASE[form.api_format])
            : trimmedBase;
      const data: Record<string, unknown> = {
        name: form.name.trim(),
        base_url: finalBase,
        api_format: form.api_format,
        is_active: form.is_active,
        proxy_mode: form.proxy_mode,
        proxy_url: form.proxy_mode === "custom" ? (form.proxy_url.trim() || null) : null,
      };
      if (form.api_key) data.api_key = form.api_key;
      if (editing) await api.updateProvider(editing.id, data);
      else await api.createProvider(data as never);
      onSaved();
      onClose();
    } catch (e) { notify(String(e)); }
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={editing ? "编辑供应商" : "添加供应商"}
      width={520}
      height="auto"
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={onClose}>取消</Button>
          <Button variant="primary" size="sm" onClick={handleSave} disabled={!form.name.trim() || (!isOAuthFormat && !form.base_url.trim())}>{editing ? "保存" : "创建"}</Button>
        </>
      }
    >
      <div className="settings-modal-form" style={{ padding: 18 }}>
        <div className="settings-modal-form-row"><label>供应商名称</label><Input placeholder="如 Ta+3 牛码" value={form.name} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))} /></div>
        <div className="settings-modal-form-row"><label>API 格式</label><Select value={form.api_format} onChange={(v) => setForm((p) => ({ ...p, api_format: v, base_url: v === "commandcode" && !p.base_url ? OAUTH_DEFAULT_BASE.commandcode : p.base_url }))} options={apiFormatOptions(form.api_format)} aria-label="API 格式" /></div>
        {(!isOAuthFormat || isBlankableOAuth) && <div className="settings-modal-form-row"><label>{isKiro ? "端点覆盖 / 区域（可选）" : isAntigravity ? "端点覆盖（可选）" : "Base URL"}</label><Input placeholder={isKiro ? "留空默认 us-east-1；可填区域名（如 eu-central-1）或完整端点 URL" : isAntigravity ? "留空默认 https://daily-cloudcode-pa.googleapis.com；仅需反代时填写" : form.api_format === "commandcode" ? "https://api.commandcode.ai" : "https://.../v1"} value={form.base_url} onChange={(e) => setForm((p) => ({ ...p, base_url: e.target.value }))} /></div>}
        {!isOAuthFormat && <div className="settings-modal-form-row"><label>API Key {editing && "(留空不修改)"}</label><Input placeholder={form.api_format === "commandcode" ? "user_..." : "sk-..."} type="password" value={form.api_key} onChange={(e) => setForm((p) => ({ ...p, api_key: e.target.value }))} /></div>}
        {form.api_format === "commandcode" && <div className="models-hint">CommandCode 直连模式，API Key 为以 user_ 开头的密钥（可从 ~/.commandcode/auth.json 或 commandcode.ai/studio 获取）。</div>}
        {isOAuthFormat && <div className="models-hint">{form.api_format === "kiro"
          ? "kiro 类型需先在 Kiro IDE/CLI 中登录；保存后在详情面板点击「登录账号」导入本机登录态。默认使用 us-east-1 端点（模型最全），可在「端点覆盖」中改走其它区域或反代。"
          : form.api_format === "ta3"
          ? "TA3 使用系统浏览器网页登录，已内置内外网主备地址；创建后可在连接设置修改，点击「网页登录」授权。"
          : form.api_format === "antigravity"
            ? "antigravity 类型使用 Google 账号登录：保存后在详情面板「导入本机登录态」（主路径）或「应用内登录」。服务端地址已内置，仅在需要反代时才填端点覆盖。"
          : form.api_format === "workbuddy"
            ? "workbuddy 类型使用账号登录获取模型，服务端地址已内置（copilot.tencent.com）；保存后在详情面板点击「登录账号」，支持登录多个账号。"
            : "trae 类型使用账号登录获取模型，服务端地址已内置（trae-api-cn.mchost.guru）；保存后在详情面板点击「登录账号」。"}</div>}
        <div className="settings-modal-form-row"><label>启用状态</label><Sw checked={form.is_active} onChange={(v) => setForm((p) => ({ ...p, is_active: v }))} /></div>
      </div>
    </Modal>
  );
}

// ─────────────────────────────────────────────
// 弹窗：扫描模型
// ─────────────────────────────────────────────
interface ScanItem { name: string; enabled: boolean; context_window: string; is_multimodal: boolean; existing: boolean }

function ScanModelsModal({ open, provider, onClose, onSaved }: { open: boolean; provider: ProviderOut | null; onClose: () => void; onSaved: () => void }) {
  const [items, setItems] = useState<ScanItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open || !provider) return;
    setLoading(true); setError(null); setItems([]);
    (async () => {
      try {
        const [scanned, existing] = await Promise.all([
          api.scanProviderModels(provider.id),
          api.listProviderModels(provider.id),
        ]);
        const byName = new Map(existing.map((m) => [m.name, m]));
        setItems(scanned.models.map((s) => {
          const ex = byName.get(s.id);
          return {
            name: s.id,
            enabled: ex ? ex.is_active : false,
            context_window: String(ex?.context_window || s.context_window || 200000),
            // plan-20261123-ux-fixes：已存在模型保留原多模态设置，新同步/扫描模型默认开启多模态
            is_multimodal: ex ? ex.is_multimodal : true,
            existing: !!ex,
          };
        }));
      } catch (e) {
        setError(String(e));
      } finally { setLoading(false); }
    })();
  }, [open, provider]);

  const patch = (name: string, p: Partial<ScanItem>) => setItems((prev) => prev.map((it) => it.name === name ? { ...it, ...p } : it));

  const handleSave = async () => {
    if (!provider) return;
    setSaving(true);
    try {
      // plan-537-2245：单行上下文填了非法值时只跳过该行的 context_window（后端保留原值），
      // 不中断整批保存。此前 Number(v) || undefined 会把它静默抹掉，用户以为已经存上了。
      let invalidRows = 0;
      const payload = items
        .filter((it) => it.enabled || it.existing)
        .map((it) => {
          const row: { name: string; is_active: boolean; context_window?: number; is_multimodal: boolean } = {
            name: it.name, is_active: it.enabled, is_multimodal: it.is_multimodal,
          };
          const ctx = Number(it.context_window);
          if (Number.isFinite(ctx) && ctx > 0) row.context_window = ctx;
          else invalidRows += 1;
          return row;
        });
      await api.bulkSaveProviderModels(provider.id, payload);
      if (invalidRows > 0) notify(`${invalidRows} 个模型的上下文窗口不是大于 0 的整数，已保留原值`);
      onSaved();
      onClose();
    } catch (e) { notify(String(e)); }
    finally { setSaving(false); }
  };

  const enabledCount = items.filter((i) => i.enabled).length;
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`扫描模型 — ${provider?.name ?? ""}`}
      width={640}
      height="auto"
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={onClose}>取消</Button>
          <Button variant="primary" size="sm" loading={saving} onClick={handleSave} disabled={loading || saving || items.length === 0}>{saving ? "保存中…" : `保存（启用 ${enabledCount} 个）`}</Button>
        </>
      }
    >
      <div style={{ padding: 18 }}>
        {/* 状态提示与结果区走 Collapse：切换时平滑展开 / 收起，避免整块条件挂载造成跳动 */}
        <Collapse open={loading} lazy>
          <div className="navpage-empty">正在向供应商请求模型列表…</div>
        </Collapse>
        <Collapse open={!!error} lazy>
          <div className="navpage-empty" style={{ color: "var(--error)" }}>扫描失败：{error}</div>
        </Collapse>
        <Collapse open={!loading && !error} lazy>
          <>
            <div className="models-hint">共发现 {items.length} 个模型，勾选要启用的模型并配置上下文 / 多模态</div>
            <div className="scan-list">
              {items.map((it) => (
                <div key={it.name} className={"scan-item" + (it.enabled ? "" : " off")}>
                  <Checkbox checked={it.enabled} onChange={(v) => patch(it.name, { enabled: v })} aria-label={`启用 ${it.name}`} />
                  <Tooltip content={it.name}><span className="scan-name">{it.name}</span></Tooltip>
                  <label>上下文 <Input className="scan-ctx" value={it.context_window} onChange={(e) => patch(it.name, { context_window: e.target.value })} /></label>
                  <label><Checkbox checked={it.is_multimodal} onChange={(v) => patch(it.name, { is_multimodal: v })} /> 多模态</label>
                </div>
              ))}
              {items.length === 0 && <div className="navpage-empty">供应商未返回任何模型</div>}
            </div>
          </>
        </Collapse>
      </div>
    </Modal>
  );
}

// ─────────────────────────────────────────────
// 弹窗：模型编辑
// ─────────────────────────────────────────────
function ModelFormModal({ open, editing, targetProvider, onClose, onSaved }: { open: boolean; editing: ModelOut | null; targetProvider?: ProviderOut | null; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState({ name: "", provider: "openai_compatible", base_url: "", api_key: "", context_window: "200000", reasoning_efforts: [] as string[], is_active: true, is_multimodal: false });
  useEffect(() => {
    if (editing) {
      setForm({ name: editing.name, provider: editing.provider || "openai_compatible", base_url: editing.base_url || "", api_key: "", context_window: String(editing.context_window || 200000), reasoning_efforts: editing.reasoning_efforts || [], is_active: editing.is_active, is_multimodal: editing.is_multimodal });
    } else if (targetProvider) {
      setForm({ name: "", provider: targetProvider.api_format || "openai_compatible", base_url: targetProvider.base_url || "", api_key: "", context_window: "200000", reasoning_efforts: ["low", "medium", "high"], is_active: true, is_multimodal: false });
    } else {
      setForm({ name: "", provider: "openai_compatible", base_url: "", api_key: "", context_window: "200000", reasoning_efforts: [], is_active: true, is_multimodal: false });
    }
  }, [editing, targetProvider, open]);
  const underProvider = !!editing?.provider_id || !!targetProvider;
  const handleSave = async () => {
    if (!form.name.trim()) return;
    // plan-537-2245：Number("") 与 Number("abc") 分别是 0 与 NaN，原写法 `|| undefined` 会让
    // 这两种情况静默丢字段，后端回落默认 200000——用户以为改成了自己的值，实际没生效。
    const ctx = Number(form.context_window);
    if (!Number.isFinite(ctx) || ctx <= 0) { notify("上下文窗口需为大于 0 的整数"); return; }
    try {
      const data: Record<string, unknown> = {
        name: form.name.trim(),
        provider: targetProvider ? (targetProvider.api_format || "openai_compatible") : form.provider,
        context_window: ctx,
        is_active: form.is_active,
        is_multimodal: form.is_multimodal,
      };
      // 挂靠供应商的模型不提交 base_url：该字段由后端/目录同步维护，表单里也不展示。
      // 此前一律写入 provider.base_url（站点根）——对 ta3 而言会把目录下发的模型级
      // 请求基址 …/ai/dispatch/v2 覆盖成 …/newcoder，表现为「编辑一次模型后请求 404」。
      // 非挂靠（独立模型）才用表单里的值。
      if (!underProvider) data.base_url = form.base_url || undefined;
      if (targetProvider) {
        data.provider_id = targetProvider.id;
        data.api_format = targetProvider.api_format;
      }
      if (form.api_key) data.api_key = form.api_key;
      if (form.reasoning_efforts.length > 0) data.reasoning_efforts = form.reasoning_efforts;
      if (editing) await api.updateModel(editing.id, data);
      else await api.createModel(data as never);
      onSaved();
      onClose();
    } catch (e) { notify(String(e)); }
  };
  const currentProviderName = editing?.provider_name || targetProvider?.name || (editing?.provider_id ? `#${editing?.provider_id}` : "");
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={editing ? "编辑模型" : (targetProvider ? `添加模型（${targetProvider.name}）` : "新建模型")}
      width={520}
      height="auto"
      footer={
        <>
          <Button variant="secondary" size="sm" onClick={onClose}>取消</Button>
          <Button variant="primary" size="sm" onClick={handleSave} disabled={!form.name.trim()}>{editing ? "保存" : "创建"}</Button>
        </>
      }
    >
      <div className="settings-modal-form" style={{ padding: 18 }}>
        {underProvider && <div className="settings-modal-form-row"><label>所属供应商</label><span style={{ fontSize: "var(--fs-sm)", color: "var(--text-2)" }}>{currentProviderName}（继承供应商连接与认证）</span></div>}
        <div className="settings-modal-form-row"><label>模型名称 / ID</label><Input placeholder={targetProvider?.api_format === "commandcode" ? "如 zai-org/GLM-5.1 或 deepseek/deepseek-v4-pro" : "如 glm-5.2"} value={form.name} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))} /></div>
        {!underProvider && <div className="settings-modal-form-row"><label>协议 / Provider</label><Select value={form.provider} onChange={(v) => setForm((p) => ({ ...p, provider: v }))} options={PROVIDER_OPTS.map((p) => ({ value: p, label: p }))} aria-label="协议" /></div>}
        {!underProvider && <div className="settings-modal-form-row"><label>Base URL</label><Input placeholder="https://..." value={form.base_url} onChange={(e) => setForm((p) => ({ ...p, base_url: e.target.value }))} /></div>}
        {!underProvider && <div className="settings-modal-form-row"><label>API Key {editing && "(留空不修改)"}</label><Input placeholder="sk-..." type="password" value={form.api_key} onChange={(e) => setForm((p) => ({ ...p, api_key: e.target.value }))} /></div>}
        <div className="settings-modal-form-row"><label>上下文窗口 (tokens)</label><Input value={form.context_window} onChange={(e) => setForm((p) => ({ ...p, context_window: e.target.value }))} /></div>
        <div className="settings-modal-form-row"><label>多模态（支持图片输入）</label><Sw checked={form.is_multimodal} onChange={(v) => setForm((p) => ({ ...p, is_multimodal: v }))} /></div>
        <div className="settings-modal-form-row">
          <label>思考深度档位</label>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {REASONING_OPTS.map((eff) => {
              const on = form.reasoning_efforts.includes(eff);
              return (
                <Button
                  key={eff}
                  type="button"
                  size="xs"
                  variant={on ? "primary" : "outline"}
                  onClick={() => setForm((p) => ({ ...p, reasoning_efforts: on ? p.reasoning_efforts.filter((x) => x !== eff) : [...p.reasoning_efforts, eff] }))}
                >
                  {eff}
                </Button>
              );
            })}
          </div>
        </div>
        <div className="settings-modal-form-row"><label>启用状态</label><Sw checked={form.is_active} onChange={(v) => setForm((p) => ({ ...p, is_active: v }))} /></div>
      </div>
    </Modal>
  );
}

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

function BatchModelsModal({
  open,
  provider,
  models,
  onClose,
  onSaved,
}: {
  open: boolean;
  provider: ProviderOut | null;
  models: ModelOut[];
  onClose: () => void;
  onSaved: (updated: ModelOut[]) => void;
}) {
  const [activeMode, setActiveMode] = useState<TriState>("keep");
  const [multimodalMode, setMultimodalMode] = useState<TriState>("keep");
  const [contextWindow, setContextWindow] = useState("");
  const [effortMode, setEffortMode] = useState<EffortBatchMode>("keep");
  const [efforts, setEfforts] = useState<string[]>(["low", "medium", "high"]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setActiveMode("keep");
    setMultimodalMode("keep");
    setContextWindow("");
    setEffortMode("keep");
    setEfforts(["low", "medium", "high"]);
    setSaving(false);
  }, [open]);

  const trimmedCtx = contextWindow.trim();
  const parsedCtx = trimmedCtx ? Number(trimmedCtx) : null;
  const ctxValid = !trimmedCtx || (Number.isInteger(parsedCtx) && (parsedCtx ?? 0) > 0);

  const changeCount =
    (activeMode !== "keep" ? 1 : 0)
    + (multimodalMode !== "keep" ? 1 : 0)
    + (trimmedCtx ? 1 : 0)
    + (effortMode !== "keep" ? 1 : 0);

  const canSubmit = !saving && models.length > 0 && changeCount > 0 && ctxValid;

  const handleApply = async () => {
    if (!provider || !canSubmit) return;
    const payload: {
      model_ids: number[];
      is_active?: boolean;
      is_multimodal?: boolean;
      context_window?: number;
      reasoning_efforts?: string[];
    } = {
      model_ids: models.map((m) => m.id),
    };
    if (activeMode !== "keep") payload.is_active = activeMode === "on";
    if (multimodalMode !== "keep") payload.is_multimodal = multimodalMode === "on";
    if (trimmedCtx && parsedCtx != null) payload.context_window = parsedCtx;
    if (effortMode === "set") payload.reasoning_efforts = efforts;
    else if (effortMode === "clear") payload.reasoning_efforts = [];

    setSaving(true);
    try {
      const updated = await api.batchUpdateProviderModels(provider.id, payload);
      notify(`已批量更新 ${models.length} 个模型`);
      onSaved(updated);
      onClose();
    } catch (e) {
      notify(String(e));
    } finally {
      setSaving(false);
    }
  };

  const previewNames = models.slice(0, 6);
  const hiddenCount = Math.max(0, models.length - previewNames.length);

  return (
    <Dialog
      open={open}
      onClose={() => { if (!saving) onClose(); }}
      width={540}
      title={`批量配置模型（${models.length} 个）`}
      subtitle={provider ? `所属供应商：${provider.name} · 仅修改你指定的项，其余保持各模型原配置` : undefined}
      footer={
        <div className="models-batch-footer">
          <span className="models-batch-footer-hint">
            {!ctxValid
              ? "上下文窗口需为大于 0 的整数"
              : changeCount === 0
                ? "请至少修改一项配置"
                : `将应用 ${changeCount} 项配置到 ${models.length} 个模型`}
          </span>
          <div className="models-batch-footer-actions">
            <Button variant="secondary" size="sm" disabled={saving} onClick={onClose}>取消</Button>
            <Button variant="primary" size="sm" loading={saving} disabled={!canSubmit} onClick={() => void handleApply()}>
              应用配置
            </Button>
          </div>
        </div>
      }
    >
      <div className="models-batch-form">
        <div className="models-batch-picked">
          {previewNames.map((m) => (
            <Tag key={m.id}>{m.name}</Tag>
          ))}
          {hiddenCount > 0 && <Badge size="xs" tone="neutral">+{hiddenCount} 个</Badge>}
        </div>

        <Field label="启用状态">
          <Segmented<TriState>
            block
            size="sm"
            aria-label="批量设置启用状态"
            value={activeMode}
            onChange={setActiveMode}
            options={[
              { value: "keep", label: "保持不变" },
              { value: "on", label: "全部启用" },
              { value: "off", label: "全部停用" },
            ]}
          />
        </Field>

        <Field label="多模态（支持图片输入）">
          <Segmented<TriState>
            block
            size="sm"
            aria-label="批量设置多模态"
            value={multimodalMode}
            onChange={setMultimodalMode}
            options={[
              { value: "keep", label: "保持不变" },
              { value: "on", label: "全部开启" },
              { value: "off", label: "全部关闭" },
            ]}
          />
        </Field>

        <Field
          label="上下文窗口 (tokens)"
          hint="留空表示保持各模型原有上下文窗口不变"
          error={!ctxValid ? "请输入大于 0 的整数" : undefined}
        >
          <Input
            size="sm"
            clearable
            invalid={!ctxValid}
            placeholder="留空保持不变，如 200000 或 1000000"
            value={contextWindow}
            onChange={(e) => setContextWindow(e.target.value)}
            aria-label="批量设置上下文窗口"
          />
          <div className="models-batch-presets">
            {CONTEXT_PRESETS.map((p) => (
              <Button
                key={p.value}
                type="button"
                size="xs"
                variant={trimmedCtx === String(p.value) ? "primary" : "subtle"}
                onClick={() => setContextWindow(String(p.value))}
              >
                {p.label}
              </Button>
            ))}
          </div>
        </Field>

        <Field label="思考深度档位">
          <Segmented<EffortBatchMode>
            block
            size="sm"
            aria-label="批量设置思考深度"
            value={effortMode}
            onChange={setEffortMode}
            options={[
              { value: "keep", label: "保持不变" },
              { value: "set", label: "统一设为" },
              { value: "clear", label: "全部清空" },
            ]}
          />
          <Collapse open={effortMode === "set"}>
            <div className="models-batch-efforts">
              {REASONING_OPTS.map((eff) => {
                const on = efforts.includes(eff);
                return (
                  <Button
                    key={eff}
                    type="button"
                    size="xs"
                    variant={on ? "primary" : "outline"}
                    onClick={() => setEfforts((prev) => (on ? prev.filter((x) => x !== eff) : [...prev, eff]))}
                  >
                    {eff}
                  </Button>
                );
              })}
            </div>
          </Collapse>
        </Field>
      </div>
    </Dialog>
  );
}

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

// ─────────────────────────────────────────────
// 主面板
// ─────────────────────────────────────────────
export function ModelsPanel() {
  const [providers, setProviders] = useState<ProviderOut[]>([]);
  const [independentModels, setIndependentModels] = useState<ModelOut[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [providerModels, setProviderModels] = useState<ModelOut[]>([]);
  const [credentials, setCredentials] = useState<ProviderCredentialOut[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailProviderId, setDetailProviderId] = useState<number | null>(null);
  /** plan-565-2323 G2：账号列表请求失败的原因。空态据此区分「真的没有账号」与「加载失败」，
   *  此前两者都走「暂无账号」，把一次请求失败显示成了没有账号。 */
  const [credentialsError, setCredentialsError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const detailRequestId = useRef(0);
  /** plan-537-2245：详情滚动容器。切换供应商时要回到顶部——此前不重置，
   *  切到内容较少的供应商会停在底部看到一片空白。 */
  const detailScrollRef = useRef<HTMLElement>(null);
  const detailCache = useRef(new Map<number, { models: ModelOut[]; credentials: ProviderCredentialOut[] }>());

  const [showProviderForm, setShowProviderForm] = useState(false);
  const [editingProvider, setEditingProvider] = useState<ProviderOut | null>(null);
  const [scanningProvider, setScanningProvider] = useState<ProviderOut | null>(null);
  const [editingModel, setEditingModel] = useState<ModelOut | null>(null);
  const [targetProviderForModel, setTargetProviderForModel] = useState<ProviderOut | null>(null);
  const [showModelForm, setShowModelForm] = useState(false);
  const [showCredForm, setShowCredForm] = useState(false);
  const [editingCred, setEditingCred] = useState<ProviderCredentialOut | null>(null);
  // plan-20261123-ux-fixes：模型批量管理态（切换供应商自动重置）
  const [batchMode, setBatchMode] = useState(false);
  const [selectedModelIds, setSelectedModelIds] = useState<Set<number>>(() => new Set());
  const [batchQuery, setBatchQuery] = useState("");
  const [showBatchModal, setShowBatchModal] = useState(false);
  const lastPickedIndexRef = useRef<number | null>(null);
  const batchShiftRef = useRef(false);

  // 登录/同步状态（ta3/workbuddy/trae 共用：providerId → phase）
  const [authStatus, setAuthStatus] = useState<Record<number, { phase: "idle" | "pending" | "done" | "failed"; label?: string; error?: string }>>({});
  const loginSequence = useRef<Record<number, number>>({});
  const [syncBusy, setSyncBusy] = useState<number | null>(null);
  const [proxyTest, setProxyTest] = useState<string | null>(null);

  const [confirmDialog, setConfirmDialog] = useState<{
    open: boolean; title: string; message: string; danger?: boolean; onConfirm: () => Promise<void> | void;
  }>({ open: false, title: "", message: "", onConfirm: () => {} });

  // plan-41-225（右列照图）：名称常态为「标题 + 铅笔」（点击才编辑）、
  // Key 为密码框（可显隐）、多凭据收进附属入口（主区只留一个 Key 框）。
  const [renamingName, setRenamingName] = useState(false);
  /** plan-537-2245：进入编辑前的名称快照。onChange 会实时把新名字写进 providers（左列同步变），
   *  所以 Esc 回滚与空值兜底都不能再读 selected.name——那时它已经被改掉了。 */
  const renameBaseRef = useRef("");
  /** Esc 已回滚并退出编辑：用来拦掉随后由卸载触发的 onBlur，避免又提交一次 */
  const renameCancelledRef = useRef(false);
  const [showKey, setShowKey] = useState(false);
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [copyingKey, setCopyingKey] = useState(false);
  const [showAllCreds, setShowAllCreds] = useState(false);

  const closeConfirm = () => setConfirmDialog((d) => ({ ...d, open: false }));

  const listRequest = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    listRequest.current?.abort();
    const controller = new AbortController();
    listRequest.current = controller;
    try {
      const list = await api.listProviders(controller.signal);
      if (controller.signal.aborted) return;
      setProviders(list);
      setSelectedId((cur) => (cur != null && list.some((p) => p.id === cur) ? cur : (list[0]?.id ?? null)));
      // plan-81-345: 清掉已删除供应商的详情缓存与登录态残留——SQLite 会复用被删供应商的 id，
      // 残留缓存会让之后新建的供应商原样显示旧 Key / 旧模型（“新增后凭空多出一个 Key”）。
      const alive = new Set(list.map((p) => p.id));
      for (const id of [...detailCache.current.keys()]) {
        if (!alive.has(id)) detailCache.current.delete(id);
      }
      setAuthStatus((prev) => {
        const stale = Object.keys(prev).filter((k) => !alive.has(Number(k)));
        if (stale.length === 0) return prev;
        const next = { ...prev };
        for (const k of stale) delete next[Number(k)];
        return next;
      });
    } catch { /* ignore */ }
    try {
      const all = await api.listModels(controller.signal);
      if (!controller.signal.aborted) setIndependentModels(all.filter((model) => !model.provider_id));
    } catch { /* ignore */ }
  }, []);
  useEffect(() => {
    void load();
    return () => listRequest.current?.abort();
  }, [load]);

  const selected = providers.find((p) => p.id === selectedId) || null;
  const isOAuth = !!selected && OAUTH_FORMATS.has(selected.api_format);
  /** 左列是否有可列内容。系统不支持「只加模型不加供应商」，所以有独立模型时必然也有供应商，
   *  判据只看 providers；两者都为空时不再渲染空左列——否则是「248px 空白栏 + 左上角一行暂无供应商」，
   *  而右侧大空态已经把同一件事说清楚了。 */
  const hasSideList = providers.length > 0;

  // workbuddy 供应商级积分合计（多账号时汇总展示在详情头部；全部未知时显示 --）
  // plan-565-2323 G2：只统计**可用**账号——后端现在会返回停用行，把停用账号的积分算进去
  // 会让用户以为总量还能用。
  const activeCredentials = credentials.filter((c) => c.is_active !== false);
  const creditValues = activeCredentials.map((c) => c.credits).filter((v): v is number => v != null);
  const totalCredits = creditValues.length > 0 ? creditValues.reduce((a, b) => a + Number(b), 0) : null;
  /** plan-41-225（右列照图）：主区密码框绑定的凭据（优先级最高的那条；无凭据时为 null） */
  const primaryCred = credentials.length > 0 ? credentials[0] : null;
  /** antigravity 档位 / project 常显行文案（非 antigravity 或两个字段都为空时为 ""） */
  const antigravityInfo = selected ? describeAntigravityAccount(selected) : "";

  // 选中供应商 → 拉取其模型与凭据。切换时保留旧详情直到新详情准备好，
  // 避免双栏右侧空白/高度跳变；requestId 防止慢响应回写到错误供应商。
  const detailRequest = useRef<AbortController | null>(null);
  const loadDetail = useCallback(async (p: ProviderOut | null, force = false, silent = false) => {
    const requestId = ++detailRequestId.current;
    detailRequest.current?.abort();
    const controller = new AbortController();
    detailRequest.current = controller;
    if (!p) {
      setDetailLoading(false);
      setProviderModels([]);
      setCredentials([]);
      setCredentialsError(null);
      return;
    }
    const cached = detailCache.current.get(p.id);
    if (cached && !force) {
      setProviderModels(cached.models);
      setCredentials(cached.credentials);
      setCredentialsError(null);
      setDetailProviderId(p.id);
      setDetailLoading(false);
      return;
    }
    // plan-114-449：silent 刷新（保存后的后台同步）不切加载态，避免每次修改都闪一下。
    // plan-537-2245：非 silent 的加载 = 切换供应商/首次打开。此时必须先清空旧数据——
    // 此前只置 loading、保留 A 的模型与凭据，B 还没回来时右列显示的是 A 的内容，
    // 用户可能对别家的模型执行停用或删除。silent 刷新不清（是同一家的数据，清了会整块闪）。
    if (!silent) {
      setDetailLoading(true);
      setProviderModels([]);
      setCredentials([]);
      // 上一次的失败状态属于上一家供应商，切过来时必须清掉，否则会在新空态里闪一下「加载失败」
      setCredentialsError(null);
    }
    setDetailProviderId(p.id);
    try {
      const [modelsResult, credentialsResult] = await Promise.allSettled([
        api.listProviderModels(p.id, controller.signal),
        api.listProviderCredentials(p.id, controller.signal),
      ]);
      if (controller.signal.aborted || requestId !== detailRequestId.current) return;
      // plan-565-2323 G2：失败的一侧不再折成空数组落库。此前任何一侧失败都被当成「空数据」写进
      // detailCache，之后非 force 刷新一直命中空缓存，界面长期显示「暂无账号」——而供应商其实
      // 还有账号（停用的账号原本也被后端过滤，两处叠加后彻底看不出问题）。
      // 现在只落成功的数据，失败侧保留原值，失败本身交给页内提示 + 重试入口表达。
      const models = modelsResult.status === "fulfilled" ? modelsResult.value : null;
      const nextCredentials = credentialsResult.status === "fulfilled" ? credentialsResult.value : null;
      if (models) setProviderModels(models);
      if (nextCredentials) setCredentials(nextCredentials);
      if (credentialsResult.status === "rejected") {
        const reason = String(credentialsResult.reason ?? "请点击重试");
        setCredentialsError(reason);
        // 复用面板既有的全局 Toast（notify）；凭据区另有常驻的失败行 + 重试按钮
        notify(`账号列表加载失败：${reason}`);
      } else {
        setCredentialsError(null);
      }
      if (models && nextCredentials) {
        detailCache.current.set(p.id, { models, credentials: nextCredentials });
      } else if (models || nextCredentials) {
        // 只有一侧成功：能合并到既有缓存就合并；没有既有缓存就**不落库**——
        // 写入含空数组的不完整缓存会被后续非 force 刷新长期命中，正是这次要修的病灶。
        const base = detailCache.current.get(p.id);
        if (base) {
          detailCache.current.set(p.id, {
            models: models ?? base.models,
            credentials: nextCredentials ?? base.credentials,
          });
        }
      }
    } finally {
      if (requestId === detailRequestId.current) setDetailLoading(false);
    }
  }, []);
  useEffect(() => {
    void loadDetail(selected);
    return () => detailRequest.current?.abort();
  }, [selectedId, loadDetail]);

  // plan-116-456：kiro 的 Base URL 允许留空（端点按区域推导），但空值会让用户
  // 困惑（实测反馈），通用路径（如「测试连接」）也无从下手。详情打开且为空时按
  // 账号实际 region 补写内置端点；每供应商只自动补一次，用户手改的值不再干预。
  const kiroBaseInitRef = useRef<Set<number>>(new Set());
  useEffect(() => {
    if (!selected || detailLoading) return;
    if (selected.api_format !== "kiro" || (selected.base_url || "").trim()) return;
    const pid = selected.id;
    if (kiroBaseInitRef.current.has(pid)) return;
    kiroBaseInitRef.current.add(pid);
    void (async () => {
      let region = "";
      try {
        const st = await api.kiroLoginStatus(pid);
        region = (st.region || "").trim();
      } catch { /* 未登录/请求失败：回落默认区域 */ }
      const base = region ? `https://q.${region}.amazonaws.com` : OAUTH_DEFAULT_BASE.kiro;
      try {
        const updated = await api.updateProvider(pid, { base_url: base });
        setProviders((prev) => prev.map((p) => (p.id === pid ? { ...p, ...updated } : p)));
        await loadDetail(updated, true, true);
      } catch { /* 回填失败不打扰：端点仍按区域自动推导，功能不受影响 */ }
    })();
  }, [selected, detailLoading, loadDetail]);

  // 切换供应商时重置「编辑名称 / 显示密钥 / 展开多凭据 / 批量管理」临时态，避免串到下一家
  useEffect(() => {
    setRenamingName(false);
    setShowKey(false);
    setRevealedKey(null);
    setShowAllCreds(false);
    setBatchMode(false);
    setSelectedModelIds(new Set());
    setBatchQuery("");
    setShowBatchModal(false);
    lastPickedIndexRef.current = null;
    // plan-537-2245：重命名的快照与取消标记同属临时态，切走必须清，
    // 否则上一家的快照会当成下一家改名时的回滚目标
    renameBaseRef.current = "";
    renameCancelledRef.current = false;
    // plan-537-2245：详情滚动位置回到顶部——两家内容高度不同，不复位会停在底部空白处
    if (detailScrollRef.current) detailScrollRef.current.scrollTop = 0;
  }, [selectedId]);

  // 模型列表变化（删除 / 刷新）时裁剪已失效的勾选 id
  useEffect(() => {
    setSelectedModelIds((prev) => {
      if (prev.size === 0) return prev;
      const alive = new Set(providerModels.map((m) => m.id));
      let changed = false;
      const next = new Set<number>();
      for (const id of prev) {
        if (alive.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [providerModels]);

  const visibleProviderModels = useMemo(() => {
    if (!batchMode) return providerModels;
    const q = batchQuery.trim().toLowerCase();
    if (!q) return providerModels;
    return providerModels.filter((m) => m.name.toLowerCase().includes(q));
  }, [batchMode, batchQuery, providerModels]);

  const selectedBatchModels = useMemo(
    () => providerModels.filter((m) => selectedModelIds.has(m.id)),
    [providerModels, selectedModelIds],
  );

  const visibleSelectedCount = useMemo(
    () => visibleProviderModels.reduce((acc, m) => acc + (selectedModelIds.has(m.id) ? 1 : 0), 0),
    [visibleProviderModels, selectedModelIds],
  );
  const allVisibleSelected = visibleProviderModels.length > 0 && visibleSelectedCount === visibleProviderModels.length;
  const someVisibleSelected = visibleSelectedCount > 0 && visibleSelectedCount < visibleProviderModels.length;

  const toggleBatchMode = () => {
    setBatchMode((prev) => {
      if (prev) {
        setSelectedModelIds(new Set());
        setBatchQuery("");
        lastPickedIndexRef.current = null;
      }
      return !prev;
    });
  };

  const toggleSelectAllVisible = (checked: boolean) => {
    setSelectedModelIds((prev) => {
      const next = new Set(prev);
      for (const m of visibleProviderModels) {
        if (checked) next.add(m.id);
        else next.delete(m.id);
      }
      return next;
    });
  };

  const togglePickModel = (modelId: number, rowIndex: number, shiftKey = false) => {
    setSelectedModelIds((prev) => {
      const next = new Set(prev);
      if (shiftKey && lastPickedIndexRef.current != null && lastPickedIndexRef.current !== rowIndex) {
        const start = Math.min(lastPickedIndexRef.current, rowIndex);
        const end = Math.max(lastPickedIndexRef.current, rowIndex);
        const shouldSelect = !prev.has(modelId);
        for (let i = start; i <= end; i++) {
          const item = visibleProviderModels[i];
          if (!item) continue;
          if (shouldSelect) next.add(item.id);
          else next.delete(item.id);
        }
      } else if (next.has(modelId)) {
        next.delete(modelId);
      } else {
        next.add(modelId);
      }
      return next;
    });
    lastPickedIndexRef.current = rowIndex;
  };

  const batchMoreEntries: MenuEntry[] = [
    {
      key: "pick-active",
      label: "勾选全部已启用",
      onSelect: () => setSelectedModelIds(new Set(visibleProviderModels.filter((m) => m.is_active).map((m) => m.id))),
    },
    {
      key: "pick-inactive",
      label: "勾选全部已停用",
      onSelect: () => setSelectedModelIds(new Set(visibleProviderModels.filter((m) => !m.is_active).map((m) => m.id))),
    },
    {
      key: "clear-pick",
      label: "清空已选",
      disabled: selectedModelIds.size === 0,
      divider: true,
      onSelect: () => setSelectedModelIds(new Set()),
    },
    {
      key: "batch-delete",
      label: `删除所选（${selectedModelIds.size}）`,
      icon: <IconTrash size={13} />,
      danger: true,
      disabled: selectedModelIds.size === 0,
      onSelect: () => {
        if (!selected || selectedModelIds.size === 0) return;
        const ids = Array.from(selectedModelIds);
        setConfirmDialog({
          open: true,
          title: "批量删除模型",
          message: `确认删除选中的 ${ids.length} 个模型？删除后无法恢复。`,
          danger: true,
          onConfirm: async () => {
            closeConfirm();
            try {
              const res = await api.batchDeleteProviderModels(selected.id, ids);
              setSelectedModelIds(new Set());
              await loadDetail(selected, true, true);
              await load();
              notify(`已删除 ${res.deleted} 个模型`);
            } catch (e) {
              notify(String(e));
            }
          },
        });
      },
    },
  ];

  // plan-20261123-ux-fixes：按供应商维度为 patchProvider 分配单调序号，避免连续点击时旧响应覆盖新乐观状态
  const patchSeqRef = useRef<Record<number, number>>({});
  const patchProvider = async (id: number, data: Record<string, unknown>) => {
    const seq = (patchSeqRef.current[id] || 0) + 1;
    patchSeqRef.current[id] = seq;
    let rollbackItem: ProviderOut | undefined;
    setProviders((prev) => prev.map((p) => {
      if (p.id !== id) return p;
      rollbackItem = p;
      return { ...p, ...data } as ProviderOut;
    }));
    try {
      const updated = await api.updateProvider(id, data);
      if (patchSeqRef.current[id] !== seq) return;
      setProviders((prev) => prev.map((p) => (p.id === id ? { ...p, ...updated } : p)));
      if (selectedId === id && ("credential_strategy" in data || "api_format" in data)) {
        await loadDetail(updated, true, true);
      }
    } catch (e) {
      if (patchSeqRef.current[id] === seq && rollbackItem) {
        const snap = rollbackItem;
        setProviders((prev) => prev.map((p) => (p.id === id ? snap : p)));
      }
      notify(String(e));
    }
  };

  /** plan-565-2323 G3：手动复位凭据（清冷却与错误，恢复为可用）。
   *  此前「暂缓使用」的账号**没有任何入口**能变回可用，用户只能等它自己好或删掉重建。 */
  const handleResetCredential = async (c: ProviderCredentialOut) => {
    try {
      await api.resetProviderCredential(c.id);
      await loadDetail(selected, true, true);
      // 左列徽标（可用 / 停用数）同步——复位会改变可用数
      await load();
    } catch (e) { notify(String(e)); }
  };

  // ── workbuddy 积分：余额查询结果直接回写 UI，避免写引擎异步落库造成刷新后仍为空 ──
  const loadCredits = useCallback(async (p: ProviderOut, refresh = false) => {
    if (p.api_format !== "workbuddy") return;
    const providerId = p.id;
    try {
      const response = await api.workbuddyCredits(providerId, { refresh });
      if (selectedId !== providerId) return;
      setCredentials((prev) => {
        const byId = new Map(prev.map((c) => [c.id, c]));
        for (const item of response.credentials) {
          if (item.credential_id == null) continue;
          const old = byId.get(item.credential_id);
          if (old) byId.set(item.credential_id, { ...old, credits: item.credits });
        }
        return [...byId.values()];
      });
      // 旧版本 provider 级登录态没有 credential_id：将余额显示为一个明确的账号行。
      const legacy = response.credentials.find((item) => item.credential_id == null && item.logged_in);
      if (legacy && selectedId === providerId) {
        setCredentials((prev) => {
          const syntheticId = -providerId;
          const synthetic = {
            id: syntheticId,
            provider_id: providerId,
            label: legacy.label || "WorkBuddy 账号",
            has_api_key: false,
            api_key_preview: null,
            token_ref: "legacy-workbuddy-auth",
            priority: 0,
            is_active: true,
            status: "ok",
            last_error: null,
            cooldown_until: null,
            last_ok_at: null,
            credits: legacy.credits,
            extra: legacy.account,
          } as ProviderCredentialOut;
          const exists = prev.some((c) => c.id === syntheticId);
          return exists ? prev.map((c) => c.id === syntheticId ? { ...c, ...synthetic } : c) : [...prev, synthetic];
        });
      }
    } catch (e) { notify(String(e)); }
  }, [selectedId]);
  useEffect(() => {
    if (selected?.api_format === "workbuddy" && !detailLoading) void loadCredits(selected, false);
  }, [selectedId, selected?.api_format, detailLoading, loadCredits]);

  const handleCheckin = async (p: ProviderOut, credentialId?: number) => {
    // plan-565-2323 G2：不带 id 的批量签到只能作用于**可用**账号——后端不带 credential_id 时
    // 会给该供应商的全部凭据（含手动停用的）发签到请求。原实现会替用户去动已停用的账号，
    // 与「停用」的语义相违。所以这里由前端按可用账号逐个调用；无凭据的旧数据仍走不带 id 的路径
    // （后端会回落到 provider 级账号，不能因为前端过滤把这个兼容路径弄没）。
    let targets: number[] | null = null;
    if (credentialId != null) {
      targets = [credentialId];
    } else if (credentials.length > 0) {
      targets = activeCredentials.map((c) => c.id);
      if (targets.length === 0) {
        notify("该供应商的账号全部处于停用状态，请先启用至少一个账号");
        return;
      }
    }
    setBusy(true);
    try {
      const batches = targets == null ? [await api.workbuddyCheckin(p.id)]
        : await Promise.all(targets.map((id) => api.workbuddyCheckin(p.id, id)));
      const results = batches.flatMap((r) => r.results);
      const okCount = results.filter((x) => x.status === "claimed").length;
      const already = results.filter((x) => x.status === "already_claimed").length;
      const failed = results.filter((x) => !["claimed", "already_claimed"].includes(x.status));
      notify(`签到完成：成功 ${okCount} 个${already ? `，今日已签 ${already} 个` : ""}${failed.length ? `，失败 ${failed.length} 个` : ""}`);
      await loadCredits(p, true);
      await loadDetail(p, true);
    } catch (e) { notify(String(e)); }
    finally { setBusy(false); }
  };

  const handleProxyTest = async (p: ProviderOut) => {
    setProxyTest("测试中…");
    try {
      const r = await api.testProviderProxy(p.id);
      setProxyTest(r.ok ? `连通（${r.latency_ms}ms）${r.proxy ? ` · 代理 ${r.proxy}` : " · 直连"}` : `失败：${r.error || "未知错误"}`);
    } catch (e) { setProxyTest(String(e)); }
  };

  // ── OAuth 登录（ta3 / workbuddy / trae）──
  // plan-271-1364: workbuddy 每次登录视为「登录新账号」——成功后服务端自动建凭据行，
  // 这里刷新凭据列表即可看到新账号；ta3/trae 保持原有单账号语义。
  const handleLogin = async (p: ProviderOut) => {
    const sequence = (loginSequence.current[p.id] || 0) + 1;
    loginSequence.current[p.id] = sequence;
    setAuthStatus((s) => ({ ...s, [p.id]: { phase: "pending" } }));
    const fmt = p.api_format;
    const isWorkbuddy = fmt === "workbuddy";
    try {
      const start = isWorkbuddy ? await api.workbuddyLoginStart(p.id)
        : fmt === "ta3" ? await api.ta3LoginStart(p.id)
          : fmt === "kiro" ? await api.kiroLoginStart(p.id)
            : await api.traeLoginStart(p.id);
      if (loginSequence.current[p.id] !== sequence) return;
      const url = (start as { auth_url?: string; authorize_url?: string }).auth_url || (start as { authorize_url?: string }).authorize_url;
      const statusOf = async () => isWorkbuddy ? api.workbuddyLoginStatus(p.id)
        : fmt === "ta3" ? api.ta3LoginStatus(p.id)
          : fmt === "kiro" ? api.kiroLoginStatus(p.id) : api.traeLoginStatus(p.id);
      const onLoggedIn = async (label?: string) => {
        if (loginSequence.current[p.id] !== sequence) return;
        await load();
        if (loginSequence.current[p.id] !== sequence) return;
        setAuthStatus((s) => ({ ...s, [p.id]: { phase: "done", label: label || "已登录" } }));
        if (isWorkbuddy) {
          // 多账号：刷新凭据列表（新账号已在服务端建行），并同步模型目录
          await loadDetail(p, true);
          await handleSync(p, false, false);
          notify(`账号登录成功${label ? `：${label}` : ""}`);
        } else {
          await handleSync(p, false);
        }
      };
      if (start.status === "logged_in") {
        const wStart = start as { account_label?: string | null; account?: Record<string, unknown> | null };
        await onLoggedIn(wStart.account_label || (wStart.account as Record<string, string>)?.label);
        return;
      }
      // 明确的失败（含 kiro 导入失败）直接回显服务端原因，不再当成「没有授权地址」
      if (start.status === "failed") {
        const msg = (start as { error?: string | null }).error || "登录失败";
        setAuthStatus((s) => ({ ...s, [p.id]: { phase: "failed", error: msg } }));
        return;
      }
      if (!url) throw new Error("未获取到授权地址");
      const w = window as Window & { chatcoderAPI?: { openExternal?: (u: string) => Promise<unknown> } };
      if (w.chatcoderAPI?.openExternal) await w.chatcoderAPI.openExternal(url);
      else window.open(url, "_blank");
      const deadline = Date.now() + (((start as { expires_in?: number }).expires_in ?? 300) + 10) * 1000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 2000));
        if (loginSequence.current[p.id] !== sequence) return;
        const st = await statusOf();
        if (loginSequence.current[p.id] !== sequence) return;
        if (st.status === "cancelled") {
          setAuthStatus(s => ({ ...s, [p.id]: { phase: "idle" } }));
          return;
        }
        if (st.status === "logged_in") {
          const wSt = st as { account_label?: string | null; account?: Record<string, unknown> | null };
          await onLoggedIn(wSt.account_label || (wSt.account as Record<string, string>)?.label);
          return;
        }
        if (st.status === "failed") {
          setAuthStatus((s) => ({ ...s, [p.id]: { phase: "failed", error: st.error || "登录失败" } }));
          return;
        }
      }
      setAuthStatus((s) => ({ ...s, [p.id]: { phase: "failed", error: "登录超时，请重试" } }));
    } catch (e) {
      if (loginSequence.current[p.id] !== sequence) return;
      setAuthStatus((s) => ({ ...s, [p.id]: { phase: "failed", error: String(e) } }));
    }
  };

  const handleSync = async (p: ProviderOut, showMsg = true, reloadList = true) => {
    setSyncBusy(p.id);
    try {
      // antigravity 的同步返回 {ok, added, total}，与其它账号型供应商的 {synced, models} 形状不同
      if (p.api_format === "antigravity") {
        const r = await api.antigravitySync(p.id);
        if (reloadList) await load();
        await loadDetail(p, true);
        if (showMsg) notify(`同步完成：新增 ${r.added} 个，共 ${r.total} 个模型`);
        return;
      }
      const r = p.api_format === "workbuddy" ? await api.workbuddySync(p.id)
        : p.api_format === "ta3" ? await api.ta3Sync(p.id)
          : p.api_format === "kiro" ? await api.kiroSync(p.id) : await api.traeSync(p.id);
      if (reloadList) await load();
      await loadDetail(p, true);
      if (showMsg) notify(`同步完成：${r.synced} 个模型`);
    } catch (e) {
      if (p.api_format === "ta3") {
        setAuthStatus(s => ({ ...s, [p.id]: { phase: "failed", error: `已登录，模型同步失败：${String(e)}` } }));
        await load();
      } else if (showMsg) notify(String(e));
    }
    finally { setSyncBusy(null); }
  };

  /** 退出账号：workbuddy 传 credentialId 只退该账号；不传/其他类型为退出全部。 */
  const handleLogout = (p: ProviderOut, cred?: ProviderCredentialOut | null) => {
    const who = cred?.label || p.account_label || p.name;
    setConfirmDialog({
      open: true,
      title: cred ? "退出该账号" : "退出账号",
      message: cred
        ? `退出账号「${who}」？该账号将从轮转中移除（其他账号不受影响）。`
        : `退出账号「${who}」？其下模型将不可用。`,
      danger: true,
      onConfirm: async () => {
        closeConfirm();
        try {
          if (p.api_format === "workbuddy") await api.workbuddyLogout(p.id, cred?.id);
          else if (p.api_format === "ta3") await api.ta3Logout(p.id);
          else if (p.api_format === "kiro") await api.kiroLogout(p.id);
          else if (p.api_format === "antigravity") await api.antigravityLogout(p.id);
          else await api.traeLogout(p.id);
          await load();
          await loadDetail(p, true);
          if (p.api_format === "workbuddy") await loadCredits(p, true);
        } catch (e) { notify(String(e)); }
      },
    });
  };

  // ── antigravity：两条登录路径 ──
  // 主路径导入本机 Antigravity 客户端登录态（即时完成），兜底路径走应用内 Google OAuth。
  // 两条成功后动作一致：刷新供应商 / 凭据，再自动同步一次模型目录。
  const handleAntigravityLoggedIn = async (p: ProviderOut, info?: { account?: string; tier?: string }) => {
    await load();
    await loadDetail(p, true);
    setAuthStatus((s) => ({ ...s, [p.id]: { phase: "done", label: info?.account || "已登录" } }));
    notify(`Antigravity 登录成功${info?.account ? `：${info.account}` : ""}${info?.tier ? ` · 档位 ${info.tier}` : ""}`);
    // 同步失败只走 notify 提示，不影响「登录成功」这个结论
    await handleSync(p, false);
  };

  const handleAntigravityImport = async (p: ProviderOut) => {
    const sequence = (loginSequence.current[p.id] || 0) + 1;
    loginSequence.current[p.id] = sequence;
    setAuthStatus((s) => ({ ...s, [p.id]: { phase: "pending" } }));
    try {
      const r = await api.antigravityLoginImport(p.id);
      if (loginSequence.current[p.id] !== sequence) return;
      // 后端在「本机无登录态」时返回 200 + ok=false + error（4xx/5xx 只用于服务端异常），两条都要兜
      if (!r.ok) {
        setAuthStatus((s) => ({ ...s, [p.id]: { phase: "failed", error: r.error || "导入本机登录态失败" } }));
        return;
      }
      await handleAntigravityLoggedIn(p, { account: r.account, tier: r.tier });
    } catch (e) {
      if (loginSequence.current[p.id] !== sequence) return;
      setAuthStatus((s) => ({ ...s, [p.id]: { phase: "failed", error: String(e) } }));
    }
  };

  const handleAntigravityOAuth = async (p: ProviderOut) => {
    const sequence = (loginSequence.current[p.id] || 0) + 1;
    loginSequence.current[p.id] = sequence;
    setAuthStatus((s) => ({ ...s, [p.id]: { phase: "pending" } }));
    try {
      const start = await api.antigravityLoginStart(p.id);
      if (loginSequence.current[p.id] !== sequence) return;
      if (!start.ok || !start.auth_url) {
        setAuthStatus((s) => ({ ...s, [p.id]: { phase: "failed", error: start.error || "未获取到授权地址" } }));
        return;
      }
      const w = window as Window & { chatcoderAPI?: { openExternal?: (u: string) => Promise<unknown> } };
      if (w.chatcoderAPI?.openExternal) await w.chatcoderAPI.openExternal(start.auth_url);
      else window.open(start.auth_url, "_blank");
      // 每 1.5s 轮询一次，最长 120s；success 刷新，failed/cancelled 提示 message 并停止
      const deadline = Date.now() + ANTIGRAVITY_POLL_DEADLINE_MS;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, ANTIGRAVITY_POLL_MS));
        if (loginSequence.current[p.id] !== sequence) return;
        const st = await api.antigravityLoginStatus(p.id);
        if (loginSequence.current[p.id] !== sequence) return;
        if (st.status === "success") {
          await handleAntigravityLoggedIn(p, { account: st.account });
          return;
        }
        if (st.status === "failed" || st.status === "cancelled") {
          setAuthStatus((s) => ({
            ...s,
            [p.id]: { phase: "failed", error: st.message || (st.status === "cancelled" ? "登录已取消" : "登录失败") },
          }));
          return;
        }
      }
      setAuthStatus((s) => ({ ...s, [p.id]: { phase: "failed", error: "登录超时，请重试" } }));
    } catch (e) {
      if (loginSequence.current[p.id] !== sequence) return;
      setAuthStatus((s) => ({ ...s, [p.id]: { phase: "failed", error: String(e) } }));
    }
  };

  const handleAntigravityCancel = async (p: ProviderOut) => {
    loginSequence.current[p.id] = (loginSequence.current[p.id] || 0) + 1;
    try { await api.antigravityLoginCancel(p.id); } catch (e) { notify(String(e)); }
    setAuthStatus((s) => ({ ...s, [p.id]: { phase: "idle" } }));
  };

  return (
    <div className="models-page">
      {/* plan-114-450：页头交还 PageShell（统一标题字号与间距），页面改为填充式——卡片撑满剩余高度，
          左右两列各自在卡片内滚动（此前 80vh 定高，滚动条悬在卡片内侧无留白，用户觉得怪异） */}
      <PageActions>
        {/* plan-537-2245：刷新必须刷到底——此前只 load()（供应商列表 + 独立模型），
            而详情由 selectedId 变化驱动，选中项没变就永远不重拉；即便重拉也会命中
            detailCache 直接返回旧缓存。所以补一次强制、静默的详情刷新：
            force 绕过缓存，silent 不切 loading 态（避免整块闪一下）。 */}
        <Button variant="secondary" size="sm" icon={<IconRefresh size={13} />} onClick={async () => {
          await load();
          await loadDetail(selected, true, true);
        }}>刷新</Button>
        <Button variant="primary" size="sm" icon={<IconPlus size={13} />} onClick={() => { setEditingProvider(null); setShowProviderForm(true); }}>添加供应商</Button>
      </PageActions>

      <div className={"models-body" + (hasSideList ? "" : " is-empty")}>
        {/* 左：供应商列表（plan-41-225：无分组标题 + 拖拽排序）；添加入口只在顶部工具栏保留一处。
            完全空态时整列不渲染，卡片收成单列，由右侧空态独占引导。 */}
        {hasSideList && (
          <ProviderSideList
            providers={providers}
            independentModels={independentModels}
            selectedId={selectedId}
            statusDotClass={statusDotClass}
            oauthFormats={OAUTH_FORMATS}
            onSelect={setSelectedId}
            onLocalReorder={setProviders}
          />
        )}

        {/* 右：详情 */}
        <section className="models-detail" ref={detailScrollRef}>
          {!selected ? (
            <div className="models-detail-empty">
              {/* 文案按「有没有可选的供应商」判定：独立模型行是 static 不可点击的，
                  提示「选择左侧供应商」会指向不存在的操作。 */}
              <Empty size="lg" title={hasSideList ? "选择左侧供应商查看配置" : "还没有模型供应商"}
                desc="添加供应商并填好 URL / Key，嗒嗒就能用它来回答你"
                action={<Button variant="primary" size="sm" icon={<IconPlus size={13} />} onClick={() => { setEditingProvider(null); setShowProviderForm(true); }}>添加供应商</Button>} />
            </div>
          ) : (
            <>
              {detailLoading && detailProviderId === selected.id && (
                <div className="models-detail-loading" aria-live="polite">正在加载供应商配置…</div>
              )}
              <div className="models-detail-head">
                <ProviderAvatar name={selected.name} size={36} muted={!selected.is_active} />
                {/* plan-41-225（右列照图）：名称常态是「标题 + 铅笔」，点铅笔才进入编辑——
                    常驻输入框会让人误以为必须立刻改；「像标题、点铅笔才编辑」是通用心智。 */}
                <div className="models-detail-title">
                <div className="models-detail-title-row">
                {renamingName ? (
                  <input
                    className="models-name-input"
                    autoFocus
                    value={selected.name}
                    onChange={(e) => patchProviderLocal(setProviders, selected.id, e.target.value, "name")}
                    onBlur={(e) => {
                      setRenamingName(false);
                      // plan-537-2245：Esc 已回滚并退出编辑，卸载引发的这次 blur 不能再提交
                      if (renameCancelledRef.current) { renameCancelledRef.current = false; return; }
                      // 空值兜底用进入编辑前的快照：此前写的是 selected.name，但它已被 onChange 改成空串，
                      // 兜底失效 → 清空输入后失焦会把名称存成空。
                      const base = renameBaseRef.current || selected.name;
                      patchProvider(selected.id, { name: e.target.value.trim() || base });
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") { e.preventDefault(); (e.target as HTMLInputElement).blur(); }
                      if (e.key === "Escape") {
                        e.preventDefault();
                        // plan-537-2245：按快照把 providers 里的名称还原——不回滚的话标题与左列
                        // 会停在一个从未保存过的名字上（刷新后又变回去，看着像"没保存"）。
                        const base = renameBaseRef.current;
                        if (base && base !== selected.name) {
                          patchProviderLocal(setProviders, selected.id, base, "name");
                        }
                        renameCancelledRef.current = true;
                        setRenamingName(false);
                      }
                    }}
                    aria-label="供应商名称"
                  />
                ) : (
                  <>
                    <span className="models-detail-name">{selected.name}</span>
                    <IconButton size="xs" title="重命名" icon={<IconPencil size={13} />} onClick={() => {
                      renameBaseRef.current = selected.name;
                      renameCancelledRef.current = false;
                      setRenamingName(true);
                    }} />
                  </>
                )}
                </div>
                <div className="models-detail-sub">
                  {API_FORMAT_LABEL[selected.api_format] || selected.api_format} · {providerModels.length} 个模型
                  {!selected.is_active && " · 已禁用"}
                </div>
                </div>
                {/* plan-114-450：启用状态改为一个开关（此前「状态胶囊 + 文字链接」两个元素表达同一件事） */}
                <div className="models-detail-actions">
                  <Switch checked={selected.is_active} onChange={(v) => patchProvider(selected.id, { is_active: v })} aria-label="启用该供应商" />
                  <IconButton size="sm" tone="danger" title="删除供应商" icon={<IconTrash size={14} />} onClick={() => setConfirmDialog({
                    open: true,
                    title: "删除供应商",
                    message: `删除供应商「${selected.name}」及其下所有模型与凭据？`,
                    danger: true,
                    onConfirm: async () => {
                      closeConfirm();
                      try { await api.deleteProvider(selected.id); await load(); } catch (e) { notify(String(e)); }
                    },
                  })} />
                </div>
              </div>

              {/* plan-91-393：连接信息（Base URL / API 格式 / Key）归入同一分组卡片，与账号、额度、模型列表同级 */}
              {/* plan-114-450：连接区改为「左标签 / 右控件」行（参照 Qoder 设置行），三项对齐在同一条竖线上 */}
              <div className="models-section models-sec-conn">
                <div className="models-section-title">连接</div>
              {selected.api_format === "ta3" ? <Ta3ConnectionFields key={selected.id} provider={selected} onSaved={load} /> : <div className="models-field is-row">
                <label>Base URL</label>
                {/* key=provider.id：defaultValue 不随 props 更新，切换供应商时必须重挂载，
                    否则残留上一个供应商的 URL（OAuth 类禁用态下尤其误导） */}
                <Input
                  key={`base-${selected.id}`}
                  defaultValue={selected.base_url || ""}
                  // kiro / antigravity 的 base_url 是端点覆盖（可编辑），其余账号型供应商走内置地址且禁用
                  disabled={OAUTH_FORMATS.has(selected.api_format) && selected.api_format !== "kiro" && selected.api_format !== "antigravity"}
                  onBlur={(e) => { if (e.target.value.trim() !== (selected.base_url || "")) patchProvider(selected.id, { base_url: e.target.value.trim() }); }}
                  aria-label="Base URL"
                />
              </div>}
              <div className="models-field is-row">
                <label>API 格式</label>
                <Select
                  value={selected.api_format}
                  onChange={(v) => patchProvider(selected.id, { api_format: v })}
                  options={apiFormatOptions(selected.api_format)}
                  aria-label="API 格式"
                />
              </div>

              {/* Key（plan-41-225 右列照图）：主区一个密码框 —— 填 Key 是绝大多数用户的唯一动作；
                  多 Key/账号轮转是既有能力，收进下方「管理多个…」入口，保持界面专注。 */}
              {!isOAuth && (
                <div className="models-field is-row">
                  <label>API Key</label>
                  <div className="models-field-ctl">
                    <Input
                      key={`key-${selected.id}-${primaryCred?.id ?? "new"}-${showKey ? "revealed" : "masked"}`}
                      type={showKey ? "text" : "password"}
                      defaultValue={showKey ? (revealedKey || primaryCred?.api_key_preview || "") : (primaryCred?.api_key_preview || "")}
                      placeholder="sk-..."
                      wrapClassName="models-key-wrap"
                      // plan-537-2245：聚焦即全选，任何输入都会整体替换，不会产生"掩码 + 新字符"的混合值。
                      onFocus={(e) => e.currentTarget.select()}
                      suffix={
                        <div style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
                          {primaryCred?.has_api_key && (
                            <IconButton
                              size="sm"
                              title={copyingKey ? "已复制密钥" : "复制密钥"}
                              icon={copyingKey ? <IconCheck size={14} /> : <IconCopy size={14} />}
                              onClick={async () => {
                                try {
                                  let k = revealedKey;
                                  if (!k && primaryCred) {
                                    const res = await api.revealProviderCredentialKey(primaryCred.id);
                                    k = res.api_key;
                                    setRevealedKey(k);
                                  }
                                  if (k) {
                                    await navigator.clipboard.writeText(k);
                                    setCopyingKey(true);
                                    setTimeout(() => setCopyingKey(false), 1800);
                                  }
                                } catch (err) {
                                  notify(String(err));
                                }
                              }}
                            />
                          )}
                          <IconButton
                            size="sm"
                            title={showKey ? "隐藏密钥" : "显示明文密钥"}
                            icon={showKey ? <IconEyeOff size={14} /> : <IconEye size={14} />}
                            onClick={async () => {
                              if (showKey) {
                                setShowKey(false);
                                return;
                              }
                              try {
                                if (primaryCred?.has_api_key && !revealedKey) {
                                  const res = await api.revealProviderCredentialKey(primaryCred.id);
                                  setRevealedKey(res.api_key);
                                }
                                setShowKey(true);
                              } catch (err) {
                                notify(String(err));
                              }
                            }}
                          />
                        </div>
                      }
                      onBlur={async (e) => {
                        const v = e.target.value.trim();
                        // 未改动（含仍是后端返回的掩码或与已加载的明文相同）→ 不写库
                        if (!v || v === (primaryCred?.api_key_preview || "") || (revealedKey && v === revealedKey)) return;
                        // plan-537-2245：含连续两个以上占位符一律不提交；真实 Key 不会出现 • 或 ?。
                        if (/[•?]{2,}/.test(v)) return;
                        try {
                          if (primaryCred) await api.updateProviderCredential(primaryCred.id, { api_key: v });
                          else await api.createProviderCredential(selected.id, { label: "默认凭据", api_key: v, priority: 0, is_active: true } as never);
                          setRevealedKey(v);
                          await loadDetail(selected, true, true);
                          await load();
                        } catch (err) { notify(String(err)); }
                      }}
                      aria-label={`${selected.name} key`}
                    />
                  <button className="models-cred-toggle" onClick={() => setShowAllCreds((v) => !v)}>
                    {showAllCreds ? "收起多 Key 管理" : credentials.length > 1 ? `管理多个 Key（${credentials.length}）` : "添加更多 Key 轮换使用"}
                  </button>
                  </div>
                </div>
              )}

              </div>

              {/* 账号登录型供应商：登录 / 同步 / 退出 */}
              {isOAuth && (
                <div className="models-section">
                  <div className="models-section-title">
                    <span className="ag-quota-title-inline">
                      账号
                      {selected.api_format === "antigravity" && (
                        <Tooltip
                          content={
                            selected.auth_status === "logged_in"
                              ? "已通过 Google 账号连接。「导入本机登录态」复用已登录的 Antigravity 客户端；「应用内登录」走浏览器 Google 授权，适合没装客户端的机器；也可以在下方凭据里新增 API Key，走 Gemini 兼容接口。"
                              : "「导入本机登录态」复用已登录的 Antigravity 客户端（推荐）；「应用内登录」走浏览器 Google 授权，适合没装客户端的机器；也可以在下方凭据里新增 API Key，走 Gemini 兼容接口。"
                          }
                        >
                          <span className="ag-quota-info-ic" tabIndex={0} aria-label="查看 Antigravity 账号连接说明">
                            <IconInfo size={13} />
                          </span>
                        </Tooltip>
                      )}
                    </span>
                  </div>
                  {/* plan-91-393：账号区改为「头像 + 名称 + 状态角标」卡片，操作按钮靠右成组，不再与标签挤在一行 */}
                  <div className="acct-card">
                    <span className="acct-avatar" aria-hidden>{(selected.account_label || selected.name || "?").slice(0, 1).toUpperCase()}</span>
                    <span className="acct-meta">
                      <span className="acct-name">{selected.auth_status === "logged_in" ? (selected.account_label || "已登录账号") : "尚未登录"}</span>
                      <span className={"acct-state" + (selected.auth_status === "logged_in" ? " is-on" : "")}>{selected.auth_status === "logged_in" ? "已连接" : "未登录"}</span>
                    </span>
                    <span className="acct-actions">
                    {/* antigravity 有两条登录路径：导入本机客户端登录态（主）与应用内 OAuth（兜底） */}
                    {selected.api_format === "antigravity" ? (
                      <>
                        <Button variant="secondary" size="sm" onClick={() => handleAntigravityImport(selected)} disabled={authStatus[selected.id]?.phase === "pending"}>
                          {authStatus[selected.id]?.phase === "pending" ? "登录中…" : "导入本机登录态"}
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => handleAntigravityOAuth(selected)} disabled={authStatus[selected.id]?.phase === "pending"}>
                          应用内登录
                        </Button>
                        {authStatus[selected.id]?.phase === "pending" && (
                          <Button variant="ghost" size="sm" onClick={() => handleAntigravityCancel(selected)}>取消登录</Button>
                        )}
                      </>
                    ) : (
                      <>
                    {/* plan-271-1364：workbuddy 支持多账号——按钮语义为「登录新账号」，
                        成功后自动新增一条账号凭据；ta3/trae 保持原单账号文案与行为 */}
                    <Button variant="secondary" size="sm" onClick={() => handleLogin(selected)} disabled={authStatus[selected.id]?.phase === "pending"}>
                      {authStatus[selected.id]?.phase === "pending" ? "登录中…"
                        : selected.api_format === "workbuddy" ? "登录新账号"
                          : selected.api_format === "ta3" ? "网页登录"
                            : selected.auth_status === "logged_in" ? "重新登录" : "登录账号"}
                    </Button>
                    {selected.api_format === "ta3" && authStatus[selected.id]?.phase === "pending" && (
                      <Button variant="ghost" size="sm" onClick={async () => {
                        loginSequence.current[selected.id] = (loginSequence.current[selected.id] || 0) + 1;
                        try { await api.ta3LoginCancel(selected.id); } catch (error) { notify(String(error)); }
                        setAuthStatus(s => ({ ...s, [selected.id]: { phase: "idle" } }));
                      }}>取消登录</Button>
                    )}
                      </>
                    )}
                    {selected.auth_status === "logged_in" && (
                      <>
                        <Button variant="secondary" size="sm" onClick={() => handleSync(selected)} disabled={syncBusy === selected.id}>{syncBusy === selected.id ? "同步中…" : "同步模型"}</Button>
                        {/* 多账号：workbuddy 的「退出」逐账号在凭据行内操作，此处保留整体退出 */}
                        <Button variant="ghost" size="sm" onClick={() => handleLogout(selected)}>{selected.api_format === "workbuddy" ? "退出全部" : "退出"}</Button>
                      </>
                    )}
                    </span>
                  </div>
                  {selected.api_format === "antigravity" && (
                    <>
                      {/* 档位 / project 常显（后端 ProviderOut 新增字段，两者都为空时整行不渲染） */}
                      {antigravityInfo && (
                        <div className="models-hint" role="status" style={{ padding: 0, marginTop: 6 }}>{antigravityInfo}</div>
                      )}
                      {authStatus[selected.id]?.phase === "pending" && (
                        <div className="models-hint" role="status" style={{ padding: 0, marginTop: 6, lineHeight: 1.6 }}>
                          已打开浏览器授权页，请完成 Google 账号授权（最长等待 2 分钟）。
                        </div>
                      )}
                    </>
                  )}
                  {selected.api_format === "ta3" && <div className="models-hint" role="status" style={{ padding: 0, lineHeight: 1.6, minHeight: "1.6em" }}>
                    {authStatus[selected.id]?.phase === "pending" ? "等待浏览器授权，请在系统浏览器完成登录。"
                      : selected.auth_status === "login_required" ? "TA3 登录方式已升级，请重新网页登录。"
                        : selected.auth_status === "logged_in" ? "已通过网页登录连接。" : "点击「网页登录」，在系统浏览器授权后自动同步模型。"}
                  </div>}
                  <Collapse open={authStatus[selected.id]?.phase === "failed"}>
                    <div className="models-err" style={{ marginTop: 6 }}>{authStatus[selected.id]?.error}</div>
                  </Collapse>
                  {selected.api_format === "workbuddy" && (
                    <div className="models-hint" style={{ padding: 0, marginTop: 6 }}>
                      点「登录新账号」可累积多个账号，旧账号会保留并参与轮转；每个账号单独显示积分与签到。
                    </div>
                  )}
                </div>
              )}

              {/* ta3 额度与用量（plan-270-1358：对齐 Ta+3 v0.4.6 额度查看） */}
              {selected.api_format === "ta3" && <Ta3QuotaSection key={selected.id} provider={selected} />}

              {/* kiro 剩余积分（plan-116-456：与 Kiro IDE 积分计同源） */}
              {selected.api_format === "kiro" && <KiroQuotaSection provider={selected} />}

              {/* antigravity 配额（周限额 + 5 小时限额）：已登录或已有 OAuth 账号凭据时才查询 */}
              {selected.api_format === "antigravity"
                && (selected.auth_status === "logged_in"
                  || credentials.some((c) => (c.extra as Record<string, unknown> | null)?.kind === "antigravity_account")) && (
                <AntigravityQuotaSection
                  key={selected.id}
                  providerId={selected.id}
                  credentials={credentials}
                />
              )}

              {/* 凭据管理（多 Key / 多账号）：账号登录类常驻；其余类型由上方入口展开。
                  plan-114-449：用 Collapse 做高度过渡，点「管理多个 Key」不再整块跳出 */}
              <Collapse open={isOAuth || showAllCreds}>
              <div className="models-section">
                <div className="models-section-title">
                  {credentialsSectionTitle(selected.api_format)}
                  {selected.api_format !== "workbuddy" && (
                    <Button variant="ghost" size="xs" icon={<IconPlus size={12} />} onClick={() => { setEditingCred(null); setShowCredForm(true); }}>添加 Key</Button>
                  )}
                </div>
                {/* plan-565-2323 G2：刷新失败常驻提示——有旧数据时也要能看出「这不是最新状态」 */}
                {credentialsError && credentials.length > 0 && (
                  <div className="models-inline-row" style={{ marginBottom: 8 }}>
                    <span className="models-hint" style={{ padding: 0, color: "var(--warning)" }}>账号列表刷新失败，下面是上次的数据</span>
                    <Button variant="ghost" size="xs" onClick={() => void loadDetail(selected, true, true)}>重试</Button>
                  </div>
                )}
                {/* plan-271-1364 M3.2: 取用策略切换（多凭据时才显示）
                    plan-565-2323 G2：按**可用**账号数判定——列表里已包含停用行，
                    「有两条但都停用」时显示取用策略毫无意义。 */}
                <Collapse open={activeCredentials.length > 1}>
                  <div className="models-inline-row" style={{ marginBottom: 8 }}>
                    <span className="models-hint" style={{ padding: 0 }}>取用策略</span>
                    <Segmented
                      size="sm"
                      value={selected.credential_strategy || "sticky"}
                      onChange={(v) => patchProvider(selected.id, { credential_strategy: v })}
                      aria-label="凭据取用策略"
                      options={STRATEGY_OPTS.map((o) => ({ value: o.value, label: o.label }))}
                    />
                    <span className="models-hint" style={{ padding: 0 }}>{STRATEGY_OPTS.find((o) => o.value === (selected.credential_strategy || "sticky"))?.desc}</span>
                  </div>
                </Collapse>
                <div className="models-cred-list">
                  {credentials.map((c) => (
                    <div key={c.id} className="models-cred-item">
                      <div className="models-cred-main">
                        <div className="models-cred-title">
                          {c.label || (selected.api_format === "workbuddy" ? `账号 #${c.id}` : `凭据 #${c.id}`)}
                          {/* plan-20261020-retry-cred-perf：标出当前会优先取用的那一条 */}
                          {c.preferred && c.is_active && (
                            <span className="models-badge sm ok">当前使用</span>
                          )}
                          <span className={"models-badge sm " + credStatusClass(c.status, c.is_active, c.demoted)}>
                            {credStatusLabel(c.status, c.is_active, c.demoted)}
                          </span>
                        </div>
                        <div className="models-cred-desc">
                          {credDesc(c, selected.api_format)}
                          {selected.api_format === "workbuddy" && c.credits != null && (
                            <span className="models-credits">积分 {formatCredits(c.credits)}</span>
                          )}
                          {c.last_error && <span className="models-err">{c.last_error}</span>}
                        </div>
                      </div>
                      <div className="models-cred-actions">
                        {/* plan-565-2323 G3：暂缓/冷却中的账号可一键复位（清冷却与错误） */}
                        {(c.demoted || c.status === "cooldown") && c.is_active !== false && (
                          <Tooltip content="清除冷却与错误，恢复为可用">
                            <Button variant="ghost" size="xs" onClick={() => void handleResetCredential(c)}>复位</Button>
                          </Tooltip>
                        )}
                        {selected.api_format === "workbuddy" && (
                          <>
                            <IconButton size="xs" title="刷新积分余额" aria-label="刷新积分余额" icon={<IconRefresh size={12} />} onClick={() => loadCredits(selected, true)} />
                            {/* plan-565-2323 G2：停用账号不参与签到（它不在取用池里，签到只会白耗一次请求） */}
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() => handleCheckin(selected, c.id)}
                              disabled={busy || c.is_active === false}
                            >签到</Button>
                          </>
                        )}
                        <Sw checked={c.is_active} onChange={async (v) => {
                          // plan-565-2323 G2 + plan-20261123-ux-fixes：乐观切换并支持失败回滚，避免等待往返时开关迟滞或回弹
                          const prevActive = c.is_active;
                          setCredentials((prev) => prev.map((row) => (row.id === c.id ? { ...row, is_active: v } : row)));
                          try {
                            await api.updateProviderCredential(c.id, { is_active: v });
                            await loadDetail(selected, true, true);
                            await load();
                          } catch (e) {
                            setCredentials((prev) => prev.map((row) => (row.id === c.id ? { ...row, is_active: prevActive } : row)));
                            notify(String(e));
                          }
                        }} />
                        {!OAUTH_FORMATS.has(selected.api_format) && (
                          <Button variant="ghost" size="xs" onClick={() => { setEditingCred(c); setShowCredForm(true); }}>编辑</Button>
                        )}
                        {selected.api_format === "workbuddy" ? (
                          // 账号行：退出该账号（清其 auth 行并移除该凭据，其他账号不受影响）
                          <Button variant="ghost" size="xs" onClick={() => handleLogout(selected, c)}>退出该账号</Button>
                        ) : (
                          <IconButton
                            size="xs"
                            tone="danger"
                            title="删除凭据"
                            aria-label="删除凭据"
                            icon={<IconX size={12} />}
                            onClick={() => setConfirmDialog({
                              open: true,
                              title: "删除凭据",
                              message: `删除凭据「${c.label || c.id}」？`,
                              danger: true,
                              onConfirm: async () => {
                                closeConfirm();
                                try { await api.deleteProviderCredential(c.id); await loadDetail(selected, true, true); } catch (e) { notify(String(e)); }
                              },
                            })}
                          />
                        )}
                      </div>
                    </div>
                  ))}
                  {credentials.length === 0 && (
                    credentialsError ? (
                      // plan-565-2323 G2：加载失败不能显示成「暂无账号」——那会把一次请求失败
                      // 变成「账号没了」的错觉，用户只会去重新登录。此处只给失败与重试。
                      <div className="navpage-empty">
                        账号列表加载失败，点击刷新重试
                        <div style={{ marginTop: 8 }}>
                          <Button variant="ghost" size="xs" icon={<IconRefresh size={12} />} onClick={() => void loadDetail(selected, true, true)}>
                            刷新
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <div className="navpage-empty">
                        {selected.api_format === "workbuddy"
                          ? "暂无账号，点上方「登录新账号」添加（支持多账号轮转）"
                          : "暂无凭据，点击「添加 Key」新增（或使用账号登录）"}
                      </div>
                    )
                  )}
                </div>
                {selected.api_format === "workbuddy" && (
                  <div className="models-inline-row" style={{ marginTop: 8 }}>
                    <Button
                      variant="primary"
                      size="xs"
                      disabled={busy || (credentials.length > 0 && activeCredentials.length === 0)}
                      onClick={() => handleCheckin(selected)}
                    >
                      {busy ? "签到中…" : "Buddy 加油站 · 签到领取积分"}
                    </Button>
                    {/* 积分余额（多账号合计；停用账号不计入）+ 实时刷新 */}
                    <Tooltip content="workbuddy 积分余额（不含停用账号）">
                      <span className="models-credits-head">
                        积分 {totalCredits != null ? formatCredits(totalCredits) : "--"}
                        <IconButton size="xs" title="刷新积分余额" aria-label="刷新积分余额" icon={<IconRefresh size={12} />} onClick={() => loadCredits(selected, true)} />
                      </span>
                    </Tooltip>
                    <span className="models-hint" style={{ padding: 0 }}>
                      {credentials.length > 0 && activeCredentials.length === 0
                        ? "账号全部停用，启用后才会签到与计入积分"
                        : "打开软件后会自动后台签到，此处可手动补签。"}
                    </span>
                  </div>
                )}
              </div>
              </Collapse>

              {/* 代理配置 */}
              <div className="models-section">
                <div className="models-section-title">代理</div>
                {/* plan-114-450：代理模式用统一分段控件（去掉原生 title，说明写在下方常驻一行） */}
                <Segmented
                  value={selected.proxy_mode || "inherit"}
                  onChange={(v) => patchProvider(selected.id, { proxy_mode: v })}
                  aria-label="代理模式"
                  options={PROXY_MODES.map((m) => ({ value: m.value, label: m.label }))}
                />
                <div className="models-hint" style={{ padding: 0 }}>{PROXY_MODES.find((m) => m.value === (selected.proxy_mode || "inherit"))?.desc}</div>
                <Collapse open={selected.proxy_mode === "custom"}>
                  <div className="models-field" style={{ marginTop: 8 }}>
                    <label>代理地址</label>
                    <Input
                      key={`proxy-${selected.id}`}
                      placeholder="http://127.0.0.1:7897"
                      defaultValue={selected.proxy_url || ""}
                      onBlur={(e) => patchProvider(selected.id, { proxy_url: e.target.value.trim() || null })}
                      aria-label="代理地址"
                    />
                  </div>
                </Collapse>
                <div className="models-inline-row" style={{ marginTop: 8 }}>
                  <Button variant="ghost" size="xs" onClick={() => handleProxyTest(selected)}>测试该配置</Button>
                  {/* 结果槽位常驻（空时只占一行高度），出现结果时不推动下方内容 */}
                  <span className="models-hint models-test-slot" style={{ padding: 0 }} aria-live="polite">{proxyTest || ""}</span>
                </div>
              </div>

              {/* 模型列表 */}
              <div className="models-section">
                <div className="models-section-title">
                  <span>模型 <span className="models-count">{providerModels.length}</span></span>
                  <div className="models-section-head-actions">
                    {providerModels.length > 0 && (
                      <Button
                        variant={batchMode ? "secondary" : "ghost"}
                        size="xs"
                        onClick={toggleBatchMode}
                      >
                        {batchMode ? "退出批量" : "批量管理"}
                      </Button>
                    )}
                    {!isOAuth && <Button variant="secondary" size="xs" icon={<IconRefresh size={12} />} onClick={() => setScanningProvider(selected)}>扫描模型</Button>}
                  </div>
                </div>
                <div className="models-model-list">
                  {/* plan-20261123-ux-fixes：批量管理工具条（收进 Collapse 平滑展开；危险批量删除收进更多 Menu） */}
                  <Collapse open={batchMode && providerModels.length > 0}>
                    <div className="models-batch-bar">
                      <div className="models-batch-bar-row">
                        <Checkbox
                          checked={allVisibleSelected}
                          indeterminate={someVisibleSelected}
                          onChange={toggleSelectAllVisible}
                          label={
                            <span className="models-batch-picked-count">
                              已选 {selectedModelIds.size} / {providerModels.length}
                            </span>
                          }
                          aria-label="全选当前显示模型"
                        />
                        <div className="models-batch-bar-actions">
                          <Button
                            variant="primary"
                            size="xs"
                            disabled={selectedModelIds.size === 0}
                            onClick={() => setShowBatchModal(true)}
                          >
                            批量配置{selectedModelIds.size > 0 ? `（${selectedModelIds.size}）` : ""}
                          </Button>
                          <Menu
                            align="end"
                            entries={batchMoreEntries}
                            trigger={
                              <IconButton
                                size="xs"
                                icon={<IconMoreHorizontal size={14} />}
                                title="更多批量操作"
                                aria-label="更多批量操作"
                              />
                            }
                          />
                        </div>
                      </div>
                      {providerModels.length > 6 && (
                        <Input
                          size="sm"
                          clearable
                          prefix={<IconSearch size={12} />}
                          value={batchQuery}
                          onChange={(e) => setBatchQuery(e.target.value)}
                          placeholder="筛选模型名（可配合全选快速批量勾选，按住 Shift 可连选）…"
                          aria-label="筛选模型"
                        />
                      )}
                    </div>
                  </Collapse>

                  {visibleProviderModels.map((m, idx) => {
                    const picked = batchMode && selectedModelIds.has(m.id);
                    return (
                    <div
                      key={m.id}
                      className={"models-model-item" + (batchMode ? " is-batch" : "") + (picked ? " is-picked" : "")}
                      onClick={batchMode ? (e) => togglePickModel(m.id, idx, e.shiftKey) : undefined}
                    >
                      {batchMode && (
                        <span
                          className="models-model-check"
                          onPointerDown={(e) => { batchShiftRef.current = e.shiftKey; }}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <Checkbox
                            checked={picked}
                            onChange={() => {
                              togglePickModel(m.id, idx, batchShiftRef.current);
                              batchShiftRef.current = false;
                            }}
                            aria-label={`选择 ${m.name}`}
                          />
                        </span>
                      )}
                      <div className="models-model-main">
                        <div className="models-model-name">{m.name}</div>
                        {/* plan-114-450：标签统一为 Tag；没有任何标签时不渲染该行，行高由 min-height 保底（不随有无标签跳变） */}
                        {(m.context_window || m.trae_max_context || m.trae_consumption_rate || m.is_multimodal || (m.reasoning_efforts?.length ?? 0) > 0 || (m.api_format === "trae" && m.trae_available === false)) ? (
                          <div className="models-model-desc">
                            {m.context_window ? <Tag>{m.context_window} tokens</Tag> : null}
                            {m.trae_max_context ? <Tag>max {m.trae_max_context}</Tag> : null}
                            {m.trae_consumption_rate ? <Tag>消耗 ×{m.trae_consumption_rate}</Tag> : null}
                            {m.api_format === "trae" && m.trae_available === false && <Tag>不可用</Tag>}
                            {m.is_multimodal && <Tag>多模态</Tag>}
                            {(m.reasoning_efforts?.length ?? 0) > 0 && <Tag>思考 {m.reasoning_efforts.join(" / ")}</Tag>}
                          </div>
                        ) : null}
                      </div>
                      <div className="models-model-actions" onClick={(e) => { if (batchMode) e.stopPropagation(); }}>
                        {/* plan-114-450：编辑/删除悬停显示（固定槽位只切透明度），开关常驻在最右 */}
                        <span className="ui-row-hover">
                        <IconButton size="xs" title="编辑模型" icon={<IconPencil size={13} />} onClick={() => { setEditingModel(m); setTargetProviderForModel(selected); setShowModelForm(true); }} />
                        <IconButton size="xs" tone="danger" title="删除模型" icon={<IconTrash size={13} />} onClick={() => setConfirmDialog({
                          open: true,
                          title: "删除模型",
                          message: `删除模型「${m.name}」？`,
                          danger: true,
                          onConfirm: async () => {
                            closeConfirm();
                            try { await api.deleteModel(m.id); await loadDetail(selected, true, true); } catch (e) { notify(String(e)); }
                          },
                        })} />
                        </span>
                        <Sw checked={m.is_active} onChange={async (v) => {
                          const prevActive = m.is_active;
                          setProviderModels((prev) => prev.map((row) => (row.id === m.id ? { ...row, is_active: v } : row)));
                          try {
                            await api.updateModel(m.id, { is_active: v });
                            await loadDetail(selected, true, true);
                          } catch (e) {
                            setProviderModels((prev) => prev.map((row) => (row.id === m.id ? { ...row, is_active: prevActive } : row)));
                            notify(String(e));
                          }
                        }} />
                      </div>
                    </div>
                    );
                  })}
                  {batchMode && providerModels.length > 0 && visibleProviderModels.length === 0 && (
                    <Empty size="sm" title="没有匹配的模型" desc="尝试清空筛选关键字" />
                  )}
                  {providerModels.length === 0 && (
                    <Empty size="sm" title="还没有模型" desc={isOAuth ? "先登录账号，再点「同步模型」" : "点「扫描模型」自动获取，或在下方手动添加"} />
                  )}
                  {/* plan-114-450：添加入口是列表的最后一行（通宽、与模型行同高），此前是列表内部左对齐的虚线小按钮，贴边且与行不对齐 */}
                  <button
                    type="button"
                    className="models-add-row"
                    onClick={() => { setTargetProviderForModel(selected); setEditingModel(null); setShowModelForm(true); }}
                  >
                    <span className="models-add-row-ic" aria-hidden><IconPlus size={13} /></span> 添加模型
                  </button>
                </div>
              </div>
            </>
          )}
        </section>
      </div>

      <ProviderFormModal open={showProviderForm} editing={editingProvider} onClose={() => setShowProviderForm(false)} onSaved={load} />
      <ScanModelsModal open={!!scanningProvider} provider={scanningProvider} onClose={() => setScanningProvider(null)} onSaved={async () => { await load(); await loadDetail(selected, true, true); }} />
      <ModelFormModal open={showModelForm} editing={editingModel} targetProvider={targetProviderForModel} onClose={() => { setShowModelForm(false); setTargetProviderForModel(null); }} onSaved={async () => { await load(); await loadDetail(selected, true, true); }} />
      <BatchModelsModal
        open={showBatchModal}
        provider={selected}
        models={selectedBatchModels}
        onClose={() => setShowBatchModal(false)}
        onSaved={(updated) => {
          setProviderModels(updated);
          if (selected) {
            const cached = detailCache.current.get(selected.id);
            if (cached) detailCache.current.set(selected.id, { ...cached, models: updated });
          }
        }}
      />
      <CredentialFormModal open={showCredForm} providerId={selected?.id ?? null} editing={editingCred} onClose={() => { setShowCredForm(false); setEditingCred(null); }} onSaved={async () => { await loadDetail(selected, true, true); await load(); }} />
      <ConfirmDialog
        open={confirmDialog.open}
        title={confirmDialog.title}
        message={confirmDialog.message}
        danger={confirmDialog.danger}
        onCancel={closeConfirm}
        onConfirm={confirmDialog.onConfirm}
      />
    </div>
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
