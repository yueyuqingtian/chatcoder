/** 设置 → 智能体（plan-20261123-agent-panel-ui 重构版）：
 *  - PageShell 使用 wide 档（880px），主操作「新增成员」通过 PageActions 投送到页头右上角；
 *  - 顶部「团队协作策略」支持总开关联动折叠，分工切换用 Segmented，并发上限用步进控件；
 *  - 下方「团队成员与配置」收拢为一体化双栏卡片：左栏按内置/自定义分组并支持筛选，
 *    右栏头部聚合元信息 Badge、固定槽位保存状态与溢出 Menu（危险操作二次确认），
 *    下方统一 CardRow 与 Field 排版，提示词改用分段切换 + 折叠固定运行规则。 */
import { api, type SubagentExecutionMode } from "../../api/client";
import { ModelPicker } from "../chat/ModelPicker";
import {
    IconCheck, IconChevron, IconChevronLeft, IconCopy, IconMinus, IconMoreHorizontal, IconPlus, IconRotateCcw,
    IconSearch, IconTerminal,
  } from "../icons";
import {
    Badge, Button, CardRow, Collapse, Dialog, Empty, Field, IconButton, Input, ListRow, Menu, Section, Segmented,
    Select, Switch, Textarea,
  } from "../ui";
import "../../styles/agent-team.css";
import { useSubagentsPanelProfile } from "./SubagentsPanel.Profile";
import {
    CREATE_MODE_OPTIONS, DELEGATION_OPTIONS, EFFORT_LABELS, MODE_OPTIONS, PREVIEW_FORMATS, PROMPT_TABS, modeName,
    type DelegationTarget, type PreviewFormat, type PromptTab,
  } from "./SubagentsPanel.shared";

export function SubagentsPanel() {
  const fromProfile = useSubagentsPanelProfile();
  const {
    members, models, settings, loadError, settingsError, limitText, setLimitText, selected, setSelected,
    narrowDetail, setNarrowDetail, filterQuery, setFilterQuery, redraw, detailError, setDetailError, modelOpen,
    setModelOpen, promptView, setPromptView, previewFormat, rulesOpen, setRulesOpen, copiedPrompt, dialog,
    setDialog, dialogError, busy, newName, setNewName, newMode, setNewMode, newDesc, setNewDesc, pendingLimit,
    nameId, descId, newNameId, newDescId, load, saveMember, saveSettings, openDetail, edit, selectPromptView,
    switchPromptTab, changeLimit, stepLimit, entry, saved, member, selectedModel, effortOptions, effortUnsupported,
    isPromptCustomized, shownPrompt, promptTopTab, memberGroups, showDialog, confirmDialog, copyDefaultPrompt,
    limitNum, teamEnabled, menuEntries, saveIndicator,
  } = fromProfile;

  return (
    <div className="agent-team-settings">
      {loadError && (
        <div className="agent-team-alert" role="alert">
          <span>{loadError}</span>
          <Button size="xs" variant="secondary" onClick={() => void load()}>重试</Button>
        </div>
      )}

      {settings && (
        <Section title="团队协作策略" desc="统一控制主代理与工作流是否将任务委派给智能体成员。" flush>
          <CardRow
            title="启用智能体团队"
            desc="关闭后所有任务均由主代理直接完成，已配置成员仅作保留。"
            className="agent-team-row-enable"
          >
            <Switch
              aria-label="启用智能体团队"
              checked={teamEnabled}
              onChange={(value) => saveSettings({ subagent_enabled: value })}
            />
          </CardRow>

          <Collapse open={teamEnabled}>
            <div className="agent-team-policy-body">
              {([
                ["subagent_explore_enabled", "代码探索", "阅读代码、定位实现与梳理模块依赖。"],
                ["subagent_execute_enabled", "执行任务", "修改代码、运行命令与验证构建结果。"],
              ] as const).map(([key, title, description]) => (
                <CardRow key={key} title={title} desc={description}>
                  <Segmented<DelegationTarget>
                    size="sm"
                    aria-label={title}
                    options={DELEGATION_OPTIONS}
                    value={settings[key] === false ? "main" : "team"}
                    onChange={(value) => saveSettings({ [key]: value === "team" })}
                  />
                </CardRow>
              ))}
              <CardRow title="单会话并发上限" desc="达到上限时排队等待已有成员完成，范围 1～30。">
                {/* plan-20261123-ux-fixes：Button iconOnly 必须通过 icon prop 传入图标，此前放进 children 导致渲染为空框 */}
                <div className="agent-team-stepper">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    iconOnly
                    icon={<IconMinus size={13} />}
                    aria-label="减少并发上限"
                    disabled={limitNum <= 1}
                    onClick={() => stepLimit(-1)}
                  />
                  <Input
                    size="sm"
                    aria-label="单会话并发上限"
                    type="number"
                    min={1}
                    max={30}
                    suffix="路"
                    wrapClassName="agent-team-stepper-input"
                    value={limitText}
                    onChange={(event) => changeLimit(event.target.value)}
                    onBlur={() => {
                      if (pendingLimit.current === undefined) setLimitText(String(settings.max_concurrent_subagents ?? 4));
                    }}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    iconOnly
                    icon={<IconPlus size={13} />}
                    aria-label="增加并发上限"
                    disabled={limitNum >= 30}
                    onClick={() => stepLimit(1)}
                  />
                </div>
              </CardRow>
              {settingsError && <p className="agent-team-feedback" role="alert">{settingsError}</p>}
            </div>
          </Collapse>
        </Section>
      )}

      {/* plan-20261123-ux-fixes：「新增成员」归位到「团队成员与配置」分组标题右侧 */}
      <Section
        title="团队成员与配置"
        desc={`共 ${members.length} 位成员`}
        actions={
          <Button variant="primary" size="sm" icon={<IconPlus size={14} />} onClick={() => showDialog("create")}>
            新增成员
          </Button>
        }
        flush
      >
        <div className={`agent-team-workspace ${narrowDetail ? "show-detail" : ""}`}>
          <aside className="agent-team-sidebar" aria-label="成员列表">
            <div className="agent-team-search">
              <Input
                size="sm"
                clearable
                prefix={<IconSearch size={13} />}
                placeholder="筛选成员…"
                aria-label="筛选团队成员"
                value={filterQuery}
                onChange={(event) => setFilterQuery(event.target.value)}
              />
            </div>

            <div className="agent-team-list" role="listbox" aria-label="团队成员列表">
              {memberGroups.length === 0 ? (
                <Empty size="sm" title="没有匹配的成员" desc="尝试修改筛选关键字或新增成员" />
              ) : (
                memberGroups.map((group) => (
                  <div key={group.key} className="agent-team-group-block">
                    <div className="agent-team-group-label">{group.title}</div>
                    {group.items.map((row) => {
                      const model = models.find((item) => item.id === row.model_id);
                      const modelDesc = model?.name || (row.model_id ? "模型不可用" : "跟随主代理");
                      const isSelected = selected === row.id;
                      const open = () => {
                        setSelected(row.id);
                        setNarrowDetail(true);
                      };
                      return (
                        <ListRow
                          key={row.id}
                          role="option"
                          tabIndex={0}
                          selected={isSelected}
                          className={`agent-team-member mode-${row.execution_mode}`}
                          muted={!row.is_active}
                          icon={row.execution_mode === "readonly" ? <IconSearch size={14} /> : <IconTerminal size={14} />}
                          name={row.display_name}
                          desc={row.reasoning_effort ? `${modelDesc} · ${row.reasoning_effort}` : modelDesc}
                          meta={
                            <>
                              <Badge size="xs" className={`agent-team-role-pill mode-${row.execution_mode}`}>
                                {modeName(row.execution_mode)}
                              </Badge>
                              {!row.is_active && <Badge size="xs" tone="warning">已停用</Badge>}
                            </>
                          }
                          onClick={open}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" || event.key === " ") {
                              event.preventDefault();
                              open();
                            }
                          }}
                        />
                      );
                    })}
                  </div>
                ))
              )}
            </div>
          </aside>

          <div className="agent-team-detail">
            {member && entry ? (
              <>
                <div className="agent-team-detail-head">
                  <div className="agent-team-detail-title-wrap">
                    <Button
                      variant="secondary"
                      size="sm"
                      icon={<IconChevronLeft size={14} />}
                      className="agent-team-back"
                      onClick={() => {
                        if (selected !== null) void saveMember(selected);
                        setNarrowDetail(false);
                      }}
                    >
                      成员
                    </Button>
                    <span className={`agent-team-detail-avatar mode-${member.execution_mode}`} aria-hidden>
                      {member.execution_mode === "readonly" ? <IconSearch size={16} /> : <IconTerminal size={16} />}
                    </span>
                    <div className="agent-team-detail-identity">
                      <h3 className="agent-team-detail-name">{member.display_name || "未命名成员"}</h3>
                      <div className="agent-team-detail-meta">
                        <Badge size="sm" className={`agent-team-role-pill mode-${member.execution_mode}`}>
                          {modeName(member.execution_mode)}模式
                        </Badge>
                        {member.builtin && (
                          <>
                            <span className="agent-team-meta-sep" aria-hidden>·</span>
                            <span className="agent-team-meta-text">内置角色</span>
                          </>
                        )}
                        <span className="agent-team-meta-sep" aria-hidden>·</span>
                        <span className="agent-team-meta-text">审批跟随主会话</span>
                      </div>
                    </div>
                  </div>

                  <div className="agent-team-detail-actions">
                    <span className={`agent-team-save-state ${saveIndicator.tone}`} role="status">
                      <span className="agent-team-save-icon" aria-hidden>{saveIndicator.icon}</span>
                      <span>{saveIndicator.text}</span>
                    </span>
                    <Menu
                      align="end"
                      entries={menuEntries}
                      trigger={
                        <IconButton
                          icon={<IconMoreHorizontal size={15} />}
                          aria-label="成员更多操作"
                        />
                      }
                    />
                  </div>
                </div>

                {detailError && (
                  <div className="agent-team-feedback" role="alert">
                    <span>{detailError}</span>
                    <Button size="xs" variant="secondary" onClick={() => { if (selected !== null) void openDetail(selected); }}>
                      重试
                    </Button>
                  </div>
                )}

                {entry.error && (
                  <div className="agent-team-feedback" role="alert">
                    <span>{entry.error}</span>
                    <Button size="xs" variant="secondary" onClick={() => void saveMember(member.id)}>重试保存</Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => {
                        void api.getSubagent(member.id).then((latest) => {
                          entry.saved = latest;
                          entry.error = undefined;
                          redraw((version) => version + 1);
                        }).catch((error: unknown) => setDetailError(String(error)));
                      }}
                    >
                      加载最新版本，保留草稿
                    </Button>
                  </div>
                )}

                <div className="agent-team-detail-body">
                  <div className="agent-team-section-pad agent-team-fields">
                    <Field label="成员名称" htmlFor={nameId}>
                      <Input
                        id={nameId}
                        value={member.display_name}
                        maxLength={60}
                        onChange={(event) => edit({ name: event.target.value }, true)}
                      />
                    </Field>
                    <Field label="职责说明" hint="主代理与工作流据此判断何时向该成员派发任务" htmlFor={descId}>
                      <Textarea
                        id={descId}
                        value={member.description ?? ""}
                        maxLength={300}
                        rows={2}
                        placeholder="描述该成员擅长的任务边界与输出要求…"
                        onChange={(event) => edit({ description: event.target.value }, true)}
                      />
                    </Field>
                  </div>

                  <div className="agent-team-rows">
                    <CardRow
                      title="允许普通对话选用"
                      desc={member.builtin ? "关闭后仅在普通对话隐藏，工作流仍可按节点职责使用此成员。" : "关闭后不再自动向此成员派发任务。"}
                    >
                      <Switch
                        aria-label="允许普通对话选用"
                        checked={member.is_active}
                        onChange={(value) => edit({ is_active: value })}
                      />
                    </CardRow>

                    {!member.builtin && (
                      <CardRow title="系统执行模式" desc="只读仅可检索阅读；智能体可修改文件与执行命令。">
                        <Segmented<SubagentExecutionMode>
                          size="sm"
                          aria-label="系统执行模式"
                          options={MODE_OPTIONS}
                          value={member.execution_mode}
                          onChange={(value) => edit({ execution_mode: value })}
                        />
                      </CardRow>
                    )}

                    <CardRow title="模型" desc="可单独指定模型，或默认跟随主代理。">
                      <div className="agent-team-control-slot">
                        <ModelPicker
                          models={models}
                          value={member.model_id}
                          open={modelOpen}
                          side="bottom"
                          onToggle={() => setModelOpen((value) => !value)}
                          inheritLabel="跟随主代理"
                          onInherit={() => { edit({ model_id: null, reasoning_effort: null }); setModelOpen(false); }}
                          onChange={(id) => {
                            const picked = models.find((item) => item.id === Number(id));
                            const effort = member.reasoning_effort;
                            edit({
                              model_id: Number(id),
                              reasoning_effort: effort && picked?.reasoning_efforts?.includes(effort) ? effort : null,
                            });
                            setModelOpen(false);
                          }}
                        />
                      </div>
                    </CardRow>

                    <CardRow
                      title="思考深度"
                      desc={effortUnsupported
                        ? `${selectedModel?.name ?? "当前所选模型"}不支持调整思考深度。`
                        : member.model_id
                        ? `为 ${selectedModel?.name ?? "所选模型"} 指定独立推理深度。`
                        : "跟随主代理时，默认继承当前会话的思考深度。"}
                    >
                      <div className="agent-team-control-slot">
                        <Select
                          aria-label="思考深度"
                          className="agent-team-effort-select"
                          disabled={effortUnsupported}
                          value={member.reasoning_effort ?? ""}
                          onChange={(value) => edit({ reasoning_effort: value || null })}
                          options={effortUnsupported
                            ? [{ value: "", label: "不支持调整" }]
                            : [
                                { value: "", label: "跟随会话或模型默认" },
                                ...effortOptions.map((value) => ({ value, label: EFFORT_LABELS[value] ?? value })),
                              ]}
                        />
                      </div>
                    </CardRow>
                  </div>

                  <div className="agent-team-section-pad agent-team-prompt">
                    <div className="agent-team-prompt-head">
                      <div className="agent-team-prompt-title-group">
                        <span id="agent-team-prompt-label" className="agent-team-prompt-title">角色提示词</span>
                        <Badge
                          size="sm"
                          tone="neutral"
                          className={`agent-team-prompt-badge${isPromptCustomized ? " is-custom" : ""}`}
                        >
                          {isPromptCustomized ? "已自定义" : "使用默认"}
                        </Badge>
                      </div>

                      <div className="agent-team-prompt-tools">
                        <Segmented<PromptTab>
                          size="sm"
                          aria-label="提示词视图"
                          options={PROMPT_TABS}
                          value={promptTopTab}
                          onChange={switchPromptTab}
                        />
                        <Button
                          size="sm"
                          variant="secondary"
                          icon={<IconRotateCcw size={13} />}
                          disabled={!isPromptCustomized}
                          onClick={() => showDialog("resetPrompt")}
                        >
                          还原默认
                        </Button>
                      </div>
                    </div>

                    {promptTopTab === "default" && (
                      <div className="agent-team-prompt-subbar">
                        <span className="agent-team-prompt-subbar-text">系统内置默认提示词（只读）</span>
                        <div className="agent-team-prompt-subbar-actions">
                          <Button
                            size="xs"
                            variant="secondary"
                            icon={copiedPrompt ? <IconCheck size={12} /> : <IconCopy size={12} />}
                            onClick={copyDefaultPrompt}
                          >
                            {copiedPrompt ? "已复制" : "复制"}
                          </Button>
                          <Button
                            size="xs"
                            variant="primary"
                            onClick={() => {
                              if (isPromptCustomized) {
                                edit({ system_prompt: saved?.default_prompt ?? "" }, true);
                              }
                              setPromptView("edit");
                            }}
                          >
                            基于此编辑
                          </Button>
                        </div>
                      </div>
                    )}

                    {promptTopTab === "preview" && (
                      <div className="agent-team-prompt-subbar">
                        <span className="agent-team-prompt-subbar-text">最终注入模型的完整上下文（只读预览）</span>
                        <Segmented<PreviewFormat>
                          size="sm"
                          aria-label="预览模型格式"
                          options={PREVIEW_FORMATS}
                          value={previewFormat}
                          onChange={(format) => void selectPromptView(format)}
                        />
                      </div>
                    )}

                    <Textarea
                      aria-labelledby="agent-team-prompt-label"
                      className={promptView !== "edit" ? "is-readonly" : ""}
                      rows={10}
                      spellCheck={false}
                      readOnly={promptView !== "edit"}
                      placeholder={promptTopTab === "preview" ? "正在加载预览…" : "输入自定义角色提示词…"}
                      value={shownPrompt ?? ""}
                      maxLength={100_000}
                      onChange={(event) => {
                        if (promptView === "edit") edit({ system_prompt: event.target.value }, true);
                      }}
                    />

                    <div className="agent-team-prompt-foot">
                      <span>
                        {promptView === "edit"
                          ? (isPromptCustomized ? "已使用自定义提示词，修改内容会自动保存" : "当前展示默认内容，直接修改即可创建自定义覆盖")
                          : promptView === "default"
                          ? "只读查看默认模板"
                          : "此为实际发送给模型的完整提示词拼装结果（含固定规则）"}
                      </span>
                      <span className="agent-team-prompt-count">{(shownPrompt ?? "").length} 字</span>
                    </div>

                    <div className="agent-team-rules-box">
                      <Button
                        type="button"
                        variant="ghost"
                        block
                        className="agent-team-rules-trigger"
                        aria-expanded={rulesOpen}
                        onClick={() => setRulesOpen((value) => !value)}
                      >
                        <IconChevron open={rulesOpen} size={13} />
                        <span className="agent-team-rules-title">系统固定运行规则</span>
                        <span className="agent-team-rules-hint">只读 · 每次运行自动附加在提示词末尾</span>
                        <span className="agent-team-rules-state">{rulesOpen ? "收起" : "展开"}</span>
                      </Button>
                      <Collapse open={rulesOpen}>
                        <pre className="agent-team-runtime-rules" aria-label="固定运行规则">
                          {saved?.runtime_rules}
                        </pre>
                      </Collapse>
                    </div>
                  </div>
                </div>
              </>
            ) : (
              <div className="agent-team-detail-empty">
                {detailError ? (
                  <div className="agent-team-feedback" role="alert">
                    <span>{detailError}</span>
                    <Button size="xs" variant="secondary" onClick={() => { if (selected !== null) void openDetail(selected); }}>
                      重试
                    </Button>
                  </div>
                ) : selected !== null ? (
                  <Empty size="sm" title="正在加载成员详情…" />
                ) : (
                  <Empty size="sm" title="暂无成员" desc="点击「新增成员」创建一个智能体角色" />
                )}
              </div>
            )}
          </div>
        </div>
      </Section>

      {/* 新增成员弹窗 */}
      <Dialog
        open={dialog === "create"}
        onClose={() => { if (!busy) setDialog(null); }}
        size="form"
        title="新增成员"
        footer={
          <>
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => setDialog(null)}>取消</Button>
            <Button
              variant="primary"
              size="sm"
              loading={busy}
              disabled={!newName.trim()}
              onClick={() => void confirmDialog()}
            >
              创建成员
            </Button>
          </>
        }
      >
        <div className="agent-team-dialog-form">
          <Field label="成员名称" required htmlFor={newNameId}>
            <Input
              id={newNameId}
              value={newName}
              maxLength={60}
              placeholder="例如：安全审计员、前端测试助手"
              onChange={(event) => setNewName(event.target.value)}
            />
          </Field>

          <Field
            label="系统执行模式"
            hint={newMode === "readonly"
              ? "只读模式：仅可检索与阅读代码，适合审阅、分析与排查。"
              : "智能体模式：允许编辑文件与执行命令，适合编码与验证。"}
          >
            <Segmented<SubagentExecutionMode>
              block
              size="md"
              aria-label="新成员执行模式"
              options={CREATE_MODE_OPTIONS}
              value={newMode}
              onChange={setNewMode}
            />
          </Field>

          <Field label="职责描述（可选）" hint="便于主代理与工作流判断何时调用" htmlFor={newDescId}>
            <Textarea
              id={newDescId}
              value={newDesc}
              maxLength={300}
              rows={2}
              placeholder="简述该成员负责哪类任务…"
              onChange={(event) => setNewDesc(event.target.value)}
            />
          </Field>

          {dialogError && <p className="agent-team-dialog-error" role="alert">{dialogError}</p>}
        </div>
      </Dialog>

      {/* 删除 / 恢复默认配置 / 还原默认提示词 确认弹窗 */}
      <Dialog
        open={dialog === "delete" || dialog === "reset" || dialog === "resetPrompt"}
        onClose={() => { if (!busy) setDialog(null); }}
        width={400}
        title={dialog === "delete" ? "删除成员" : dialog === "reset" ? "恢复默认配置" : "还原默认提示词"}
        footer={
          <>
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => setDialog(null)}>取消</Button>
            <Button
              variant={dialog === "delete" ? "danger" : "primary"}
              size="sm"
              loading={busy}
              onClick={() => void confirmDialog()}
            >
              {dialog === "delete" ? "删除" : "恢复"}
            </Button>
          </>
        }
      >
        <div className="ui-dialog-message">
          {dialog === "delete"
            ? `删除「${member?.display_name}」后，引用它的旧工作流会回退使用节点的默认成员。`
            : dialog === "reset"
            ? `将「${member?.display_name}」的名称、职责、模型、思考深度、启用状态和提示词全部恢复为默认值？`
            : `确认丢弃「${member?.display_name}」当前的自定义提示词，恢复为系统默认模板吗？`}
        </div>
        {dialogError && <p className="agent-team-dialog-error" role="alert">{dialogError}</p>}
      </Dialog>
    </div>
  );
}
