/** plan-20261213-collab-v2：协作模式角色注册表管理（内置预置 + 自定义新增/编辑/删除）。 */
import { useEffect, useState, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { ConfirmDialog } from "../ConfirmDialog";
import { legacyRoom } from "../../plugins/RoomRolesBridge";
import { EditorPort } from "../../plugins/RoomRolesCatalog";
import { notify } from "../../store/toast";
import { Badge, Button, Dialog, Input, Section, Switch, Textarea, Tooltip } from "../ui";
import { icon } from "./Common";
import type { CollabRole, RoleColor } from "./model";
import { useBot } from "./store";
import { roleChanges } from "./roleWrites";
import { useLegacyRolePage } from "./LegacyRolePage";
import { ROLE_COLORS, ReviewRoleError } from "../../../../frontend/src/core/roleWrites";

const COLOR_OPTIONS = [...ROLE_COLORS];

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
  onSaved?: (saved: CollabRole) => void;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [responsibilities, setResponsibilities] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [color, setColor] = useState<RoleColor>("info");
  const [canPlan, setCanPlan] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [review, setReview] = useState(false);
  const locked = saving || review;
  const revision=useRef(0);
  const pending=useRef(false);
  useLayoutEffect(()=>{
    revision.current++;
    pending.current=false;
    setSaving(false);
    setReview(false);
    return ()=>{revision.current++;};
  },[open,role?.key]);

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
    if (!open||!name.trim()||locked||pending.current) return;
    const id=revision.current;
    pending.current=true;
    setSaving(true);
    setError("");
    try {
      const saved = await roleChanges.save(role, {
        name, description, responsibilities, system_prompt: systemPrompt, color, can_plan: canPlan,
      });
      if (id !== revision.current) return;
      notify.success(role ? `已更新角色「${saved.name}」` : `已新增自定义角色「${saved.name}」`);
      onSaved?.(saved);
      onClose();
    } catch (e) {
      if (id === revision.current) {
        setReview(e instanceof ReviewRoleError);
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if(id===revision.current){pending.current=false;setSaving(false);}
    }
  }

  return (
    <Dialog
      open={open}
      onClose={() => { if (!pending.current) onClose(); }}
      title={role ? `编辑角色 · ${role.name}` : "新增自定义角色"}
      subtitle="配置角色职责与执行指引，规划者将依据角色分工自动指派任务步骤"
      width={520}
      footer={
        <>
          <Button disabled={saving} onClick={onClose}>{review ? "返回角色列表" : "取消"}</Button>
          {!review && <Button variant="primary" loading={saving} disabled={!name.trim() || saving} onClick={() => void submit()}>
            {role ? "保存修改" : "创建角色"}
          </Button>}
        </>
      }
    >
      {!legacyRoom()?(
        <EditorPort fields={[
          {label:"角色名称",value:name,set:setName,limit:60,hint:"例如：移动端开发 / 文档撰写 / 数据库架构"},
          {label:"一句话定位",value:description,set:setDescription,limit:240,hint:"简要说明角色负责什么工作"},
          {label:"核心职责范围",value:responsibilities,set:setResponsibilities,limit:1200,rows:2,
            hint:"如：整理文档结构、统一术语和校对示例"},
          {label:"角色执行提示词（自动注入对应成员）",value:systemPrompt,set:setSystemPrompt,limit:4000,rows:4,
            hint:"写下该角色处理任务时需要遵循的要求。"},
        ]} colors={COLOR_OPTIONS} color={color} pick={next=>{
          const found=COLOR_OPTIONS.find(item=>item.value===next);
          if(found)setColor(found.value);
        }} plan={canPlan} allow={setCanPlan} error={error} saving={saving} review={review}/>
      ):(
      <div className="co-login-form">
        <div className="ui-field">
          <span className="ui-field-label">角色名称 *</span>
          <Input
            autoFocus
            disabled={saving} readOnly={review}
            maxLength={60}
            placeholder="例如：移动端开发 / 安全审计 / 文档撰写 / 数据库架构"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>

        <div className="ui-field">
          <span className="ui-field-label">一句话定位</span>
          <Input
            disabled={saving} readOnly={review}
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
            disabled={saving} readOnly={review}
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
            disabled={saving} readOnly={review}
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
                disabled={locked}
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
          <Switch checked={canPlan} disabled={locked} onChange={setCanPlan} />
        </div>

        {error && (
          <div className="co-acct-err" role="alert">
            {error}
          </div>
        )}
      </div>
      )}
    </Dialog>
  );
}

export function RoleSyncIssue() {
  const issue = useBot((s) => s.rolesIssue);
  const load = useBot((s) => s.loadRoles);
  if (!issue) return null;
  return (
    <div className="co-acct-err" role="alert">
      {issue} <Button size="xs" variant="subtle" onClick={() => void load()}>重新读取角色</Button>
    </div>
  );
}

export function RoleManagerPanel() {
  const roles = useBot((s) => s.roles);
  const loading = useBot((s) => s.rolesLoading);
  const [requested, setRequested] = useState(false);
  const loadRoles = useBot((s) => s.loadRoles);
  const [editing, setEditing] = useState<CollabRole | null>(null);
  const [creating, setCreating] = useState(false);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);
  const [deletion,requestDeletion]=useState<CollabRole|null>(null);
  const busy=useRef(false);
  const page = useLegacyRolePage(roles);
  const writing=useSyncExternalStore(roleChanges.subscribe,roleChanges.busy,roleChanges.busy);

  useEffect(() => {
    void loadRoles();
    setRequested(true);
  }, [loadRoles]);

  async function remove(role: CollabRole) {
    if(busy.current||role.is_builtin||!roles.some(r=>r.id===role.id&&r.key===role.key&&!r.is_builtin))return;
    busy.current=true;
    setDeletingKey(role.key);
    try {
      await roleChanges.remove(role);
      requestDeletion(null);
      notify.success(`已删除角色「${role.name}」`);
    } catch (e) {
      if (e instanceof ReviewRoleError) requestDeletion(null);
      notify.error(e instanceof Error ? e.message : String(e));
    } finally {
      busy.current=false;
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
          <Button size="sm" variant="primary" icon={icon("plus", 14)} disabled={writing} onClick={() => setCreating(true)}>
            新增自定义角色
          </Button>
        }
      >
        <RoleSyncIssue />
        {!roles.length ? (
          <div className="co-acct-empty" role="status">
            {!requested || loading ? "正在加载角色列表…" : "当前没有可显示的角色。"}
          </div>
        ) : (
          <div className="co-roles-grid co-legacy-roles">
            {page.controls}
            {page.visible.map((role) => (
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
                      disabled={writing}
                      onClick={() => setEditing(role)}
                    />
                  </Tooltip>
                  {!role.is_builtin && (
                    <Tooltip content="删除自定义角色">
                      <Button
                        size="xs"
                        variant="danger-ghost"
                        iconOnly
                        disabled={writing || deletingKey === role.key}
                        icon={icon("delete", 13)}
                        aria-label={`删除角色 ${role.name}`}
                        onClick={() => requestDeletion(role)}
                      />
                    </Tooltip>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </Section>

      <ConfirmDialog open={!!deletion} title="删除自定义角色"
        message={"确认删除「"+(deletion?.name??"")+"」？删除后无法在新的分工中选用该角色。"}
        confirmLabel="确认删除" danger busy={!!deletingKey}
        onCancel={()=>requestDeletion(null)} onConfirm={()=>{if(deletion)void remove(deletion);}}/>
      <RoleEditDialog
        open={creating || editing !== null}
        role={editing}
        onClose={() => {
          setCreating(false);
          setEditing(null);
        }}
      />
    </div>
  );
}
