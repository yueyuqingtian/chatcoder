import { useMemo, useSyncExternalStore, type RefObject } from "react";
import { h } from "vue";
import { installGroup } from "../../../frontend/src/core/plugins";
import { ModelPick } from "../../../frontend/src/room-roles/ModelPick";
import { names, type Agent, type Model } from "../components/collaboration/model";
import { collabModelOptions } from "../components/collaboration/modelOptions";
import { Select } from "../components/ui";
import { legacyRoom, roomNode } from "./RoomRolesBridge";

const clients = installGroup("workbench.collaboration.models", { picker: ModelPick });
if (import.meta.hot) import.meta.hot.dispose(clients.dispose);

type Options = {
  agent: Agent; models: readonly Model[]; value: string; disabled?: boolean;
  contentRef?: RefObject<HTMLDivElement>; target?: string;
  onOpenChange?(open: boolean): void; onChange(id: string): void;
};

export function RoomModelChoice({
  agent, models, value, disabled = false, contentRef, target, onOpenChange, onChange,
}: Options) {
  useSyncExternalStore(clients.subscribe, clients.version);
  const label = names[agent] + " 模型";
  const choices = useMemo(() => collabModelOptions(agent, models), [agent, models]);
  const Picker = legacyRoom() ? null : clients.get("picker");
  if (!Picker) return (
    <Select aria-label={label} value={value} disabled={disabled} options={choices}
      contentRef={contentRef} onOpenChange={onOpenChange} onChange={onChange} />
  );
  return roomNode(() => h(Picker, { view: {
    source: agent, label, disabled, value, options: choices, opened: onOpenChange, choose: onChange, target,
  } }));
}
