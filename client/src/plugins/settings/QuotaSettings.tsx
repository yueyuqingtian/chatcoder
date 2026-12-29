import { h } from "vue";
import { roomNode, symbol } from "../RoomRolesBridge";
import { formatResetTime, quotaTone, AccountQuotaPanel } from "../../components/collaboration/AccountQuotaPanel";
import { useBot } from "../../components/collaboration/store";
import { notify } from "../../store/toast";
import { AccountDirectory, type QuotaList } from "../../../../frontend/src/room-roles/Quotas";
import type { CollabAccount } from "../../components/collaboration/model";

export type QuotaRowsProps = {
  items: CollabAccount[]; providerName: string; loading: boolean; refreshing: number[];
  busyId: number | null; editing: number | null; draft: string;
  edit(value: string): void; cancel(): void; rename(row: CollabAccount): void; save(row: CollabAccount): void;
  activate(row: CollabAccount): void; remove(row: CollabAccount): void;
};

// 仅内置账号卡可接收界面所需的摘要和单项操作；不把账号标识串、登录状态对象或通用请求器交给视图。
function QuotaRows(props: QuotaRowsProps) {
  const view: QuotaList = {
    name: props.providerName, busy: props.busyId != null || props.loading, symbol,
    draft: props.draft, edit: props.edit, cancel: props.cancel,
    rows: props.items.map(row => ({
      id: row.id, label: row.label, active: row.is_active, plan: row.plan_type || "",
      caption: row.email && row.email !== row.label ? row.email : "",
      status: row.status === "exhausted" ? "额度已耗尽" : row.status === "low" ? "额度偏低" :
        row.status === "unauthorized" ? "登录失效" : "",
      stale: row.quota_stale ? "上次成功额度（非实时）" +
        (row.quota_last_success_at ? " · " + new Date(row.quota_last_success_at).toLocaleString() : "") : "",
      error: row.error, refreshing: props.refreshing.includes(row.id),
      busy: props.busyId === row.id, editing: props.editing === row.id,
      buckets: () => row.buckets.map(b => ({
        id: b.id, label: b.label, perModel: b.window === "model", tone: quotaTone(b.remaining_pct),
        pct: Number.isFinite(b.remaining_pct) ? Math.max(0, Math.min(100, b.remaining_pct)) : null,
        reset: row.quota_stale ? "" : formatResetTime(b.reset_at, b.reset_epoch),
      })),
      rename: () => props.rename(row), save: () => props.save(row),
      remove: row.is_active ? undefined : () => props.remove(row),
      activate: row.is_active ? undefined : () => props.activate(row),
      refresh: async () => {
        const state = useBot.getState();
        if (state.accountsLoading || state.refreshingAccountIds.includes(row.id) ||
          !state.accounts.includes(row) || props.busyId != null) return;
        try {
          const fresh = await state.refreshAccount(row.id);
          if (fresh.error) notify.error(fresh.error);
          else notify.success("已刷新「" + fresh.label + "」额度");
        } catch {
          notify.error("刷新此账号的额度失败，请重试。");
        }
      },
    })),
  };
  return roomNode(() => h(AccountDirectory, { view }));
}

export default function QuotaSettings() {
  return <AccountQuotaPanel layout={QuotaRows} />;
}
