// 仅保留旧调用方的命名契约；设置目录不再依赖这个聚合入口。
export { scopeProp as props } from "../native-desk/contract";
import { desktop } from "./settingsDesktopHost";
import { diagnostics } from "./settingsDiagnosticsHost";
import { usage } from "./settingsUsageHost";
import { archive } from "./settingsArchiveHost";
import { memory } from "./settingsMemoryHost";
import { playground } from "./settingsPlaygroundHost";
export const dataSettings={desktop,archive,diagnostics,usage,memory,playground};
