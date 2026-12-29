import { useEffect, useRef, useState } from "react";
import type { Agent, Room } from "./model";
import { botApi, useBot, type RoomEditPayload } from "./store";

type MemberAction = { kind: "remove"; agent: Agent } | { kind: "reset"; agent?: Agent };

export function useMemberActions(room: Room, running: boolean, onError: (message: string) => void) {
  const [pending, setPending] = useState<MemberAction | null>(null);
  const [saving, setSaving] = useState(false);
  const [memberIssue, setMemberIssue] = useState("");
  const locked = useRef(false);
  const live = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  async function reread() {
    if (locked.current) return;
    locked.current = true;
    setSaving(true);
    try {
      const ok = await useBot.getState().reload();
      const found = useBot.getState().rooms.find(r => r.id === room.id && r.project === room.project);
      if (live.current) setMemberIssue(ok && found?.members.length ? "" : "未能重新读取成员，请稍后再试。");
    } finally {
      locked.current = false;
      if (live.current) setSaving(false);
    }
  }

  async function send(body: RoomEditPayload) {
    if (locked.current || memberIssue) return;
    if (running) {
      setPending(null);
      onError("请在本轮任务结束后再调整成员或重置上下文。");
      return;
    }
    locked.current = true;
    setSaving(true);
    try {
      const updated = await botApi.edit(room.id, body);
      useBot.getState().patchLocalRoom(updated);
      if (live.current) onError("");
    } catch (error) {
      if (live.current) setMemberIssue((error instanceof Error ? error.message : String(error)) || "成员调整未确认。");
    } finally {
      locked.current = false;
      if (live.current) {
        setSaving(false);
        setPending(null);
      }
    }
  }

  function moveMember(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (index < 0 || index >= room.members.length || target < 0 || target >= room.members.length) return;
    const order = room.members.map(member => member.agent);
    [order[index], order[target]] = [order[target], order[index]];
    return send({ order });
  }

  function confirmMemberAction() {
    if (!pending) return;
    return send(pending.kind === "remove"
      ? { remove: [pending.agent] }
      : { reset_contexts: [pending.agent ?? "*"] });
  }

  return { pending, setPending, saving, moveMember, confirmMemberAction, memberIssue, reread };
}
