import "./pointer-focus";
import {createApp,defineComponent,h} from "vue";
import {petApi} from "../../../client/src/pet/petApi";
import PetWindow from "../features/windows/PetWindow.vue";

const RestrictedPet=defineComponent({
  name:"RestrictedPet",
  render:()=>h("div",{"data-native-pet-unavailable":"1",role:"status",
    style:{padding:"16px",fontSize:"13px",lineHeight:"1.5",color:"var(--text-muted, #666)"}},
    "桌宠窗口仅在桌面端受信任环境中可用。"),
});

const bridge=petApi();
const app=bridge?createApp(PetWindow,{bridge}):createApp(RestrictedPet);
app.mount("#pet-root");
if(import.meta.hot)import.meta.hot.dispose(()=>app.unmount());
