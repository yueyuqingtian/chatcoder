import { useState, useSyncExternalStore } from "react";
import { h } from "vue";
import { installGroup } from "../../../frontend/src/core/plugins";
import { QueueDraft, type HeldQueueDraft } from "../../../frontend/src/room-roles/QueueDraft";
import type { Room, QueuedRound } from "../components/collaboration/model";
import { editReason, forgetQueueDraft, restoreQueueDraft } from "../components/collaboration/queueDraft";
import { useBot } from "../components/collaboration/store";
import { Button } from "../components/ui";
import { legacyRoom, roomNode } from "./RoomRolesBridge";

const group = installGroup("workbench.collaboration.queue", { recovery: QueueDraft });
if (import.meta.hot) import.meta.hot.dispose(group.dispose);

export function QueueRecovery({ room, focus }: { room: Room; focus(): void }) {
  const held = useBot(state => state.queueEdits[room.id]);
  if (!held || held.project !== room.project) return null;
  return <Held key={held.item.id} room={room} item={held.item} focus={focus} />;
}

function Held({ room, item, focus }: { room: Room; item: QueuedRound; focus(): void }) {
  const reason = useBot(state => editReason(state, room, item));
  const [confirming, setConfirming] = useState(false);
  useSyncExternalStore(group.subscribe, group.version);
  const model: HeldQueueDraft = {
    text: item.prompt, reason, confirming,
    restore: () => { if (!reason && restoreQueueDraft(room, item, false)) focus(); },
    discard: () => confirming ? forgetQueueDraft(room, item) : setConfirming(true),
    cancel: () => setConfirming(false),
  };
  if (legacyRoom()) return (
    <div className="wb-held-queue" role="group" aria-label="待恢复的排队草稿">
      <details><summary>已移出队列，本次打开期间可恢复</summary><p>{model.text}</p></details>
      {reason && <span role="status">{reason}</span>}
      <div className="wb-held-buttons">
        {confirming ? <Button size="xs" onClick={model.cancel}>取消</Button>
          : <Button size="xs" disabled={!!reason} onClick={model.restore}>恢复排队草稿</Button>}
        <Button size="xs" onClick={model.discard}>{confirming ? "确认放弃排队草稿" : "放弃"}</Button>
      </div>
    </div>
  );
  const Panel = group.get("recovery") ?? QueueDraft;
  return roomNode(() => h(Panel, { model }));
}
