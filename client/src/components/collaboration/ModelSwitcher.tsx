/** plan-20261213-collab-overhaul：会话内实时切换成员模型与思考深度（支持单成员直选与全员面板）。 */
import { useRef, useState } from "react";
import { IconChevronDown } from "../icons";
import { Badge, Button, Floating, Select, StepSlider, Tooltip } from "../ui";
import { Avatar, AvatarStack, icon } from "./Common";
import { choiceFor, effortLabel, names, type Agent, type Member, type Room } from "./model";
import { collabModelOptions } from "./modelOptions";
import { botApi, useBot } from "./store";

type SwitcherProps = {
  room: Room;
  disabled?: boolean;
  /** 仅聚焦某一位成员；不传时若房间仅 1 人则直显该成员，否则展开全员配置。 */
  focusAgent?: Agent | null;
  onSettings: (tab: string) => void;
  onError?: (msg: string) => void;
  /** 可选自定义触发器；不传时渲染输入框工具栏胶囊。 */
  compactLabel?: boolean;
};

export function ModelSwitcher({ room, disabled = false, focusAgent = null, onSettings, onError, compactLabel = false }: SwitcherProps) {
  const [open, setOpen] = useState(false);
  const [selectOpen, setSelectOpen] = useState(false);
  const selectContentRef = useRef<HTMLDivElement>(null);
  const [savingAgent, setSavingAgent] = useState<Agent | null>(null);
  const sources = useBot((s) => s.sources);
  const scanning = useBot((s) => s.scanning);
  const scan = useBot((s) => s.scan);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const visibleMembers = focusAgent
    ? room.members.filter((m) => m.agent === focusAgent)
    : room.members;
  const primary = visibleMembers.length === 1 ? visibleMembers[0] : null;

  async function applyMember(member: Member, nextModelId: string, nextEffort: string) {
    const src = sources[member.agent];
    const modelObj = src?.models.find((m) => m.id === nextModelId);
    if (!modelObj) return;
    const choice = choiceFor(member.agent, modelObj, nextEffort);
    setSavingAgent(member.agent);
    try {
      const updated = await botApi.edit(room.id, { update: [choice] });
      useBot.getState().patchLocalRoom(updated);
      onError?.("");
    } catch (e) {
      onError?.(String(e));
    } finally {
      setSavingAgent(null);
    }
  }

  async function resetContext(agent: Agent) {
    setSavingAgent(agent);
    try {
      const updated = await botApi.edit(room.id, { reset_contexts: [agent] });
      useBot.getState().patchLocalRoom(updated);
      onError?.("");
    } catch (e) {
      onError?.(String(e));
    } finally {
      setSavingAgent(null);
    }
  }

  const triggerTip = disabled
    ? "本轮执行中，完成后可切换模型"
    : primary
      ? `${names[primary.agent]} · ${primary.name}（${effortLabel(primary.effort)}），点击切换模型与思考深度`
      : `切换本会话 ${room.members.length} 位成员的模型与思考深度`;

  return (
    <div className="co-ms-anchor">
      <Tooltip content={triggerTip} side="top" disabled={open}>
        <Button
          ref={triggerRef}
          type="button"
          size={compactLabel ? "xs" : "sm"}
          variant="ghost"
          disabled={disabled}
          aria-label={triggerTip}
          aria-expanded={open}
          aria-haspopup="dialog"
          className={"co-ms-trigger" + (open ? " is-open" : "")}
          onClick={() => {
            if (!open && Object.keys(sources).length < room.members.length) scan(false);
            setOpen((v) => !v);
          }}
        >
          {primary ? (
            <>
              <Avatar agent={primary.agent} size={compactLabel ? 14 : 16} />
              <span className="co-ms-name co-clip">{primary.name}</span>
              {primary.effort && <span className="co-ms-effort">{effortLabel(primary.effort)}</span>}
            </>
          ) : (
            <>
              <AvatarStack members={visibleMembers} size={compactLabel ? 14 : 16} />
              <span className="co-ms-name co-clip">模型 · {visibleMembers.length}</span>
            </>
          )}
          <IconChevronDown size={12} />
        </Button>
      </Tooltip>

      <Floating
        open={open}
        anchorRef={triggerRef}
        onClose={() => { setSelectOpen(false); setOpen(false); }}
        ignoreRefs={[selectContentRef]}
        closeOnEscape={!selectOpen}
        side="top"
        align="end"
        gap={6}
        aria-label="切换会话模型与思考深度"
      >
        <div className="co-ms-pop">
          <div className="co-row co-between co-ms-head">
            <b>{primary ? `${names[primary.agent]} 模型与深度` : "会话内模型切换"}</b>
            <div className="co-row co-ms-head-actions">
              <Tooltip content="重新扫描可用模型">
                <Button
                  size="xs"
                  iconOnly
                  icon={icon("reload", 13)}
                  loading={scanning}
                  disabled={scanning}
                  aria-label="重新扫描"
                  onClick={() => scan(true)}
                />
              </Tooltip>
              <Tooltip content="协作设置">
                <Button
                  size="xs"
                  iconOnly
                  icon={icon("setting", 13)}
                  aria-label="协作设置"
                  onClick={() => {
                    setOpen(false);
                    onSettings("collaboration");
                  }}
                />
              </Tooltip>
            </div>
          </div>

          <div className="co-ms-list">
            {visibleMembers.map((m) => {
              const src = sources[m.agent];
              const models = src?.models ?? [];
              const activeModel = models.find((item) => item.id === m.model);
              const efforts = activeModel?.efforts ?? [];
              const effortIdx = efforts.indexOf(m.effort);
              const sliderIdx = effortIdx >= 0 ? effortIdx : Math.max(0, efforts.length - 1);
              const hasCtx = Boolean(room.contexts?.[m.agent]);
              const busy = savingAgent === m.agent;

              return (
                <div className="co-ms-card" key={m.agent}>
                  <div className="co-row co-between">
                    <span className="co-row">
                      <Avatar agent={m.agent} size={20} />
                      <b>{names[m.agent]}</b>
                      {hasCtx && (
                        <Badge size="xs" tone="info">
                          已续接
                        </Badge>
                      )}
                    </span>
                    {hasCtx && (
                      <Tooltip content="清空该成员原生上下文，下一轮重新开始">
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={busy || disabled}
                          onClick={() => void resetContext(m.agent)}
                        >
                          重置上下文
                        </Button>
                      </Tooltip>
                    )}
                  </div>

                  {models.length > 0 ? (
                    <>
                      <Select
                        aria-label={names[m.agent] + " 模型"}
                        value={m.model}
                        disabled={busy || disabled}
                        options={collabModelOptions(m.agent, models)}
                        onOpenChange={setSelectOpen}
                        contentRef={selectContentRef}
                        onChange={(nextId) => {
                          const picked = models.find((item) => item.id === nextId);
                          if (picked) void applyMember(m, picked.id, m.effort);
                        }}
                      />
                      {efforts.length > 0 && (
                        <div className="co-ms-effort-box">
                          <div className="co-row co-between">
                            <small>思考深度</small>
                            <small className="co-ms-effort-val">{effortLabel(efforts[sliderIdx] ?? m.effort)}</small>
                          </div>
                          <StepSlider
                            steps={efforts.map((e) => ({ key: e, label: effortLabel(e) }))}
                            index={sliderIdx}
                            disabled={efforts.length <= 1 || busy || disabled}
                            showLabels={false}
                            flowAtMax
                            aria-label={names[m.agent] + " 思考深度"}
                            onIndexChange={(idx) => {
                              const nextEffort = efforts[idx];
                              if (nextEffort && nextEffort !== m.effort) {
                                void applyMember(m, m.model, nextEffort);
                              }
                            }}
                          />
                        </div>
                      )}
                    </>
                  ) : (
                    <small className="co-ms-hint">
                      {src?.error || (scanning ? "正在扫描可用模型…" : "暂未读取到模型列表，请点击右上角重新扫描")}
                    </small>
                  )}
                </div>
              );
            })}
          </div>
          <div className="co-ms-foot">
            <small>切换模型后保留原有对话上下文，下一轮立即生效。</small>
          </div>
        </div>
      </Floating>
    </div>
  );
}
