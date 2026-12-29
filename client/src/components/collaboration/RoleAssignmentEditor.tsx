/** plan-20261213-collab-v2：新建会话与会话内共用的多 Agent 角色分工配置矩阵。 */
import { legacyRoom } from "../../plugins/RoomRolesBridge";
import { AssignmentPort } from "../../plugins/RoomRolesCatalog";
import { useEffect, useState } from "react";
import { Button, Select, Switch, Tooltip } from "../ui";
import { Avatar, icon } from "./Common";
import { names, type Agent, type CollabRole, type RolesConfig } from "./model";
import { RoleBadge, RoleEditDialog, RoleSyncIssue } from "./RoleManagerPanel";
import { useBot } from "./store";

type Props = {
  /** 当前参与的成员 agent 列表 */
  agents: Agent[];
  value: RolesConfig;
  onChange: (next: RolesConfig) => void;
  /** 紧凑模式（用于会话内设置弹窗） */
  compact?: boolean;
};

export function RoleAssignmentEditor({ agents: activeAgents, value, onChange, compact = false }: Props) {
  const roles = useBot((s) => s.roles);
  const loadRoles = useBot((s) => s.loadRoles);
  const [addOpen, setAddOpen] = useState(false);

  useEffect(() => {
    if (!roles.length) void loadRoles();
  }, [roles.length, loadRoles]);

  const roleOwners: Record<string, Agent | undefined> = { ...(value.role_owners ?? {}) };
  const plannerAgent: Agent | "" =
    value.planner_agent && activeAgents.includes(value.planner_agent)
      ? value.planner_agent
      : (roleOwners.planner && activeAgents.includes(roleOwners.planner)
          ? roleOwners.planner
          : activeAgents[0] ?? "");

  if (plannerAgent && roles.some(role => role.key === "planner")) roleOwners.planner = plannerAgent;

  function setPlanner(nextPlanner: Agent) {
    const nextOwners = { ...roleOwners };
    nextOwners.planner = nextPlanner;
    onChange({
      ...value,
      planner_agent: nextPlanner,
      role_owners: nextOwners as Partial<Record<string, Agent>>,
    });
  }

  function setOwner(roleKey: string, owner: Agent | "") {
    if (roleKey === "planner" && !owner) return;
    const nextOwners = { ...roleOwners };
    if (!owner) {
      delete nextOwners[roleKey];
    } else {
      nextOwners[roleKey] = owner;
    }
    const nextPlanner =
      roleKey === "planner" && owner ? owner : plannerAgent;
    onChange({
      ...value,
      planner_agent: nextPlanner,
      role_owners: nextOwners as Partial<Record<string, Agent>>,
    });
  }

  function autoAssignDefaults() {
    if (!activeAgents.length) return;
    // 推荐仅重排内置分工，不能一并撤掉用户已经选过的自定义负责人。
    const nextOwners: Partial<Record<string, Agent>> = { ...roleOwners };
    const first = activeAgents[0];
    const second = activeAgents[1] ?? first;
    const third = activeAgents[2] ?? second;
    nextOwners.planner = activeAgents.includes("antigravity") ? "antigravity" : first;
    nextOwners.backend = activeAgents.includes("antigravity") ? "antigravity" : first;
    nextOwners.frontend = activeAgents.includes("codex") ? "codex" : second;
    nextOwners.reviewer =
      activeAgents.length >= 3
        ? third
        : activeAgents.find((a) => a !== nextOwners.planner) ?? first;
    onChange({
      ...value,
      planner_agent: nextOwners.planner,
      role_owners: nextOwners,
      auto_review: value.auto_review ?? true,
      max_rework_rounds: value.max_rework_rounds ?? 1,
    });
  }

  if (!activeAgents.length) return null;

  return (
    <div className={compact ? "co-acct-wrap" : "co-assign-card"}>
      <RoleSyncIssue />
      {!legacyRoom()?(
        <AssignmentPort agents={activeAgents} planner={plannerAgent} roles={roles} owners={roleOwners}
          autoReview={value.auto_review??true} recommend={autoAssignDefaults}
          create={()=>setAddOpen(true)} lead={setPlanner} assign={setOwner}
          review={checked=>onChange({...value,auto_review:checked})}/>
      ):<>
      <div className="co-assign-head">
        <div className="co-assign-head-meta">
          <strong>分配角色</strong>
          <small>一人可兼任多项。选择名字即可更换负责人。</small>
        </div>
        <div className="co-acct-toolbar-ops">
          {activeAgents.length >= 2 && (
            <Button size="xs" variant="ghost" icon={icon("highlight", 12)} onClick={autoAssignDefaults}>
              推荐分工
            </Button>
          )}
          <Button size="xs" variant="outline" icon={icon("plus", 12)} onClick={() => setAddOpen(true)}>
            新增自定义角色
          </Button>
        </div>
      </div>

      <div className="co-assign-controls">
        <div className="co-assign-planner">
          <span>规划负责人</span>
          <Select
            aria-label="规划负责人"
            value={plannerAgent}
            onChange={(v) => setPlanner(v as Agent)}
            options={activeAgents.map((a) => ({ value: a, label: names[a] }))}
          />
        </div>
        <div className="co-row" style={{ gap: 8 }}>
          <Tooltip content="开启后，若代码审查角色指出阻断问题，系统会自动派发对应负责角色返工修复并复审">
            <span style={{ fontSize: "var(--fs-xs)", color: "var(--text-2)" }}>审查自动返工</span>
          </Tooltip>
          <Switch
            aria-label="审查自动返工"
            checked={value.auto_review ?? true}
            onChange={(checked) => onChange({ ...value, auto_review: checked })}
          />
        </div>
      </div>

      <div className="co-assign-rows">
        {roles.map((role: CollabRole) => {
          const currentOwner = roleOwners[role.key] && activeAgents.includes(roleOwners[role.key]!)
            ? roleOwners[role.key]!
            : "";
          return (
            <div className="co-assign-row" key={role.key}>
              <div className="co-assign-role-info">
                <RoleBadge name={role.name} color={role.color} size="xs" />
                <Tooltip content={role.responsibilities || role.description || role.name}>
                  <small>{role.description || role.responsibilities}</small>
                </Tooltip>
              </div>
              <div className="co-assign-owners" role="group" aria-label={`${role.name} 负责人`}>
                {role.key !== "planner" && <Button
                  type="button"
                  size="xs"
                  variant={currentOwner === "" ? "subtle" : "ghost"}
                  aria-pressed={currentOwner === ""}
                  onClick={() => setOwner(role.key, "")}
                >
                  不指定
                </Button>}
                {activeAgents.map((agent) => {
                  const selected = currentOwner === agent;
                  return (
                    <Button
                      type="button"
                      key={agent}
                      size="xs"
                      variant={selected ? "subtle" : "ghost"}
                      aria-pressed={selected}
                      aria-label={names[agent]}
                      onClick={() => setOwner(role.key, selected && role.key !== "planner" ? "" : agent)}
                    >
                      <Avatar agent={agent} size={14} />
                      <span>{names[agent]}</span>
                    </Button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      </>}
      <RoleEditDialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onSaved={(created) => {
          if (activeAgents[0]) {
            setOwner(created.key, activeAgents[0]);
          }
        }}
      />
    </div>
  );
}
