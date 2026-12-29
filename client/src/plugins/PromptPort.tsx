import {useSyncExternalStore,type MutableRefObject} from "react";
import {h} from "vue";
import {installGroup} from "../../../frontend/src/core/plugins";
import {PromptField,type PromptView,type PromptEvents} from "../../../frontend/src/plugins/prompt";
import {NaiveHost} from "../components/ui/NaiveHost";

const prompts=installGroup("workbench.composer",{input:PromptField});
if(import.meta.hot)import.meta.hot.dispose(prompts.dispose);
const legacy=new URLSearchParams(window.location.search).get("legacy")==="1";

type Props={
  field:MutableRefObject<HTMLTextAreaElement|null>;
  view:PromptView;
  draw(element:HTMLTextAreaElement):void;
  change(element:HTMLTextAreaElement):void;
  press:PromptEvents["key"];
  paste(e:ClipboardEvent|React.ClipboardEvent):void;
  wheel(e:WheelEvent|React.WheelEvent<HTMLTextAreaElement>):void;
};
export function PromptPort({field,view,draw,change,press,paste,wheel}:Props){
  useSyncExternalStore(prompts.subscribe,prompts.version);
  if(legacy)return <div className="composer-input-wrap">
    <textarea ref={field} className="composer-input" aria-haspopup="listbox" aria-expanded={view.expanded}
      aria-controls={view.controls} aria-activedescendant={view.selected} placeholder={view.placeholder}
      spellCheck={false} value={view.text} rows={1} onPaste={paste} onWheel={wheel}
      onInput={e=>draw(e.currentTarget)} onChange={e=>change(e.currentTarget)}
      onKeyDown={e=>{if(!e.nativeEvent.isComposing&&e.keyCode!==229)press(e);}}/>
  </div>;
  const events:PromptEvents={
    attach:el=>{field.current=el;},
    input:el=>{draw(el);change(el);},
    paste,wheel,key:press,
  };
  const Input=prompts.get("input")??PromptField;
  return <NaiveHost className="composer-input-wrap" node={h(Input,{view,events})}/>;
}
