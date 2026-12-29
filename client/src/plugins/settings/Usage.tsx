import { h } from "vue";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { api } from "../../api/client";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { UsageView } from "../../../../frontend/src/plugins/usage";
import type { UsageHost } from "../../../../frontend/src/core/usage";

const host:UsageHost={
  stats:api.getUsageStats,
  records:api.getUsageRecords,
};

export default function Usage() {
  return <NaiveHost node={h(WorkbenchTheme,null,{default:()=>h(UsageView,{host})})}/>;
}
