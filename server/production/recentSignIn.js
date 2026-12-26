import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';

// Call only for a caller already past their session, their CSRF check where the route has one, and no later than any
// module check: the answer says nothing but how old their own sign-in is.
export const refuseStaleSignIn=()=>persistenceFail(PERSISTENCE_CODES.ISOLATION,'Recent authentication is required.',{signInAgain:true});
