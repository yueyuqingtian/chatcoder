import { useEffect, useState } from "react";
import { api, type ModelOut, type ProviderOut } from "../../api/client";
import { Modal } from "../Modal";
import { Button, Checkbox, Collapse, Input, Select, Tooltip } from "../ui";
import { Sw } from "./shared";
import { OAUTH_FORMATS } from "../chat/modelGroups";
import { OAUTH_DEFAULT_BASE, PROVIDER_OPTS, REASONING_OPTS, apiFormatOptions, notify, type ScanItem } from "./ModelsPanel.shared";

// ─────────────────────────────────────────────
// 弹窗：供应商编辑
// ─────────────────────────────────────────────
interface ProviderFormProps {
  open: boolean;
  editing: ProviderOut | null;
  onClose(): void;
  onSaved(): void;
  renderFields?(name:string, format:string, options:{value:string;label:string}[],
    rename:(value:string)=>void, changeFormat:(value:string)=>void): React.ReactNode;
}
function ProviderFormModal({ open, editing, onClose, onSaved, renderFields }: ProviderFormProps) {
  const [saving, setSaving] = useState(false);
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
  const rename = (name: string) => setForm((p) => ({ ...p, name }));
  const changeFormat = (v: string) => setForm((p) => ({ ...p, api_format: v, base_url: v === "commandcode" && !p.base_url ? OAUTH_DEFAULT_BASE.commandcode : p.base_url }));
  const handleSave = async () => {
    if (saving || !form.name.trim()) return;
    if (!isOAuthFormat && !form.base_url.trim()) return;
    setSaving(true);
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
    finally { setSaving(false); }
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
          <Button variant="primary" size="sm" onClick={handleSave} loading={saving} disabled={saving || !form.name.trim() || (!isOAuthFormat && !form.base_url.trim())}>{editing ? "保存" : "创建"}</Button>
        </>
      }
    >
      <div className="settings-modal-form" style={{ padding: 18 }}>
        {renderFields ? renderFields(form.name, form.api_format, apiFormatOptions(form.api_format), rename, changeFormat) : <>
          <div className="settings-modal-form-row"><label>供应商名称</label><Input placeholder="如 Ta+3 牛码" value={form.name} onChange={(e) => rename(e.target.value)} /></div>
          <div className="settings-modal-form-row"><label>API 格式</label><Select value={form.api_format} onChange={changeFormat} options={apiFormatOptions(form.api_format)} aria-label="API 格式" /></div>
        </>}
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

export { ModelFormModal, ProviderFormModal, ScanModelsModal };
