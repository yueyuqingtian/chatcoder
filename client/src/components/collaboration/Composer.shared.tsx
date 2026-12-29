import { type Agent, type CollabMode, type Job, type QueuedRound, type Room, type Round, type SlashAction } from "./model";

type Props = {
  room: Room;
  last?: Round;
  queue: QueuedRound[];
  latestByAgent: Partial<Record<Agent, Job>>;
  ready: boolean;
  submitting: boolean;
  error: string;
  issue: string;
  mode: CollabMode;
  onModeChange: (mode: CollabMode) => void;
  onSend: () => void;
  onStop: () => Promise<void>;
  onFlushQueued: (itemId: string) => void;
  onRemoveQueued: (itemId: string) => void;
  onEditQueued: (item: QueuedRound) => void;
  onSlash: (cmd: SlashAction) => void;
  onAssign: (agent?: Agent, text?: string) => void;
  onSettings: (tab: string) => void;
  onError: (msg: string) => void;
  promptRef: React.RefObject<HTMLTextAreaElement>;
};

export type { Props };
