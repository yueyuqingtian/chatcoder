import { h } from "vue";
import { useMemo } from "react";
import { usePetsStore } from "../../store/pets";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { PetSettings,type PetHost } from "../../../../frontend/src/plugins/pets";

export default function Pets(){
  const node=useMemo(()=>{
    const api=window.chatcoderAPI;
    const host:PetHost={
      desktop:!!api?.petGetPref,
      read:usePetsStore.getState,subscribe:usePetsStore.subscribe,
      listen:fn=>api?.onPetPrefChanged?.(fn),
      browse:async()=>await api?.selectDirectory?.()??null,
      source:async slug=>!!await api?.petOpenPetPage?.(slug),
      reveal:async slug=>!!await api?.petRevealPet?.(slug),
    };
    return h(WorkbenchTheme,null,{default:()=>h(PetSettings,{host})});
  },[]);
  return <NaiveHost node={node}/>;
}
