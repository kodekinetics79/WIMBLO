import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';

// Call only for a caller already past their session, their CSRF check where the route has one, and no later than any
// module check: the answer says nothing but how old their own sign-in is.
export const refuseStaleSignIn=()=>persistenceFail(PERSISTENCE_CODES.ISOLATION,'Recent authentication is required.',{signInAgain:true});
// Marks a role check that a route may run after the sign-in age check (see requireRecentAuthentication).
export const roleCheck=gate=>Object.assign(gate,{roleCheck:true});
// A person without the role is refused for the role: signing in again would not help them.
export const refuseForRole=req=>{
 for(const {handle} of req.route?.stack||[])if(handle.roleCheck)handle(req,{set(){return this;}},denial=>{if(denial)throw denial;});
};
