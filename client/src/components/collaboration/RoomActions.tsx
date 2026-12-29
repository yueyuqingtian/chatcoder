/** plan-20261213-collab-parity：协作与常规的会话编号不能混用，工作树必须走项目接口。 */
import { useRef, useState } from "react";
import { removalIssue, removalNotice } from "../../../../frontend/src/core/worktreeReceipt";
import { api, type ProjectOut } from "../../api/client";
import { useChatStore } from "../../store/chat";
import { openProjectDialog } from "../../store/projectDialog";
import { notify } from "../../store/toast";
import { ConfirmDialog } from "../ConfirmDialog";
import { IconFolder, IconGitBranch, IconMoreHorizontal } from "../icons";
import { Button, Dialog, Input, Menu } from "../ui";
import type { MenuEntry } from "../ui/Menu";
import { MergeDialog } from "../worktree/MergeDialog";
import { WorktreeCreateDialog } from "../worktree/WorktreeCreateDialog";
import { icon } from "./Common";
import { titleOf, type Room } from "./model";
import { isAmbiguous, matchesCreation, type CreationCheck } from "./creationCheck";
import { botApi, useBot, type RoomEditPayload } from "./store";

const report = (e: unknown) => notify.error(e instanceof Error ? e.message : String(e));

export async function updateRoom(room: Room, changes: RoomEditPayload) {
  const updated = await botApi.edit(room.id, changes);
  useBot.getState().patchLocalRoom(updated);
  if (changes.archived && useBot.getState().id === room.id) useBot.getState().go(null, room.project);
  if (changes.archived === false) useBot.getState().go(room.id, room.project);
  await useBot.getState().reload();
}

// 侧栏和会话标题栏是两套菜单，必须共用同一操作锁。不同项目互不阻塞。
const creating = new Set<string>();
const deletingRooms = new Set<number>();
async function sameTeam(room: Room, project = room.project) {
  const key = project + ":" + room.id;
  if (creating.has(key)) return;
  const start = useBot.getState();
  const request: CreationCheck = {
    project, members: room.members.map(({ agent, model, effort }) => ({ agent, model, effort })),
    title: "", mode: room.default_mode ?? "relay", owners: {}, seen: new Set(start.rooms.map(item => item.id)),
  };
  creating.add(key);
  try {
    let result: Room;
    try {
      result = await botApi.create(project, request.members, "", request.mode);
    } catch (error) {
      if (!isAmbiguous(error)) throw error;
      await start.reload();
      throw new Error("无法确认是否已创建，请先核对协作列表。本次不会自动重发。");
    }
    const accepted = await start.reload();
    const now = useBot.getState();
    if (!accepted || !matchesCreation(request, result) ||
        !matchesCreation(request, now.rooms.find(item => item.id === result.id))) {
      throw new Error("新会话与预期不符或尚未同步，请核对协作列表。");
    }
    if (start.enabled !== now.enabled || start.id !== now.id || start.project !== now.project || start.index !== now.index) {
      notify.success("协作已创建，已保留当前会话。");
      return;
    }
    now.go(result.id, project);
  } finally {
    creating.delete(key);
  }
}

type TreeRequest = { project: ProjectOut; room?: Room };
type ConfirmAction = { kind: "drop" | "archive" | "to_main" | "from_main"; project: ProjectOut };

export function useCollabMenus(onRestore?: () => void) {
  const [sidebarMenu, setSidebarMenu] = useState<string | null>(null);
  const menuProps = (key: string) => ({
    open: sidebarMenu === key,
    onOpenChange: (open: boolean) => setSidebarMenu((prev) => open ? key : prev === key ? null : prev),
  });
  const [tree, setTree] = useState<TreeRequest | null>(null);
  const [projectAction, setProjectAction] = useState<ConfirmAction | null>(null);
  const [editing, setEditing] = useState<Room | null>(null);
  const [deleting, setDeleting] = useState<Room | null>(null);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const renaming = useRef(false);
  const titleTooLong = Array.from(title.trim()).length > 120;
  const [error, setError] = useState("");
  const project = projectAction?.project;
  const merge = projectAction?.kind === "to_main" || projectAction?.kind === "from_main";
  const drop = projectAction?.kind === "drop";
  const reload = useChatStore((s) => s.loadBootstrap);

  async function rename() {
    if (!editing || !title.trim() || titleTooLong || renaming.current || busy) return;
    renaming.current = true;
    setError("");
    setBusy(true);
    try {
      await updateRoom(editing, { title: title.trim() });
      setEditing(null);
    } catch (e) {
      setError(String(e));
    } finally {
      renaming.current = false;
      setBusy(false);
    }
  }

  async function removeRoom(room: Room) {
    if (deletingRooms.has(room.id)) return;
    deletingRooms.add(room.id);
    setDeleting(null);
    try {
      // 双端成功均为布尔 true；拒绝、空结果不能让当前会话或草稿消失。
      if (await botApi.remove(room.id) !== true) throw new Error("删除未确认，请核对协作列表。");
      const state = useBot.getState();
      state.forgetRoom(room.id, room.project);
      await state.reload();
    } finally {
      deletingRooms.delete(room.id);
    }
  }

  const pendingProject = useRef(false);
  async function confirmProject() {
    if (!project || merge || pendingProject.current) return;
    pendingProject.current = true;
    setProjectAction(null);
    try { await changeProject(project); }
    finally { pendingProject.current = false; }
  }

  async function changeProject(project: ProjectOut) {
    if (drop) {
      const receipt = await api.deleteWorktreeProject(project.id, false);
      notify.success(removalNotice(receipt, project.name));
      if (useChatStore.getState().currentProjectId === project.id) {
        useChatStore.setState({ currentProjectId: null, currentSessionId: null });
      }
    } else {
      await api.updateProject(project.id, { archived: true });
    }
    const state = useBot.getState();
    if (state.rooms.find((r) => r.id === state.id)?.project === project.id) state.go(null);
    if (state.project === project.id) useBot.setState({ project: null });
    await Promise.all([reload(), state.reload()]);
  }

  const createTree = (p: ProjectOut, room?: Room) => setTree({ project: p, room });
  const restore = (room: Room) => void updateRoom(room, { archived: false }).then(onRestore).catch(report);
  const archive = (room: Room) => void updateRoom(room, { archived: true }).catch(report);
  function projectEntries(p: ProjectOut, running: boolean): MenuEntry[] {
    const action = (kind: ConfirmAction["kind"]) => () => setProjectAction({ kind, project: p });
    const folder = {
      label: "在文件管理器中打开", icon: <IconFolder size={14} />,
      disabled: !window.chatcoderAPI?.openPath, onSelect: () => void window.chatcoderAPI?.openPath?.(p.path),
    };
    const copy = { label: "复制项目路径", icon: icon("copy", 14), onSelect: () => void navigator.clipboard.writeText(p.path).catch(report), divider: true };
    if (p.is_worktree) return [
      folder, copy,
      { label: "合并到主工作区", icon: <IconGitBranch size={14} />, disabled: running, onSelect: action("to_main") },
      { label: "从主工作区更新", icon: icon("reload", 14), disabled: running, onSelect: action("from_main"), divider: true },
      { label: "删除工作树", icon: icon("delete", 14), disabled: running, danger: true, onSelect: action("drop") },
    ];
    return [
      { label: "编辑项目", icon: icon("edit", 14), onSelect: () => openProjectDialog({ mode: "edit", projectId: p.id }) },
      folder, copy,
      { label: "新建工作树", icon: <IconGitBranch size={14} />, onSelect: () => createTree(p), divider: true },
      { label: "归档项目", icon: icon("archive", 14), disabled: running, danger: true, onSelect: action("archive") },
    ];
  }

  function roomMenu(room: Room, p?: ProjectOut, extra?: MenuEntry[]) {
    const entries: MenuEntry[] = room.archived ? [
      { label: "恢复会话", icon: icon("undo", 14), onSelect: () => restore(room) },
    ] : [
      { label: "重命名", icon: icon("edit", 14), onSelect: () => {
        setTitle(titleOf(room));
        setError("");
        setEditing(room);
      } },
      { label: room.pinned ? "取消置顶" : "置顶会话", icon: icon("pushpin", 14),
        onSelect: () => void updateRoom(room, { pinned: !room.pinned }).catch(report) },
      { label: "按相同成员新建", icon: icon("copy", 14), onSelect: () => void sameTeam(room).catch(report) },
      ...(p && !p.is_worktree ? [{ label: "在新工作树中协作", icon: <IconGitBranch size={14} />, onSelect: () => createTree(p, room) }] : []),
      ...(extra ?? []),
      { label: "归档会话", icon: icon("archive", 14), disabled: room.running, onSelect: () => archive(room), divider: true },
    ];
    entries.push({
      label: room.archived ? "永久删除" : "删除会话", icon: icon("delete", 14),
      disabled: room.running, danger: true, onSelect: () => setDeleting(room),
    });
    return <Menu entries={entries} {...(!extra && menuProps("room-" + room.id))} trigger={
      <Button size={extra ? "sm" : "xs"} iconOnly icon={<IconMoreHorizontal size={15} />}
        className={extra ? "titlebar-more-btn" : "sb-session-actions sb-session-more"}
        aria-label={extra ? "会话更多操作" : "管理 " + titleOf(room)} />
    } />;
  }

  const dialogs = <>
    <Dialog open={!!editing} onClose={() => { if (!renaming.current) setEditing(null); }} title="重命名会话" size="compact"
      footer={<Button variant="primary" loading={busy} disabled={busy || !title.trim() || titleTooLong}
        onClick={() => void rename()}>保存</Button>}>
      <Input autoFocus value={title} maxLength={240} disabled={busy} aria-label="会话名称"
        onChange={(e) => { setTitle(e.target.value); setError(""); }}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void rename(); }} />
      {(titleTooLong || error) && <p role="alert" className="co-error">{titleTooLong ? "会话名称最多 120 个字符" : error}</p>}
    </Dialog>
    <ConfirmDialog open={!!deleting} danger title="删除协作会话"
      message={deleting ? `将永久删除「${titleOf(deleting)}」及其全部协作记录，无法恢复。项目文件不受影响。` : ""}
      confirmLabel="永久删除" onCancel={() => setDeleting(null)}
      onConfirm={() => { if (deleting) void removeRoom(deleting).catch(report); }} />
    <WorktreeCreateDialog open={!!tree} withName onClose={() => setTree(null)}
      subtitle={tree ? `基于「${tree.project.name || tree.project.path}」创建` : undefined}
      loadRepos={tree ? () => api.listRepoCandidates(tree.project.id) : undefined}
      explain={tree?.room
        ? "新工作树将沿用此会话的成员和模型，另开独立协作。原会话、未提交改动和上下文不会迁移。"
        : "在独立目录检出新分支，协作不会修改主工作区。可在项目菜单中合并改动。"}
      onCreate={async (opts) => {
        if (!tree) return;
        const result = await api.createWorktreeForProject(tree.project.id, opts);
        notify.success(`已创建工作树「${result.name}」（分支 ${result.branch}）`);
        // 工作树已落盘，后续刷新或新会话失败也不能让按钮再次创建同名分支。
        try {
          await reload();
          if (tree.room) await sameTeam(tree.room, result.project_id);
          else useBot.getState().go(null, result.project_id);
        } catch (e) {
          report(e);
        }
      }} />
    <MergeDialog open={merge} direction={projectAction?.kind === "from_main" ? "from_main" : "to_main"}
      worktree={merge && project ? {
        id: project.id, name: project.name, path: project.path,
        branch: project.worktree_branch ?? null, parent_project_id: project.parent_project_id ?? null,
        parent_path: null, dirty: false, ahead: 0, behind: 0,
      } : null}
      onClose={() => setProjectAction(null)}
      onMerged={() => { setProjectAction(null); void reload(); }} />
    <ConfirmDialog open={!!project && !merge} danger title={drop ? "删除工作树" : "归档项目"}
      message={drop
        ? `将移除工作树「${project?.name}」的登记。普通模式可能永久删除目录、分支和关联会话；留存模式会另存目录并保留分支。`
        : `归档后，「${project?.name}」将从常规和协作项目列表中隐藏。可在设置中恢复，项目文件不受影响。`}
      confirmLabel={drop ? "删除" : "归档"} onCancel={() => setProjectAction(null)}
      onConfirm={() => void confirmProject().catch(e => report(drop ? removalIssue(e) || e : e))} />
  </>;
  const togglePin = (room: Room) => void updateRoom(room, { pinned: !room.pinned }).catch(report);
  return { archive, restore, roomMenu, projectEntries, createTree, dialogs, menuProps, setSidebarMenu, togglePin };
}
