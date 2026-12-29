import type {Pending,Round} from "../../../client/src/components/collaboration/model";

export function waits(round:Round):Pending[]{
  if(!round.running)return [];
  const list=round.pending_list?.length?round.pending_list:round.pending?[round.pending]:[];
  return [...new Map(list.filter(x=>x?.id&&x.detail).map(x=>[x.id,x])).values()];
}

export {default as RoomChoice} from "../features/collaboration/RoomChoice.vue";
