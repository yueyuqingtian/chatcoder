import type {PetsState} from "../../../client/src/store/pets.vanilla";
import type {PetPref} from "../../../client/src/pet/petApi";
export interface PetHost{
  desktop:boolean;
  read():PetsState;
  subscribe(fn:(store:PetsState)=>void):()=>void;
  listen(fn:(pref:PetPref)=>void):(()=>void)|undefined;
  browse():Promise<string|null>;
  source(slug:string):Promise<boolean>;
  reveal(slug:string):Promise<boolean>;
}
export {default as PetSettings} from "../features/settings/PetSettings.vue";
