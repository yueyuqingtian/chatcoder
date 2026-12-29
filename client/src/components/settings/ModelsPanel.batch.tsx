import { useEffect, useState } from "react";
import { api, type ModelOut, type ProviderOut } from "../../api/client";
import { Badge, Button, Collapse, Dialog, Field, Input, Segmented, Tag } from "../ui";
import { CONTEXT_PRESETS, REASONING_OPTS, notify, type EffortBatchMode, type TriState } from "./ModelsPanel.shared";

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

export { BatchModelsModal };
