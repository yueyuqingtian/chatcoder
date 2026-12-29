import {collaborationHttp as http} from "../../../client/src/api/client";
import type {CollabRole} from "../../../client/src/components/collaboration/model";
import {roleDraft,roleWriter} from "../core/roleWrites";
import type {RoleSelection} from "../room-roles/RoleDialog";
import type {SymbolName} from "../room-roles/shared";

export const base="/collaboration/roles";
export const roleSymbols:Record<SymbolName,string>={
  plus:"M4 12h16M12 4v16",edit:"M5 15 16 4l4 4L9 19l-5 1Zm9-9 4 4",delete:"M3 6h18M8 3h8M6 6l1 15h10l1-15M10 9v9m4-9v9",
  highlight:"M4 18 14 4l5 4-10 14ZM3 22h17",reload:"M4 10a8 8 0 1 1 2 8M4 4v6h6",setting:"M4 7h16M4 17h16M9 3v8m6 2v8",
  branches:"M5 4v16m0-8q14 0 14-8",robot:"M3 6h18v14H3ZM12 2v4M8 12v2m8-2v2",
  team:"M6 5a3 3 0 1 1 0 6 3 3 0 1 1 0-6Zm12 0a3 3 0 1 1 0 6 3 3 0 1 1 0-6ZM1 19a5 5 0 0 1 10 0m2 0a5 5 0 0 1 10 0",
  checkCircle:"M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0Zm-13 0 3 3 5-6",loading:"M21 12a9 9 0 1 1-9-9",
  clockCircle:"M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 6v6l4 3",right:"m9 5 7 7-7 7",
};

export function roleHost(rows:()=>CollabRole[],update:(rows:CollabRole[])=>void,reload:()=>void){
  const writer=roleWriter<CollabRole>({
    rows,create:values=>http.post<CollabRole>(base,values),
    update:(key,values)=>http.patch<CollabRole>(base+"/"+encodeURIComponent(key),values),
    remove:key=>http.del<boolean>(base+"/"+encodeURIComponent(key)),
    changed(change){
      if(!change){reload();return;}
      if("removed" in change)update(rows().filter(r=>r.key!==change.removed.key));
      else{
        const list=rows(),saved=change.saved;
        update(list.some(r=>r.key===saved.key)?list.map(r=>r.key===saved.key?saved:r):[...list,saved]);
      }
    },
  });
  function edit(row?:CollabRole):RoleSelection{
    return {kind:row?"edit":"create",label:row?.name||"",initial:roleDraft(row),save:async draft=>(await writer.save(row,draft)).name};
  }
  return {writer,edit};
}
