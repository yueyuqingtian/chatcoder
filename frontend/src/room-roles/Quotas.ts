export {default as AccountDirectory} from "../features/collaboration/AccountDirectory.vue";
import type { Logos } from "./shared";

export type Bucket = {
  id: string; label: string; perModel: boolean; pct: number | null;
  tone: "ok" | "warn" | "danger"; reset: string;
};
export type QuotaCard = {
  snapshotOnly?: boolean; quotaSupported?: boolean; snapshotNote?: string; actionError?: string;
  localCli?:boolean;refreshable?:boolean;updated?:string;credits?:string;ordinary?:string;
  id: number; label: string; caption: string; active: boolean; plan: string;
  status: string; stale: string; error: string; refreshing: boolean; busy: boolean;
  editing: boolean; buckets(): Bucket[]; rename(): void; refresh(): void;
  remove?(): void; activate?(): void; save(): void;
};
export type QuotaList = {
  name: string; rows: QuotaCard[]; busy: boolean; draft: string;
  edit(value: string): void; cancel(): void; symbol: Logos["symbol"];
};
