import { EMPTY_RESOURCES, replayRecipients } from "./inputResources";
import { names, type QueuedRound, type Room } from "./model";
import { useBot } from "./store";

type State = ReturnType<typeof useBot.getState>;

function proposed(state: State, owner: Room, item: QueuedRound) {
  const room = state.rooms.find(row => row.id === owner.id && row.project === owner.project);
  if (!room) return { reason: "请回到原协作项目再恢复。" };
  const { id } = room;
  const current = state.resources[id] ?? EMPTY_RESOURCES;
  if (current.pending || current.failures.length) return { reason: "请先完成附件上传或移除失败项。" };
  if (state.drafts[id] || state.quotes[id] || state.refs[id]?.length || current.attachments.length ||
      current.extensions.length || current.session_refs?.length) {
    return { reason: "请先处理输入框里的草稿和引用，再恢复排队消息。" };
  }
  const members = room.members.map(m => m.agent);
  const to = replayRecipients(item.targets, members);
  if (!to) return { reason: "原接收成员已离开，请先添加原成员。" };
  const direct = to.length === members.length && to.every((agent, index) => agent === members[index]);
  const route = direct ? "" : to.map(agent => "@" + names[agent] + " ").join("");
  return { text: route + item.prompt };
}

export function editReason(state: State, owner: Room, item: QueuedRound) {
  return proposed(state, owner, item).reason ?? "";
}

/** 只在确认从队列移出以后调用。回执等待期间的新内容、收件人变化不可被覆盖。 */
export function restoreQueueDraft(owner: Room, item: QueuedRound, fromReceipt: boolean) {
  const state = useBot.getState();
  const id = owner.id;
  if (!state.rooms.some(row => row.id === id && row.project === owner.project)) return false;
  const held = state.queueEdits[id];
  if (!fromReceipt && (held?.item !== item || held.project !== owner.project)) return false;
  const plan = proposed(state, owner, item);
  if (plan.text == null) {
    if (fromReceipt && !held) useBot.setState(s => ({
      queueEdits: { ...s.queueEdits, [id]: { item, project: owner.project } },
    }));
    return false;
  }
  const text = plan.text;
  useBot.setState(s => {
    const queueEdits = { ...s.queueEdits };
    delete queueEdits[id];
    return {
      queueEdits,
      drafts: { ...s.drafts, [id]: text },
      modeDrafts: { ...s.modeDrafts, [id]: item.mode },
      refs: { ...s.refs, [id]: item.resources?.project_refs ?? [] },
      resources: { ...s.resources, [id]: {
        ...EMPTY_RESOURCES,
        attachments: item.resources?.attachments ?? [],
        extensions: item.resources?.extensions ?? [],
        session_refs: item.resources?.session_refs ?? [],
      } },
    };
  });
  return true;
}

export function forgetQueueDraft(room: Room, item: QueuedRound) {
  useBot.setState(state => {
    const held = state.queueEdits[room.id];
    if (held?.item !== item || held.project !== room.project) return state;
    const queueEdits = { ...state.queueEdits };
    delete queueEdits[room.id];
    return { queueEdits };
  });
}
