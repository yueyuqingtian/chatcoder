"use strict";
// 唯一产品许可来自经同版构建核定、内嵌 ASAR 的设置。没有读取环境变量、命令行或 renderer。
const protocol="s17-native-session-stop-v1";
const cargoFeature="concentrated-session-stop-preview";
const sha256=x=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x);
function exactStopReleaseEnabled(meta,{packaged=false,probe=false,localUserValidation=false}={}){
  const features=meta?.releaseFeatures,checked=features?.exactSessionStop;
  return packaged===true&&probe===false&&localUserValidation===false&&meta?.profile===undefined&&
    meta?.qualification===undefined&&features&&Object.keys(features).length===1&&checked&&
    Object.keys(checked).length===4&&checked.protocol===protocol&&sha256(checked.backendRevision)&&
    sha256(checked.frontendSource)&&sha256(checked.cargoEvidenceSha256)&&
    checked.backendRevision===meta.revision&&checked.frontendSource===meta.sourceSha256
    ?true:false;
}
module.exports={exactStopReleaseEnabled,protocol,cargoFeature};
