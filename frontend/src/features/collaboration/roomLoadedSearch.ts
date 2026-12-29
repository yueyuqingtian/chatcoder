/** Bounded local navigation of text already rendered by a verified room page. */
import type { Job, Round } from "../../../../client/src/components/collaboration/model";

export const loadedFindLimit = 160;
const maxRounds = 200, maxParts = 1200, maxChars = 1024 * 1024;
export type LoadedRoomHit = Readonly<{round: Round; job?: Job}>;
export type LoadedRoomMatches = {kind:"empty"|"too-large"|"invalid"} | {kind:"matches"; hits:LoadedRoomHit[]};

/** Cheap preflight, before private proof construction or any look at message text. */
export function loadedRoomShape(rows:unknown):"empty"|"ready"|"too-large"|"invalid" {
  if(!Array.isArray(rows))return "invalid";
  if(!rows.length)return "empty";
  if(rows.length>maxRounds)return "too-large";
  let parts=0;
  for(const row of rows as unknown[]){
    const jobs=typeof row==="object"&&row!==null?(row as {jobs?:unknown}).jobs:undefined;
    if(!Array.isArray(jobs))return "invalid";
    parts+=1+jobs.length;
    if(parts>maxParts)return "too-large";
  }
  return "ready";
}

export function allowsLoadedFindFocus(withinRoom:boolean,editing:boolean,ambient:boolean,pointedRoom:boolean) {
  return !editing&&(withinRoom||ambient&&pointedRoom);
}

export function findLoadedRoomText(rows:readonly Round[], value:string):LoadedRoomMatches {
  const term=value.trim();
  if(!term)return {kind:"empty"};
  if(term.length>loadedFindLimit)return {kind:"too-large"};
  const shape=loadedRoomShape(rows);
  if(shape==="invalid"||shape==="too-large")return {kind:shape};
  const query=term.toLowerCase(), hits:LoadedRoomHit[]=[];
  let chars=0, previous=0;
  function match(text:string, round:Round, job?:Job){
    chars+=text.length;
    if(chars>maxChars)return false;
    if(text.toLowerCase().includes(query))hits.push({round,job});
    return true;
  }
  for(const round of rows){
    if(!round||!Number.isSafeInteger(round.id)||round.id<=previous||round.running!==false||
      round.stopping===true||round.pending!=null||round.pending_list?.length||
      typeof round.prompt!=="string"||!Array.isArray(round.jobs))return {kind:"invalid"};
    previous=round.id;
    if(!match(round.prompt,round))return {kind:"too-large"};
    const objects=new Set<Job>(), keys=new Set<string>();
    for(const job of round.jobs){
      if(!job||objects.has(job)||typeof job.text!=="string"||
        (job.state!=="done"&&job.state!=="failed"&&job.state!=="stopped"))return {kind:"invalid"};
      objects.add(job);
      if(job.job_id!=null){
        if(typeof job.job_id!=="string"||(job.job_id!==""&&keys.has(job.job_id)))return {kind:"invalid"};
        if(job.job_id!=="")keys.add(job.job_id);
      }
      if(!match(job.text,round,job))return {kind:"too-large"};
    }
  }
  return {kind:"matches",hits};
}

export function sameLoadedRoomRows(a:readonly Round[], b:readonly Round[]){
  return a.length===b.length&&a.every((row,i)=>row===b[i]);
}

export function stepLoadedRoomHit(hits:readonly LoadedRoomHit[], selected:LoadedRoomHit|undefined, delta:1|-1){
  if(!hits.length)return;
  const index=selected?hits.indexOf(selected):-1;
  return hits[index<0?(delta===1?0:hits.length-1):(index+delta+hits.length)%hits.length];
}

export function isLoadedRoomFindKey(event:KeyboardEvent){
  return event.isTrusted&&!event.defaultPrevented&&!event.isComposing&&event.keyCode!==229&&!event.repeat&&
    (event.ctrlKey||event.metaKey)&&!event.altKey&&!event.shiftKey&&event.key.toLowerCase()==="f";
}
