import {api} from "../../../client/src/api/client";

type Receipt={status?:string;ok?:boolean;authorize_url?:string;auth_url?:string|null;expires_in?:number};
type Protocol={
  start:(id:number)=>Promise<Receipt>;status:(id:number)=>Promise<Receipt>;
  cancel:(id:number)=>Promise<{ok:boolean}>;leave:(id:number)=>Promise<{ok:boolean}>;
  sync:(id:number)=>Promise<{ok?:boolean;synced?:number;total?:number}>;
};
export const routes:Record<string,Protocol>={
  ta3:{start:api.ta3LoginStart,status:api.ta3LoginStatus,cancel:api.ta3LoginCancel,
    leave:api.ta3Logout,sync:api.ta3Sync},
  workbuddy:{start:api.workbuddyLoginStart,status:api.workbuddyLoginStatus,cancel:api.workbuddyLoginCancel,
    leave:api.workbuddyLogout,sync:api.workbuddySync},
  trae:{start:api.traeLoginStart,status:api.traeLoginStatus,cancel:api.traeLoginCancel,
    leave:api.traeLogout,sync:api.traeSync},
  antigravity:{start:api.antigravityLoginStart,status:api.antigravityLoginStatus,cancel:api.antigravityLoginCancel,
    leave:api.antigravityLogout,sync:api.antigravitySync},
  kiro:{start:api.kiroLoginStart,status:api.kiroLoginStatus,cancel:api.kiroLoginCancel,
    leave:api.kiroLogout,sync:api.kiroSync},
};
