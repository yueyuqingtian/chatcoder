import { useSyncExternalStore } from "react";
import { h } from "vue";
import { QueueList,type QueueArt,type QueueView } from "../../../frontend/src/plugins/queue";
import { installGroup } from "../../../frontend/src/core/plugins";
import { useI18n } from "../store/i18n";
import type { QueuedInput } from "../store/chat";
import { NaiveHost } from "../components/ui/NaiveHost";
import { glyph } from "./rowGlyph";

const group=installGroup("workbench.delivery",{tray:QueueList});
if(import.meta.hot)import.meta.hot.dispose(group.dispose);
export const vueQueue=new URLSearchParams(location.search).get("legacy")!=="1";
const icons:QueueArt={attachment:glyph("paperClip",12,"paperclip"),flush:glyph("arrowUp",13,"arrow-up"),
  edit:glyph("edit",13,"pencil"),remove:glyph("close",13,"x")};

export function QueuePort({items,onRemove,onEdit,onFlush}:{
  items:QueuedInput[]; onRemove(id:string):void; onEdit(item:QueuedInput):void; onFlush(id:string):void;
}){
  const {t}=useI18n();
  useSyncExternalStore(group.subscribe,group.version);
  if(!items.length)return null;
  const view:QueueView={items,label:{flush:t("composer.queue_flush_now"),remove:t("composer.queue_remove"),sending:t("composer.queue_sending")},
    act(id,op){
      const q=items.find(x=>x.id===id);
      if(!q||q.flushing)return;
      if(op==="flush"){if(!q.deliveryUnknown)onFlush(id);}
      else if(op==="edit")onEdit(q);
      else onRemove(id);
    }};
  return <NaiveHost className="cc-queue" data-queue="vue" node={h(group.get("tray")??QueueList,{view,icons})}/>;
}
