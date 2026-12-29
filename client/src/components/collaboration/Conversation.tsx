import { JumpDots } from "../chat/JumpDots";
import { ContentWidthResizer } from "../chat/ContentWidthResizer";
import { motionDisabled } from "../ui/usePresence";
import { IconArrowDown, IconChevronDown, IconChevronUp, IconPanelRight } from "../icons";
import { ResizeHandle } from "../ResizeHandle";
import { Badge, Button, Collapse, Dialog, Input, MarkdownResourceContext, Menu, Tooltip } from "../ui";
import { action, Avatar, AvatarStack, icon } from "./Common";
import { Composer } from "./Composer";
import { effortLabel, modeLabel, names, statusLabel, titleOf, type AccountProvider, type Member } from "./model";
import { quotaTone } from "./AccountQuotaPanel";
import { AccountSwitchResumeDialog } from "./AccountSwitchResumeDialog";
import { ModelSwitcher } from "./ModelSwitcher";
import { RoleAssignmentEditor } from "./RoleAssignmentEditor";
import { RoleBadge } from "./RoleManagerPanel";
import { RoomToolCard } from "./RoomToolCard";
import { RoundView } from "./Progress";
import { Setup } from "./Setup";
import { botApi, useBot } from "./store";
import { STARTERS, type Props } from "./Conversation.shared";
import { useConversationActions } from "./Conversation.Actions";

export function Conversation(viewProps: Props) {
  const fromActions = useConversationActions(viewProps);
  const {
    assign, handleModeChange, send, flushQueued, removeQueued, editQueued, assignRow, retryRow, forwardRow,
    locateRow, openRowFile, markdownHost, exportMarkdown, resetContexts, handleSlash, solo, workbenchNode, keepFiles,
  } = fromActions;
  const {
    room, onSettings, id, members, roomMenu, dialogs, project, draft, setDraft, mode, rows, queue, last, ready,
    issue, more, earlier, wsLive, syncLatest, append, error, setError, submitting, add, setAdd, member, inspect,
    setWbTab, expanded, setExpanded, width, setWidth, narrow, details, setDetails, searchOpen, setSearchOpen,
    searchQuery, setSearchQuery, setSearchIndex, searchInput, confirmReset, setConfirmReset, resetting,
    showToBottom, switchModal, setSwitchModal, rolesOpen, setRolesOpen, rolesDraft, setRolesDraft, savingRoles, rolesIssue,
    accounts, roles, host, side, flow, prompt, content, main, shifting, onCardFormChange, fit, sticky, panel,
    single, running, latestByAgent, searching, visibleRows, measureList, historyButton, listStart, releaseSignal,
    setReleaseSignal, setLocation, pendingIndex, loadingDot, setLoadingDot, virtualizer, virtualRows, activeIndex,
    dots, position, hit, stepSearch, closeSearch, loadEarlier, locate, openRolesEditor, saveRolesConfig,
  } = fromActions.fromTimeline;

  return (
    <>
      <header className="co-head">
        <div className="co-head-title">
          <Tooltip content={titleOf(room)}>
            <b className="co-clip">{titleOf(room)}</b>
          </Tooltip>
          {project && <span className="co-head-project co-clip">{project.name}</span>}
          {!single && (
            <Badge size="xs" tone={mode === "orchestrated" ? "accent" : mode === "parallel" ? "info" : "neutral"} className="co-head-mode">
              {mode === "orchestrated" ? "规划编排" : mode === "parallel" ? "并行" : "接力"}
            </Badge>
          )}
          {roomMenu(room, project, [
            { label: "角色与分工配置", icon: icon("team", 14), onSelect: openRolesEditor },
            { label: "搜索消息 (Ctrl+F)", icon: icon("search", 14), onSelect: () => setSearchOpen(true) },
            { label: "导出协作记录", icon: icon("download", 14), disabled: !rows.length, onSelect: exportMarkdown },
            { label: "协作设置", icon: icon("setting", 14), onSelect: () => onSettings("collaboration"), divider: true },
          ])}
        </div>
        <span className="co-grow" />
        <div className="co-row co-head-actions">
          {!wsLive && <Tooltip content="实时通道正在重连，已切换到轮询">
            <span className="co-spin" role="status" aria-label="实时通道正在重连">{icon("loading", 13)}</span>
          </Tooltip>}
          {members
            .filter((m): m is Member & { agent: AccountProvider } => m.agent === "codex" || m.agent === "antigravity")
            .map((m) => {
              const activeAcct = accounts.find((a) => a.provider === m.agent && a.is_active);
              const pct = activeAcct?.min_remaining_pct;
              const tone = quotaTone(pct);
              const tip = activeAcct
                ? `${names[m.agent]} 当前账号：${activeAcct.label}${pct != null ? ` · 最低剩余额度 ${pct}%` : ""}，点击查看多账号额度或一键切号续接`
                : `查看 ${names[m.agent]} 账号额度或登录多账号`;
              return (
                <Tooltip key={"q-" + m.agent} content={tip}>
                  <Button
                    size="xs"
                    variant={tone === "danger" ? "subtle" : "ghost"}
                    className="co-quota-pill"
                    data-tone={tone}
                    aria-label={tip}
                    onClick={() => setSwitchModal({ agent: m.agent, roundId: last?.id })}
                  >
                    <Avatar agent={m.agent} size={14} />
                    <span>{pct != null ? `${pct}%` : "额度"}</span>
                  </Button>
                </Tooltip>
              );
            })}
          <Menu className="co-member-menu" trigger={
            <Button size="sm" className="co-head-members" aria-label={"展开协作成员：" + members.map((m) => names[m.agent]).join("、")}>
              <AvatarStack members={members} size={19} />
              <IconChevronDown size={12} />
            </Button>
          } entries={[
            { label: <span className="co-menu-caption">
              <b>{titleOf(room)}</b>
              <span>{project ? project.name + " · " : ""}{single && mode !== "orchestrated" ? "单独会话" : modeLabel[mode]}</span>
            </span>, groupLabel: true },
            ...members.map((m) => ({
              icon: <Avatar agent={m.agent} size={21} />,
              label: <span className="co-head-member-info">
                <b>{names[m.agent]}{latestByAgent[m.agent]?.state === "running" ? " · 执行中" : ""}</b>
                <small className="co-clip">{m.name} · {effortLabel(m.effort)}</small>
              </span>,
              onSelect: () => inspect(m.agent),
            })),
            ...members.filter((m): m is Member & { agent: AccountProvider } =>
              m.agent === "codex" || m.agent === "antigravity").map((m) => ({
              label: names[m.agent] + " · 账号与额度",
              onSelect: () => setSwitchModal({ agent: m.agent, roundId: last?.id }),
            })),
            { label: "配置角色与分工", icon: icon("team", 14), onSelect: openRolesEditor, divider: true },
            ...(members.length < 3 ? [{ label: "添加成员", icon: icon("plus", 14), disabled: running, onSelect: () => setAdd(true) }] : []),
          ]} />
          {action("搜索消息 (Ctrl+F)", icon("search", 16), () => searchOpen ? closeSearch() : setSearchOpen(true))}
          {action(panel ? "收起右侧工作台" : "展开右侧工作台", <IconPanelRight open={panel} size={17} />, () => {
            if (narrow) setDetails(true);
            else {
              setExpanded(!expanded);
              localStorage.setItem("cc.collaboration.panel", String(!expanded));
            }
          })}
        </div>
      </header>

      <div ref={host} className="co-body">
        <div ref={main} className={"co-main" + (shifting ? " is-tcard-shifting" : "")}>
          <Collapse open={searchOpen} lazy>
            <div className="co-search-bar">
              <div className="co-width co-row">
                <Input
                  autoFocus
                  size="sm"
                  ref={searchInput}
                  aria-label="搜索已加载的协作记录"
                  placeholder="搜索任务、回复、思考、工具或文件…"
                  value={searchQuery}
                  onChange={(e) => { setSearchIndex(0); setSearchQuery(e.target.value); }}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter" || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                    e.preventDefault();
                    if (searching) stepSearch(e.shiftKey ? -1 : 1);
                  }}
                  clearable
                />
                {searching && (
                  <>
                    <small role="status" className="co-time">{visibleRows.length ? (position + 1) + " / " + visibleRows.length + " 轮" : "无匹配"}</small>
                    {action("上一轮 (Shift+Enter)", <IconChevronUp size={14} />, () => stepSearch(-1), visibleRows.length < 2)}
                    {action("下一轮 (Enter)", <IconChevronDown size={14} />, () => stepSearch(1), visibleRows.length < 2)}
                  </>
                )}
                {action("关闭搜索", icon("close", 14), closeSearch)}
              </div>
            </div>
          </Collapse>

          <div className="co-flow-wrap">
            <MarkdownResourceContext.Provider value={markdownHost}>
            <div className="co-flow" ref={flow} onWheel={() => setReleaseSignal((n) => n + 1)}
              onPointerDown={() => setReleaseSignal((n) => n + 1)}>
              <div className="co-width" ref={content}>
                {more && !searchOpen && (
                  <div className="co-more-wrap" ref={historyButton}>
                    <Button size="sm" variant="subtle" onClick={() => void loadEarlier()} icon={icon("history", 14)}>
                      加载更早轮次
                    </Button>
                  </div>
                )}
                <div ref={measureList} className="co-virtual-list"
                  style={{ height: virtualizer.getTotalSize() }}>
                {virtualRows.map((item) => {
                  const row = visibleRows[item.index];
                  return <div key={item.key} ref={virtualizer.measureElement} data-index={item.index}
                    className="co-virtual-round" data-last={item.index === visibleRows.length - 1}
                    style={{ transform: `translateY(${item.start - listStart}px)` }}>
                  <RoundView
                    row={row}
                    root={project?.path ?? ""}
                    members={members}
                    assign={assignRow}
                    retryAgent={retryRow}
                    forward={forwardRow}
                    inspect={inspect}
                    onLocate={locateRow}
                    onSwitchResume={(agentProvider, rId, strategy) =>
                      setSwitchModal({ agent: agentProvider, roundId: rId, strategy })
                    }
                    onOpenFile={openRowFile}
                    runningRoom={running}
                    highlight={hit === row.id ? searchQuery : ""}
                  />
                  </div>;
                })}
                </div>
                {searchOpen && searchQuery.trim() && visibleRows.length === 0 && (
                  <p className="co-wb-empty">没有找到包含「{searchQuery}」的协作记录。</p>
                )}
              </div>

              {ready && !rows.length && (
                <div className="co-empty co-width">
                  <h2>{single && mode !== "orchestrated" ? `与 ${names[members[0].agent]} 开始单聊` : modeLabel[mode]}</h2>
                  <p>
                    {single && mode !== "orchestrated"
                      ? "独立上下文会话，下方工具栏可随时切换模型、查看额度或 @ 引用其他会话。"
                      : mode === "orchestrated"
                        ? "规划负责人会拆解任务，再分配给各角色。可从顶部成员菜单调整分工。"
                        : mode === "parallel"
                          ? "所有成员独立处理同一任务，方便比较方案和检查遗漏。"
                          : "成员依次处理任务，上一位的结果和文件改动会交给下一位。"}
                  </p>

                  <div className="co-empty-team mo-stagger">
                    {members.map((m, idx) => {
                      const assignedRoles = roles.filter((r) => room.roles_config?.role_owners?.[r.key] === m.agent);
                      return (
                      <div className="co-empty-step" key={m.agent}>
                        {idx > 0 && (
                          <span className="co-empty-arrow">
                            {icon(mode === "parallel" ? "plus" : "arrowRight", 14)}
                          </span>
                        )}
                        <div className="co-empty-card">
                          <div className="co-row">
                            <Avatar agent={m.agent} size={28} />
                            <div className="co-empty-card-meta">
                              <b>{names[m.agent]}</b>
                              <small>
                                {assignedRoles.length > 0 && mode === "orchestrated"
                                  ? room.roles_config?.planner_agent === m.agent ? "规划负责人" : "参与分工"
                                  : !single && mode === "relay"
                                    ? idx === 0
                                      ? "首发执行"
                                      : idx === members.length - 1
                                        ? "最终复核"
                                        : "中间接力"
                                    : "独立上下文"}
                              </small>
                            </div>
                          </div>
                          {mode === "orchestrated" && assignedRoles.length > 0 && (
                            <div className="co-row" style={{ flexWrap: "wrap", gap: 4 }}>
                              {assignedRoles.map((r) => (
                                <RoleBadge key={r.key} name={r.name} color={r.color} />
                              ))}
                            </div>
                          )}
                          <ModelSwitcher
                            room={room}
                            disabled={running}
                            focusAgent={m.agent}
                            onSettings={onSettings}
                            onError={setError}
                            compactLabel
                          />
                        </div>
                      </div>
                      );
                    })}
                  </div>

                  <small className="co-starter-hint">填入任务示例，不切换模式或自动发送</small>
                  <div className="co-starters mo-stagger" role="group" aria-label="填入任务示例，不会自动发送">
                    {STARTERS.map((st) => (
                      <Tooltip key={st.title} content={single ? st.prompt : "建议模式：" + modeLabel[st.preferMode] + "。 " + st.prompt}>
                      <Button
                        aria-label={st.title}
                        aria-description={(single ? "" : "建议模式：" + modeLabel[st.preferMode] + "。") + st.prompt}
                        size="md"
                        variant="outline"
                        className="co-starter-btn"
                        onClick={() => {
                          // 模板只追加文本；切换协作模式是工具栏中的独立操作。
                          setDraft(draft ? draft + (draft.endsWith("\n") ? "\n" : "\n\n") + st.prompt : st.prompt);
                          prompt.current?.focus();
                        }}
                      >
                        <b>{st.title}</b>
                        <small>{draft ? "追加" : "填入"}</small>
                      </Button>
                      </Tooltip>
                    ))}
                  </div>
                </div>
              )}
            </div>
            </MarkdownResourceContext.Provider>
            {!searching && <JumpDots items={dots} activeIndex={activeIndex} scrollReleaseSignal={releaseSignal}
              loadingMessageId={loadingDot} onJump={(item) => {
                if (loadingDot !== null) return;
                sticky.release();
                pendingIndex.current = -1;
                if (item.loaded) {
                  setLocation({ id: item.messageId, target: "" });
                  return;
                }
                setLoadingDot(item.messageId);
                void earlier(item.messageId).then((found) => {
                  if (found) setLocation({ id: item.messageId, target: "" });
                  setLoadingDot(null);
                });
              }} />}

            {/* plan-20261213-collab-flow-overhaul：先挂载内容列，工具卡首次测量时才能读到同级列宽。 */}
            {!!last?.jobs.length && <RoomToolCard roomId={room.id} row={last} root={project?.path ?? ""}
              fit={fit} onFormChange={onCardFormChange} onLocate={locate} onOpenFile={openRowFile}
              onInspect={(section) => {
                setWbTab(section);
                if (narrow) setDetails(true);
                else {
                  setExpanded(true);
                  localStorage.setItem("cc.collaboration.panel", "true");
                }
              }} />}
            {showToBottom && (
              <Tooltip content="回到底部">
                <Button type="button" className="flow-scroll-bottom-btn" size="sm" iconOnly pill
                  icon={<IconArrowDown size={14} />} aria-label="回到底部" onClick={() => sticky.stick(!motionDisabled())} />
              </Tooltip>
            )}
          </div>

          <Composer
            room={room}
            last={last}
            queue={queue}
            latestByAgent={latestByAgent}
            ready={ready}
            submitting={submitting}
            error={error}
            issue={issue}
            mode={mode}
            onModeChange={(m) => void handleModeChange(m)}
            onSend={() => void send()}
            onStop={async () => {
              await botApi.stop(id, last?.running ? last.id : undefined);
              await syncLatest(last?.id);
            }}
            onFlushQueued={(itemId) => void flushQueued(itemId)}
            onRemoveQueued={(itemId) => void removeQueued(itemId)}
            onEditQueued={(item) => void editQueued(item)}
            onSlash={handleSlash}
            onAssign={assign}
            onSettings={onSettings}
            onError={setError}
            promptRef={prompt}
          />
          <ContentWidthResizer hostRef={main} columnSelector=".co-flow > .co-width" />
        </div>

        <ResizeHandle
          side="right"
          baseWidth={width}
          minWidth={292}
          maxWidth={640}
          reservePx={420}
          panelEl={side}
          disabled={!panel}
          onCommit={(v) => {
            setWidth(v);
            localStorage.setItem("cc.collaboration.width", String(v));
          }}
        />
        <div
          ref={side}
          className="co-side"
          data-collapsed={!panel}
          aria-hidden={!panel}
          style={{ width: panel ? width : 0, flexBasis: panel ? width : 0 }}
        >
          {/* 文件放大窗挂在 body；侧栏自动收起不等于用户主动关闭文件。 */}
          {(panel || (keepFiles && !details)) && workbenchNode}
        </div>
      </div>

      {dialogs}
      <Dialog
        open={confirmReset}
        title="重置所有成员的上下文？"
        width={400}
        onClose={() => { if (!resetting) setConfirmReset(false); }}
        footer={<>
          <Button disabled={resetting} onClick={() => setConfirmReset(false)}>取消</Button>
          <Button variant="danger" disabled={running || resetting} loading={resetting} onClick={() => void resetContexts()}>
            重置上下文
          </Button>
        </>}
      >
        历史消息会保留，下次发送任务时所有成员将重新建立上下文。此操作无法撤销。
      </Dialog>
      <Dialog open={details} title="协作工作台" width={460} onClose={() => setDetails(false)}>
        <div className="co-dialog-wb">{details && workbenchNode}</div>
      </Dialog>

      <Dialog open={add} title="添加成员" width={680} onClose={() => setAdd(false)}>
        <Setup onSettings={onSettings} room={room} onClose={() => setAdd(false)} />
      </Dialog>

      <Dialog
        open={rolesOpen}
        onClose={() => { if (!savingRoles) setRolesOpen(false); }}
        title="配置角色与分工"
        subtitle="指定规划负责人及各角色由谁承担，规划编排与接力模式均会注入对应角色职责"
        width={620}
        footer={
          <>
            <Button disabled={savingRoles} onClick={() => setRolesOpen(false)}>取消</Button>
            <Button variant="primary" loading={savingRoles} disabled={savingRoles} onClick={() => void saveRolesConfig()}>
              保存分工
            </Button>
          </>
        }
      >
        {rolesIssue && <p className="co-error" role="alert">{rolesIssue}</p>}
        <div aria-busy={savingRoles} {...(savingRoles ? { inert: "" } : {})}>
          <RoleAssignmentEditor
            compact
            agents={members.map((m) => m.agent)}
            value={rolesDraft}
            onChange={setRolesDraft}
          />
        </div>
      </Dialog>

      {switchModal && (
        <AccountSwitchResumeDialog
          open
          room={room}
          agent={switchModal.agent}
          roundId={switchModal.roundId}
          running={running}
          defaultStrategy={switchModal.strategy}
          onClose={() => setSwitchModal(null)}
          onResumed={(round) => {
            sticky.stick();
            append(round);
            void useBot.getState().reload();
          }}
        />
      )}

      <Dialog
        open={!!member}
        onClose={() => inspect(null)}
        title={member && names[member]}
        subtitle="成员模型配置、实时上下文与历史回复"
        width={560}
        footer={
          <>
            <Button
              onClick={() => {
                const m = members.find((x) => x.agent === member);
                if (m) {
                  inspect(null);
                  void solo(m);
                }
              }}
            >
              新建独立单聊
            </Button>
            <Button variant="primary" onClick={() => member && assign(member)}>
              指派任务
            </Button>
          </>
        }
      >
        <div className="co-inspect">
          {member && (
            <div className="co-row co-between co-inspect-head">
              <ModelSwitcher
                room={room}
                disabled={running}
                focusAgent={member}
                onSettings={onSettings}
                onError={setError}
              />
              {room.contexts?.[member] && (
                <Badge size="xs" tone="info">
                  上下文 #{room.contexts[member]?.slice(0, 10)}
                </Badge>
              )}
            </div>
          )}
          {rows
            .slice()
            .reverse()
            .map((r) =>
              r.jobs
                .filter((j) => j.agent === member)
                .map((j) => (
                  <Button key={r.id} block variant="ghost" onClick={() => locate(r, j.agent)}>
                    <span className="co-row co-between" style={{ width: "100%" }}>
                      <b className="co-clip">{r.prompt}</b>
                      <small data-state={j.state}>{statusLabel[j.state]}</small>
                    </span>
                    <span className="co-inspect-snippet">{j.text || j.error || statusLabel[j.state]}</span>
                  </Button>
                )),
            )}
          {more && (
            <Button size="sm" variant="subtle" onClick={() => void earlier()}>
              加载更早消息
            </Button>
          )}
        </div>
      </Dialog>
    </>
  );
}
