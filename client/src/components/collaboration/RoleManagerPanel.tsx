/** plan-20261213-collab-v2：协作模式角色注册表管理（内置预置 + 自定义新增/编辑/删除）。 */
import { useEffect, useState } from "react";
import { notify } from "../../store/toast";
import { Badge, Button, Dialog, Input, Section, Switch, Textarea, Tooltip } from "../ui";
import { icon } from "./Common";
import type { CollabRole, RoleColor } from "./model";
import { botApi, useBot } from "./store";

const COLOR_OPTIONS: Array<{ value: RoleColor; label: string }> = [
  { value: "info", label: "海蓝" },
  { value: "accent", label: "主题色" },
  { value: "success", label: "翠绿" },
  { value: "warning", label: "琥珀" },
  { value: "purple", label: "丁香紫" },
  { value: "neutral", label: "中性灰" },
];

export function roleBadgeTone(color?: string): "info" | "accent" | "success" | "warning" | "neutral" {
  if (color === "info" || color === "accent" || color === "success" || color === "warning") return color;
  return "neutral";
}

export function RoleBadge({
  name,
  color,
  size = "xs",
}: {
  name: string;
  color?: string;
  size?: "xs" | "sm";
}) {
  return (
    <Badge
      size={size}
      tone={roleBadgeTone(color)}
      className="co-role-badge"
      data-color={color || "neutral"}
    >
      {name}
    </Badge>
  );
}

/** 可复用的新增 / 编辑角色弹窗（设置页、新建协作页、会话内分工弹窗共用）。 */
export function RoleEditDialog({
  open,
  role,
  onClose,
  onSaved,
}: {
  open: boolean;
  role?: CollabRole | null;
  onClose: () => void;
  onSaved: (saved: CollabRole) => void;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [responsibilities, setResponsibilities] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [color, setColor] = useState<RoleColor>("info");
  const [canPlan, setCanPlan] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setName(role?.name ?? "");
    setDescription(role?.description ?? "");
    setResponsibilities(role?.responsibilities ?? "");
    setSystemPrompt(role?.system_prompt ?? "");
    setColor((role?.color as RoleColor) || "info");
    setCanPlan(Boolean(role?.can_plan));
    setError("");
  }, [open, role]);

  async function submit() {
    if (!name.trim() || saving) return;
    setSaving(true);
    setError("");
    try {
      const saved = role
        ? await botApi.updateRole(role.key, {
            name: name.trim(),
            description: description.trim(),
            responsibilities: responsibilities.trim(),
            system_prompt: systemPrompt.trim(),
            color,
            can_plan: canPlan,
          })
        : await botApi.createRole({
            name: name.trim(),
            description: description.trim(),
            responsibilities: responsibilities.trim(),
            system_prompt: systemPrompt.trim(),
            color,
            can_plan: canPlan,
          });
      notify.success(role ? `已更新角色「${saved.name}」` : `已新增自定义角色「${saved.name}」`);
      onSaved(saved);
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={role ? `编辑角色 · ${role.name}` : "新增自定义角色"}
      subtitle="配置角色职责与执行指引，规划者将依据角色分工自动指派任务步骤"
      width={520}
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" loading={saving} disabled={!name.trim() || saving} onClick={() => void submit()}>
            {role ? "保存修改" : "创建角色"}
          </Button>
        </>
      }
    >
      <div className="co-login-form">
        <div className="ui-field">
          <span className="ui-field-label">角色名称 *</span>
          <Input
            autoFocus
            maxLength={60}
            placeholder="例如：移动端开发 / 安全审计 / 文档撰写 / 数据库架构"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>

        <div className="ui-field">
          <span className="ui-field-label">一句话定位</span>
          <Input
            maxLength={240}
            placeholder="简要说明该角色负责什么工作，方便规划者理解分工"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>

        <div className="ui-field">
          <span className="ui-field-label">核心职责范围</span>
          <Textarea
            rows={2}
            maxLength={1200}
            placeholder="例如：负责 SQL Schema 审查、慢查询优化与数据迁移脚本检查"
            value={responsibilities}
            onChange={(e) => setResponsibilities(e.target.value)}
          />
        </div>

        <div className="ui-field">
          <span className="ui-field-label">角色执行提示词（自动注入对应成员）</span>
          <Textarea
            rows={4}
            maxLength={4000}
            placeholder="例如：你担任安全审计专家，重点排查鉴权绕过、路径穿越与命令注入风险，并给出最小化修复方案。"
            value={systemPrompt}
            onChange={(e) => setSystemPrompt(e.target.value)}
          />
        </div>

        <div className="ui-field">
          <span className="ui-field-label">徽标颜色</span>
          <div className="co-role-colors">
            {COLOR_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={"co-role-color-btn" + (color === opt.value ? " is-selected" : "")}
                onClick={() => setColor(opt.value)}
              >
                <span className="co-role-dot" data-color={opt.value} aria-hidden />
                <span>{opt.label}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="co-row co-between">
          <span className="ui-field-label">允许该角色担任协作规划负责人</span>
          <Switch checked={canPlan} onChange={setCanPlan} />
        </div>

        {error && (
          <div className="co-acct-err" role="alert">
            {error}
          </div>
        )}
      </div>
    </Dialog>
  );
}

export function RoleManagerPanel() {
  const roles = useBot((s) => s.roles);
  const loading = useBot((s) => s.rolesLoading);
  const loadRoles = useBot((s) => s.loadRoles);
  const [editing, setEditing] = useState<CollabRole | null>(null);
  const [creating, setCreating] = useState(false);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);

  useEffect(() => {
    void loadRoles();
  }, [loadRoles]);

  async function remove(role: CollabRole) {
    setDeletingKey(role.key);
    try {
      await botApi.deleteRole(role.key);
      notify.success(`已删除角色「${role.name}」`);
      await loadRoles();
    } catch (e) {
      notify.error(String(e));
    } finally {
      setDeletingKey(null);
    }
  }

  return (
    <div className="co-acct-wrap">
      <Section
        flush
        title="协作角色库"
        desc="配置前端、后端、审查等角色及自定义角色。新建协作或规划编排时，可为不同 Agent 指派对应角色。"
        actions={
          <Button size="sm" variant="primary" icon={icon("plus", 14)} onClick={() => setCreating(true)}>
            新增自定义角色
          </Button>
        }
      >
        {loading && !roles.length ? (
          <div className="co-acct-empty">正在加载角色列表…</div>
        ) : (
          <div className="co-roles-grid">
            {roles.map((role) => (
              <div className="co-role-card" key={role.key}>
                <div className="co-role-card-main">
                  <div className="co-role-card-head">
                    <RoleBadge name={role.name} color={role.color} size="sm" />
                    {role.can_plan && <Badge size="xs" tone="info">可规划</Badge>}
                    {role.is_builtin && <Badge size="xs" tone="neutral">内置</Badge>}
                  </div>
                  {role.description && <div className="co-role-card-desc">{role.description}</div>}
                  {role.responsibilities && (
                    <div className="co-role-card-resp">职责：{role.responsibilities}</div>
                  )}
                </div>
                <div className="co-role-card-ops">
                  <Tooltip content="编辑角色与提示词">
                    <Button
                      size="xs"
                      variant="ghost"
                      iconOnly
                      icon={icon("edit", 13)}
                      aria-label={`编辑角色 ${role.name}`}
                      onClick={() => setEditing(role)}
                    />
                  </Tooltip>
                  {!role.is_builtin && (
                    <Tooltip content="删除自定义角色">
                      <Button
                        size="xs"
                        variant="danger-ghost"
                        iconOnly
                        disabled={deletingKey === role.key}
                        icon={icon("delete", 13)}
                        aria-label={`删除角色 ${role.name}`}
                        onClick={() => void remove(role)}
                      />
                    </Tooltip>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </Section>

      <RoleEditDialog
        open={creating || editing !== null}
        role={editing}
        onClose={() => {
          setCreating(false);
          setEditing(null);
        }}
        onSaved={() => void loadRoles()}
      />
    </div>
  );
}
