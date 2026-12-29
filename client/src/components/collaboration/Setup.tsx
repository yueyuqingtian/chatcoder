import { nativeLaunch, SetupForm, SetupTools, SetupFooter } from "../../plugins/LaunchPort";
import { useEffect, useRef, useState } from "react";
import { useChatStore } from "../../store/chat";
import { openProjectDialog } from "../../store/projectDialog";
import { Badge, Button, Checkbox, Input, Select, Tooltip } from "../ui";
import { action, Avatar, icon } from "./Common";
import { RoomModelChoice } from "../../plugins/RoomModelChoice";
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
import { CreationReview } from "./CreationReview";
import { isAmbiguous, matchesCreation, type CreationCheck } from "./creationCheck";
import { RoleAssignmentEditor } from "./RoleAssignmentEditor";
import { SetupRoute } from "./SetupRoute";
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
  const [pickedMode, setMode] = useState<CollabMode>();
  const mode = pickedMode ?? prefs.defaultMode;
  const [choices, setChoices] = useState<Choice[]>(() => (room ? [] : defaults()));
  const [rolesConfig, setRolesConfig] = useState<RolesConfig>({
    auto_review: true,
    max_rework_rounds: 1,
    role_owners: {},
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [review, setReview] = useState<CreationCheck>();
  // 同一渲染批次内的重复激活也只允许一次写入。回执不明确时仍由核对面板接管。
  const inFlight = useRef(false);
  const formVersion = useRef(0);
  useEffect(() => {
    formVersion.current++;
    return () => { formVersion.current++; };
  }, [projectId, title, choices, mode, rolesConfig]);

  const suggest = useRef(!room && !choices.length);
  const tweaked = useRef(Boolean(choices.length));
  const [showMembers, setShowMembers] = useState(Boolean(room));
  const [showRoles, setShowRoles] = useState(false);
  const [recommended, setRecommended] = useState(false);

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
    if (!room) setShowMembers(true);
    setMode(mode);
    suggest.current = false;
    tweaked.current = true;
    setRecommended(false);
    if (!choice) {
      setRolesConfig((prev) => ({
        ...prev,
        planner_agent: prev.planner_agent === a ? undefined : prev.planner_agent,
        role_owners: Object.fromEntries(Object.entries(prev.role_owners ?? {}).filter(([, owner]) => owner !== a)),
      }));
    }
    setChoices((prev) => {
      if (!choice) return prev.filter((c) => c.agent !== a);
      return prev.some((c) => c.agent === a) ? prev.map((c) => (c.agent === a ? choice : c)) : [...prev, choice];
    });
  };

  const applyPreset = (picked: Agent[], autoRole = false) => {
    const next: Choice[] = [];
    for (const a of picked) {
      const src = sources[a];
      const existing = choices.find((c) => c.agent === a);
      const model = src?.models.find((m) => m.id === existing?.model) ?? src?.models[0];
      if (model) next.push(choiceFor(a, model, existing?.effort));
    }
    if (!next.length) return;
    setChoices(next);
    // A mode recommendation should not retain responsibilities for members it removed.
    if (!autoRole && !tweaked.current) {
      setRolesConfig({ auto_review: true, max_rework_rounds: 1, role_owners: {} });
    }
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

  // Only suggest a visible team for a fresh room. Picking a mode, custom members or roles
  // must win over a later scan; no room, command or turn is sent by this effect.
  const readyKey = readyAgents.join(",");
  const lastSuggested = useRef<CollabMode | undefined>(undefined);
  useEffect(() => {
    if ((!suggest.current && (!recommended || lastSuggested.current === mode)) ||
        tweaked.current || scanning || !readyKey || !agents.every((id) => sources[id])) return;
    suggest.current = false;
    lastSuggested.current = mode;
    applyPreset(mode === "relay" ? readyAgents.slice(0, 2) : readyAgents, mode === "orchestrated");
    setRecommended(true);
  }, [scanning, readyKey, mode, sources, recommended]);

  function chooseMode(next: CollabMode) {
    setMode(next);
    if (!tweaked.current && readyAgents.length && !scanning) {
      suggest.current = false;
      lastSuggested.current = next;
      applyPreset(next === "relay" ? readyAgents.slice(0, 2) : readyAgents, next === "orchestrated");
      setRecommended(true);
    }
  }

  const swap = (i: number, delta: -1 | 1) => {
    const j = i + delta;
    if (j < 0 || j >= choicesNow.length) return;
    const list = choicesNow.slice();
    [list[i], list[j]] = [list[j], list[i]];
    setChoices(list);
    setMode(mode);
    tweaked.current = true;
    setRecommended(false);
  };

  const missing = choices.filter((choice) => !choicesNow.some((item) => item.agent === choice.agent));
  const blocked = !choicesNow.length || busy || !!missing.length || !!review;
  async function submit() {
    if (inFlight.current || blocked || (!room && !projectId)) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    const version = formVersion.current;
    let creating: CreationCheck | undefined;
    try {
      if (room) {
        const saved = await botApi.edit(room.id, { add: choicesNow });
        useBot.getState().patchLocalRoom(saved);
        await reload();
        onClose?.();
      } else {
        const selected = new Set(choicesNow.map((c) => c.agent));
        const owners = Object.entries(rolesConfig.role_owners ?? {}).filter(([, owner]) => owner && selected.has(owner));
        const planner = rolesConfig.planner_agent;
        const roleOwners = Object.fromEntries(owners);
        creating = {
          project: projectId!, title: title.trim(), mode, members: choicesNow, owners: roleOwners,
          seen: new Set(useBot.getState().rooms.map((r) => r.id)),
        };
        const next = await botApi.create(creating.project, choicesNow, creating.title, mode, {
          ...rolesConfig,
          planner_agent: planner && selected.has(planner) ? planner : undefined,
          role_owners: roleOwners,
        });
        if (!matchesCreation(creating, next)) throw new Error("未确认房间。");
        creating.accepted = next.id;
        const refreshed = await reload();
        const current = useBot.getState();
        const known = current.rooms.find((r) => r.id === next.id);
        if (!refreshed || !matchesCreation(creating, known) || current.id !== null || version !== formVersion.current) {
          setReview(creating);
          return;
        }
        go(next.id, next.project);
        try {
          localStorage.setItem(savedKey, JSON.stringify(choicesNow));
        } catch {
          // 偏好存储失败不等于创建失败。
        }
      }
    } catch (e) {
      if (creating && (creating.accepted || isAmbiguous(e))) setReview(creating);
      else setError(e instanceof Error ? e.message : String(e));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const count = choicesNow.length;
  const waiting = !room && (scanning || !available.every((id) => sources[id]));
  const setupList = (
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
                  <RoomModelChoice agent={a} models={source.models} value={model.id}
                    onChange={v => {
                      const picked = source.models.find(m => m.id === v);
                      if (picked) change(a, choiceFor(a, picked, item?.effort));
                    }} />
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
  );
  const quick = (list: Agent[]) => {
    suggest.current = false;
    tweaked.current = true;
    setRecommended(false);
    setMode("relay");
    applyPreset(list);
  };

  return (
    <div className={room ? "co-setup" : "co-setup co-launch"}>
      {!room && (nativeLaunch ? (
        <SetupForm model={{
          mode, choose:chooseMode, busy:scanning, waiting, ready:readyAgents.length, total:available.length,
          scan:()=>void scan(true), project:projectId, items:projects, title, edit:setTitle,
          change:id=>{if(projects.some(p=>p.id===id))go(null,id);},
          create:()=>{useBot.setState({project:null});openProjectDialog();},
        }}/>
      ) : (
        <>
          <div className="co-setup-hero">
            <h1>组建协作团队</h1>
            <div className="co-readiness" role="status" aria-live="polite">
              <span>{waiting ? "正在检测成员…" : readyAgents.length + " / " + available.length + " 可用"}</span>
              <Button size="sm" variant="ghost" onClick={() => scan(true)} disabled={scanning}
                loading={scanning} aria-label="重新扫描" icon={icon("reload", 14)}>重新检测</Button>
            </div>
          </div>
          <div className="co-fields">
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
              <strong>会话名称 <small>可选</small></strong>
              <Input
                maxLength={120}
                value={title}
                aria-label="会话名称"
                placeholder="留空将使用首条任务"
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>
          </div>
          <SetupRoute mode={mode} choose={chooseMode} />
        </>
      ))}
      {room && (
        <div className="co-row co-between co-group">
          <strong>选择要添加的成员</strong>
          <Button size="sm" variant="secondary" onClick={() => scan(true)} disabled={scanning}
            loading={scanning} icon={icon("reload", 14)}>重新扫描</Button>
        </div>
      )}
      {room && setupList}
      <div className="co-order co-row">
        <small>
          {room
            ? "追加成员"
            : choicesNow.length === 1 ? "单人会话"
            : mode === "orchestrated"
              ? "编排团队"
              : mode === "parallel" && choicesNow.length > 1
                ? "并行成员"
                : "接力顺序"}
        </small>
        {!choicesNow.length && <small>从成员列表选择要加入的工具</small>}
        {choicesNow.map(({ agent }, i) => (
          <span className="co-order-chip co-row" key={agent}>
            {i > 0 && icon(mode === "relay" ? "arrowRight" : "plus", 12)}
            <span className="co-order-pill co-row">
              <Avatar agent={agent} size={16} />
              <b>{names[agent]}</b>
              {!room && mode === "orchestrated" && (
                <small>{roles.filter((role) => rolesConfig.role_owners?.[role.key] === agent)
                  .map((role) => role.name).join(" · ") || "待分工"}</small>
              )}
              {!room && mode === "relay" && choicesNow.length > 1 && (
                <small>{i === 0 ? "首发" : i === choicesNow.length - 1 ? "复核" : "接力"}</small>
              )}
              {mode === "relay" && count !== 2 && i > 0 && (
                <Tooltip content="向前移一位">
                  <Button size="xs" iconOnly icon={icon("arrowLeft", 12)} aria-label={names[agent] + " 向前移一位"} onClick={() => swap(i, -1)} />
                </Tooltip>
              )}
              {mode === "relay" && count !== 2 && i < choicesNow.length - 1 && (
                <Tooltip content="向后移一位">
                  <Button size="xs" iconOnly icon={icon("arrowRight", 12)} aria-label={names[agent] + " 向后移一位"} onClick={() => swap(i, 1)} />
                </Tooltip>
              )}
            </span>
          </span>
        ))}
        {mode === "relay" && count === 2 && (
          <Button size="xs" variant="ghost" onClick={() => swap(0, 1)}>对调顺序</Button>
        )}
      </div>

      {!room && (
        <>
          {nativeLaunch ? <SetupTools model={{
            openMembers:showMembers,openRoles:showRoles,count,waiting,recommended,
            members:()=>setShowMembers(!showMembers),roles:()=>setShowRoles(!showRoles),
          }}/> : <div className="co-launch-tools">
            <Button size="sm" variant="ghost" aria-expanded={showMembers || (!waiting && count === 0)}
              disabled={!waiting && count === 0}
              onClick={() => setShowMembers(!showMembers)} icon={icon("team", 15)}>
              {showMembers && count ? "收起成员设置" : "成员与模型"}
            </Button>
            <Button size="sm" variant="ghost" aria-expanded={showRoles} disabled={!count}
              onClick={() => setShowRoles(!showRoles)} icon={icon("cluster", 15)}>
              {showRoles ? "收起分工" : "角色与分工"}
            </Button>
            {!!count && <small>{recommended ? "建议组合，可调整" : "已选 " + count + " 人"}</small>}
          </div>}
          {mode === "orchestrated" && count > 0 && (
            <p className="co-help" role="status">
              {rolesConfig.auto_review ? "已开启审查自动返工" : "审查自动返工已关闭"}，可在「角色与分工」调整。
            </p>
          )}
          {(showMembers || (!waiting && count === 0)) && (
            <section className="co-launch-review" aria-label="成员与模型">
              {!!readyAgents.length && (
                <div className="co-presets" role="group" aria-label="快速组合预设">
                  <Button size="sm" variant="outline" onClick={() => quick(readyAgents.slice(0, 1))}>单聊专注</Button>
                  {readyAgents.length >= 2 && <Button size="sm" variant="outline" onClick={() => quick(readyAgents.slice(0, 2))}>双端接力审查</Button>}
                  {readyAgents.length >= 3 && <Button size="sm" variant="outline" onClick={() => quick(readyAgents)}>全员接力流水线</Button>}
                </div>
              )}
              {setupList}
            </section>
          )}
          {showRoles && count > 0 && (
            <section className="co-launch-review" aria-label="角色与分工">
              <RoleAssignmentEditor agents={choicesNow.map((c) => c.agent)} value={rolesConfig}
                onChange={(next) => { tweaked.current = true; setMode(mode); setRecommended(false); setRolesConfig(next); }} />
            </section>
          )}
          {!!missing.length && !waiting && (
            <div className="co-row co-missing">
              <span role="status">{missing.map(({ agent }) => names[agent]).join("、")} 的原模型不可用，请重选模型或调整成员。</span>
              {!!count && <Button size="sm" variant="outline" onClick={() => {
                for (const { agent } of missing) change(agent);
                setShowMembers(false);
              }}>仅保留可用成员</Button>}
            </div>
          )}
        </>
      )}
      {review && <CreationReview request={review} dismiss={() => setReview(undefined)} />}
      {error && (
        <p className="co-error" role="alert">
          {error}
        </p>
      )}

      {nativeLaunch ? <SetupFooter model={{
        adding:!!room,mode,count,newProject:!projectId&&!room,busy,disabled:blocked,
        open:onSettings,create:()=>openProjectDialog(),submit:()=>void submit(),
      }}/> : <div className="co-row co-between co-submit">
        <div className="co-row">
          {!room && <small>仅创建会话，填写并发送任务后才开始工作。</small>}
          {(room || !count) && <>
          <Button size="sm" variant="ghost" onClick={() => onSettings("collaboration")} icon={icon("cluster", 15)}>
            协作设置
          </Button>
          <Button size="sm" variant="ghost" onClick={() => onSettings("models")} icon={icon("setting", 15)}>
            模型管理
          </Button>
          </>}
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
            disabled={blocked}
            icon={icon(room ? "plus" : "arrowRight")}
            onClick={() => void submit()}
          >
            {room
              ? "添加成员"
              : !count ? "请先选择成员" : choicesNow.length === 1 && mode !== "orchestrated"
                ? "创建单人会话"
                : mode === "orchestrated"
                  ? "创建编排会话"
                  : mode === "parallel"
                    ? "创建并行会话"
                    : "创建接力会话"}
          </Button>
        )}
      </div>}
    </div>
  );
}
