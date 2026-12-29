import type {NativeProfile,NativeProfileState} from "../../native/scope";
import {getCapabilitiesPort} from "../../ports/hostPort";
import {isLongPasteAttachment} from "./composerLongPaste";

/** This is a view policy for an existing text-upload capability, not a grant. */
export function canStageLongPaste(profile:NativeProfile|undefined,profileState?:NativeProfileState):boolean{
  if(profileState!==undefined&&profileState!=="ready")return false;
  if(profile?.isolated!==true||profile.textUploads!==true)return false;
  try{
    return typeof window!=="undefined"&&window.top===window&&window.location.protocol==="chatcoder-ui:"&&
      window.location.host==="workspace"&&window.location.pathname==="/index.html"&&
      getCapabilitiesPort().hasNativeCapabilities;
  }catch{return false;}
}

export function isStagedLongPasteFile(file:File):boolean{
  return typeof File!=="undefined"&&file instanceof File&&file.size<=64*1024&&isLongPasteAttachment(file);
}
