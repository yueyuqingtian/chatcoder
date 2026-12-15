import { useEffect, useState } from "react";
import { useChatStore } from "../../store/chat";
import { openProjectDialog } from "../../store/projectDialog";
import { Badge, Button, Checkbox, Input, Segmented, Select, Tooltip } from "../ui";
import { action, Avatar, icon } from "./Common";
import { collabModelOptions } from "./modelOptions";
import {
  agents,
  agentTagline,
  choiceFor,
  effortLabel,
  names,
  type Agent,
  type Choice,
  type CollabMode,
  type RolesConfig,
  type Room,
} from "./model";
import { RoleAssignmentEditor } from "./RoleAssignmentEditor";
import { RoleBadge } from "./RoleManagerPanel";
import { botApi, useBot } from "./store";

const savedKey = "cc.collaboration.defaults";
function defaults(): Choice[] {
  try {
    const data = JSON.parse(localStorage.getItem(savedKey) ?? "[]");
    if (Array.isArray(data)) return data.filter((x) => x && agents.includes(x.agent));
  } catch {
    /* plan-20261213-5：旧偏好损坏时仍允许重新选择。 */
  }
  return [];
}

type Props = { onSettings: (tab: string) => void; room?: Room; onClose?: () => void };

export function Setup({ onSettings, room, onClose }: Props) {
  const projects = useChatStore((s) => s.projects).filter((p) => !p.archived);
  const current = useChatStore((s) => s.currentProjectId);
  const { sources, scanning, scan, project, go, reload, prefs, roles, loadRoles } = useBot();
  const projectId =
    projects.find((p) => p.id === project)?.id ?? projects.find((p) => p.id === current)?.id ?? projects[0]?.id;
  const [title, setTitle] = useState("");
  const [mode, setMode] = useState<CollabMode>(prefs.defaultMode);
  const [choices, setChoices] = useState<Choice[]>(() => (room ? [] : defaults()));
  const [rolesConfig, setRolesConfig] = useState<RolesConfig>({
    auto_review: true,
    max_rework_rounds: 1,
    role_owners: {},
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setMode(prefs.defaultMode);
  }, [prefs.defaultMode]);

  useEffect(() => {
    if (!roles.length) void loadRoles();
  }, [roles.length, loadRoles]);

  const available = agents.filter((a) => !room?.members.some((m) => m.agent === a));
  const readyAgents = available.filter((a) => Boolean(sources[a]?.models.length));

  const choicesNow = choices
    .filter((c) => available.includes(c.agent))
    .flatMap((c) => {
      const models = sources[c.agent]?.models;
      const model = models?.find((m) => m.id === c.model);
      return model ? [choiceFor(c.agent, model, c.effort)] : [];
    });

  const change = (a: Agent, choice?: Choice) => {
    setError("");
    setChoices((prev) => {
      if (!choice) return prev.filter((c) => c.agent !== a);
      return prev.some((c) => c.agent === a) ? prev.map((c) => (c.agent === a ? choice : c)) : [...prev, choice];
    });
  };

  const applyPreset = (picked: Agent[], nextMode: CollabMode, autoRole = false) => {
    const next: Choice[] = [];
    for (const a of picked) {
      const src = sources[a];
      const existing = choices.find((c) => c.agent === a);
      const model = src?.models.find((m) => m.id === existing?.model) ?? src?.models[0];
      if (model) next.push(choiceFor(a, model, existing?.effort));
    }
    if (!next.length) return;
    setChoices(next);
    setMode(nextMode);
    if (autoRole && next.length >= 2) {
      const ids = next.map((c) => c.agent);
      const planner = ids.includes("antigravity") ? "antigravity" : ids[0];
      const fe = ids.includes("codex") ? "codex" : ids[1] ?? ids[0];
      const rev = ids.length >= 3 ? ids[2] : ids.find((x) => x !== planner) ?? ids[0];
      setRolesConfig({
        planner_agent: planner,
        role_owners: { planner, backend: planner, frontend: fe, reviewer: rev },
        auto_review: true,
        max_rework_rounds: 1,
      });
    }
    setError("");
  };

  const swap = (i: number, delta: -1 | 1) => {
    const j = i + delta;
    if (j < 0 || j >= choicesNow.length) return;
    const list = choicesNow.slice();
    [list[i], list[j]] = [list[j], list[i]];
    setChoices(list);
  };

  async function submit() {
    if (!choicesNow.length || busy || (!room && !projectId)) return;
    setBusy(true);
    setError("");
    try {
      if (room) {
        await botApi.edit(room.id, { add: choicesNow });
        await reload();
        onClose?.();
      } else {
        const next = await botApi.create(projectId!, choicesNow, title.trim(), mode, rolesConfig);
        await reload();
        go(next.id, next.project);
        localStorage.setItem(savedKey, JSON.stringify(choicesNow));
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="co-setup">
      {!room && (
        <>
          <div className="co-setup-hero">
            <h1>新建协作会话</h1>
            <p>组合 Codex、Antigravity 与 ChatCoder，在同一项目目录中单聊、接力开发或并行对照方案。</p>
          </div>

          {readyAgents.length > 0 && (
            <div className="co-presets" role="group" aria-label="快速组合预设">
              <Button size="sm" variant="outline" onClick={() => applyPreset(readyAgents.slice(0, 1), "relay")}>
                {icon("message", 14)} 单聊专注
              </Button>
              {readyAgents.length >= 2 && (
                <Button size="sm" variant="outline" onClick={() => applyPreset(readyAgents, "orchestrated", true)}>
                  {icon("cluster", 14)} 规划 + 角色分工
                </Button>
              )}
              {readyAgents.length >= 2 && (
                <Button size="sm" variant="outline" onClick={() => applyPreset(readyAgents.slice(0, 2), "relay")}>
                  {icon("arrowRight", 14)} 双端接力审查
                </Button>
              )}
              {readyAgents.length >= 2 && (
                <Button size="sm" variant="outline" onClick={() => applyPreset(readyAgents, "parallel")}>
                  {icon("tabs", 14)} 并行方案对照
                </Button>
              )}
              {readyAgents.length === 3 && (
                <Button size="sm" variant="outline" onClick={() => applyPreset(readyAgents, "relay")}>
                  {icon("team", 14)} 全员接力流水线
                </Button>
              )}
            </div>
          )}

          <div className="co-fields co-fields-3">
            <div>
              <strong>项目目录</strong>
              <div className="co-row">
                <Select
                  aria-label="项目"
                  value={String(projectId ?? "")}
                  onChange={(v) => go(null, Number(v))}
                  placeholder="选择项目"
                  options={projects.map((p) => ({ value: String(p.id), label: p.name }))}
                />
                {action("新建项目", icon("folderAdd"), () => {
                  useBot.setState({ project: null });
                  openProjectDialog();
                })}
              </div>
            </div>
            <div>
              <strong>会话名称</strong>
              <Input
                maxLength={120}
                value={title}
                aria-label="会话名称"
                placeholder="留空将使用首条任务"
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>
            <div>
              <strong>协作方式</strong>
              <Segmented<CollabMode>
                block
                aria-label="协作方式"
                value={mode}
                onChange={setMode}
                options={[
                  { value: "orchestrated", label: "规划编排" },
                  { value: "relay", label: "顺序接力" },
                  { value: "parallel", label: "并行对照" },
                ]}
              />
            </div>
          </div>
        </>
      )}

      <div className="co-row co-between co-group">
        <div className="co-row">
          <strong>选择成员</strong>
          <small>会话内随时可切换模型与思考深度</small>
        </div>
        <Button size="sm" variant="secondary" onClick={() => scan(true)} disabled={scanning} loading={scanning} icon={icon("reload", 14)}>
          {scanning ? "正在检测" : "重新扫描"}
        </Button>
      </div>

      <div className="co-sources mo-stagger">
        {available.map((a) => {
          const source = sources[a];
          const item = choicesNow.find((c) => c.agent === a);
          const model = source?.models.find((m) => m.id === item?.model) ?? source?.models[0];
          return (
            <div className="co-source" key={a} data-selected={!!item}>
              <div className="co-source-main">
                <Checkbox
                  checked={!!item}
                  disabled={!model}
                  aria-label={"选择 " + names[a]}
                  onChange={(v) => change(a, v && model ? choiceFor(a, model) : undefined)}
                  label={
                    <span className="co-row">
                      <Avatar agent={a} size={32} />
                      <span className="co-source-meta">
                        <span className="co-row">
                          <b>{names[a]}</b>
                          <Badge size="xs" tone={!source ? "neutral" : model ? "success" : "warning"}>
                            {!source ? "检测中" : model ? `${source.models.length} 个模型` : "未就绪"}
                          </Badge>
                          {!room &&
                            roles
                              .filter((r) => rolesConfig.role_owners?.[r.key] === a)
                              .map((r) => <RoleBadge key={r.key} name={r.name} color={r.color} />)}
                        </span>
                        <Tooltip content={source?.path || agentTagline[a]}>
                          <small className="co-clip">{agentTagline[a]}</small>
                        </Tooltip>
                      </span>
                    </span>
                  }
                />
              </div>
              {model && source ? (
                <div className="co-options">
                  <Select
                    aria-label={names[a] + " 模型"}
                    value={model.id}
                    onChange={(v) => {
                      const picked = source.models.find((m) => m.id === v)!;
                      change(a, choiceFor(a, picked, item?.effort));
                    }}
                    options={collabModelOptions(a, source.models)}
                  />
                  <Tooltip content="思考深度">
                    <span>
                      <Select
                        aria-label={names[a] + " 思考深度"}
                        value={item?.effort || model.default || ""}
                        disabled={!model.efforts.length}
                        options={
                          model.efforts.length
                            ? model.efforts.map((v) => ({ value: v, label: effortLabel(v) }))
                            : [{ value: "", label: "默认" }]
                        }
                        onChange={(v) => change(a, choiceFor(a, model, v))}
                      />
                    </span>
                  </Tooltip>
                </div>
              ) : (
                <div className="co-row co-between co-source-err">
                  <small>{source?.error || (!source ? "正在读取模型与思考档位…" : a === "chatcoder" ? "请先添加可用模型" : "未发现可用模型，请检查路径与登录状态")}</small>
                  {a === "chatcoder" ? (
                    <Button size="sm" variant="outline" onClick={() => onSettings("models")}>
                      模型管理
                    </Button>
                  ) : (
                    <Button size="sm" variant="outline" onClick={() => onSettings("collaboration")}>
                      路径设置
                    </Button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {!room && choicesNow.length > 0 && (
        <RoleAssignmentEditor
          agents={choicesNow.map((c) => c.agent)}
          value={rolesConfig}
          onChange={setRolesConfig}
        />
      )}

      <div className="co-order co-row">
        <small>
          {room
            ? "追加成员"
            : mode === "orchestrated"
              ? "编排团队"
              : mode === "parallel" && choicesNow.length > 1
                ? "并行成员"
                : "接力顺序"}
        </small>
        {!choicesNow.length && <small>勾选上方软件或选择模型即可加入</small>}
        {choicesNow.map(({ agent }, i) => (
          <span className="co-order-chip co-row" key={agent}>
            {i > 0 && icon(mode === "parallel" ? "plus" : "arrowRight", 12)}
            <span className="co-order-pill co-row">
              <Avatar agent={agent} size={16} />
              <b>{names[agent]}</b>
              {!room && mode === "relay" && choicesNow.length > 1 && (
                <small>{i === 0 ? "首发" : i === choicesNow.length - 1 ? "复核" : "接力"}</small>
              )}
              {mode === "relay" && i > 0 && (
                <Tooltip content="向前移一位">
                  <Button size="xs" iconOnly icon={icon("arrowLeft", 12)} aria-label="向前移一位" onClick={() => swap(i, -1)} />
                </Tooltip>
              )}
              {mode === "relay" && i < choicesNow.length - 1 && (
                <Tooltip content="向后移一位">
                  <Button size="xs" iconOnly icon={icon("arrowRight", 12)} aria-label="向后移一位" onClick={() => swap(i, 1)} />
                </Tooltip>
              )}
            </span>
          </span>
        ))}
      </div>

      <p className="co-help">
        {mode === "orchestrated"
          ? "规划编排由规划负责人结合各成员角色（前端/后端/审查/自定义）拆解步骤并指派执行（可给自己分配任务），独立步骤自动并行、依赖步骤有序交接。"
          : mode === "parallel" && choicesNow.length > 1
            ? "并行对照会同时将任务发给所有成员独立作答，适合方案比选与多视角审计；发送前可随时切换模式。"
            : "顺序接力会依次将上游结果与改动摘要交接给下一位，末位负责最终核对；各成员保留独立原生上下文。"}
      </p>

      {error && (
        <p className="co-error" role="alert">
          {error}
        </p>
      )}

      <div className="co-row co-between co-submit">
        <div className="co-row">
          <Button size="sm" variant="ghost" onClick={() => onSettings("collaboration")} icon={icon("cluster", 15)}>
            协作设置
          </Button>
          <Button size="sm" variant="ghost" onClick={() => onSettings("models")} icon={icon("setting", 15)}>
            模型管理
          </Button>
        </div>
        {!projectId && !room ? (
          <Button variant="primary" size="lg" onClick={() => openProjectDialog()}>
            新建项目
          </Button>
        ) : (
          <Button
            size="lg"
            variant="primary"
            loading={busy}
            disabled={!choicesNow.length || busy || (choices.length > choicesNow.length && scanning)}
            icon={icon(room ? "plus" : "arrowRight")}
            onClick={() => void submit()}
          >
            {room
              ? "添加成员"
              : choicesNow.length === 1 && mode !== "orchestrated"
                ? "开始单聊"
                : mode === "orchestrated"
                  ? "创建规划编排会话"
                  : mode === "parallel"
                    ? "创建并行会话"
                    : "创建接力会话"}
          </Button>
        )}
      </div>
    </div>
  );
}
