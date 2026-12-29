import {createContext} from "react";
import {createManualMemoryScope} from "../../../../frontend/src/core/memoryManual";

/** Only the actual React shell navigation can publish this memory dialog's page owner. */
export function createMemorySettingsScope(){
  let nav:string|null=null, tab="general";
  const lease=createManualMemoryScope(()=>nav==="settings"&&tab==="memory");
  return {
    capture:lease.capture,
    updateNav(value:string|null){if(nav!==value){nav=value;lease.invalidate();}},
    updateTab(value:string){if(tab!==value){tab=value;lease.invalidate();}},
  };
}
export const MemorySettingsScopeContext=createContext<ReturnType<typeof createMemorySettingsScope>|undefined>(undefined);
