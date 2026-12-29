import { useSyncExternalStore } from "react";
import { h } from "vue";
import { installGroup } from "../../../frontend/src/core/plugins";
import { MentionResults, type MentionPanel } from "../../../frontend/src/room-roles/Mentions";
import { roomNode } from "./RoomRolesBridge";
import { glyph } from "./rowGlyph";

const group = installGroup("workbench.collaboration.mentions", { results: MentionResults });
if (import.meta.hot) import.meta.hot.dispose(group.dispose);

const icons = { team: glyph("team", 15, "team"), message: glyph("message", 15, "message"),
  check: glyph("check", 14, "check") };

export function MentionOptions(model: MentionPanel) {
  useSyncExternalStore(group.subscribe, group.version);
  const List = group.get("results") ?? MentionResults;
  return roomNode(() => h(List, { model, icons }));
}
