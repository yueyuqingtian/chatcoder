export type ActivityMetric = "tokens" | "sessions";
export type ActivityView = {
  en: boolean; status: "loading" | "error" | "ready" | "empty";
  summary: string; caption: string; calendar: string;
  data: Array<{ timestamp: number; value: number | null }>;
  align: string; months: Array<{ month: string; number: string; col: number }>;
  metric: ActivityMetric;
  select(metric: ActivityMetric): void;
  retry(): void; onOver(event: PointerEvent): void; close(): void;
};

export {default as HomeActivity} from "../features/home/HomeActivity.vue";
