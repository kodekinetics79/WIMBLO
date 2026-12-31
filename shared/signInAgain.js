// Many actions need a sign-in from the last 15 minutes. The server marks that refusal with its own code, so a screen
// never has to guess from words, and never mistakes it for missing permission.
export const SIGN_IN_AGAIN='SIGN_IN_AGAIN';
export const SIGN_IN_AGAIN_MESSAGE='Your sign-in is more than 15 minutes old. Confirm it’s you to continue.';
// The sentence for a stale sign-in, or '' for any other error: `signInAgain(error)||'…'`.
export const signInAgain=error=>error?.code===SIGN_IN_AGAIN?SIGN_IN_AGAIN_MESSAGE:'';
// A save whose outcome is unknown, refused only because the sign-in is old. `lead` names what is unconfirmed and
// `check` says where to look. Returns '' for every other refusal.
export const unconfirmedSignIn=(error,lead='The save is still unconfirmed.',check='check whether it was saved')=>
 signInAgain(error)&&`${lead} ${SIGN_IN_AGAIN_MESSAGE} After confirming, ${check} before trying again.`;
// The sentence for a change refused for an old sign-in. A first attempt was simply not sent; a retry leaves the
// earlier attempt as unknown as it was. '' for every other refusal.
export const notSent=(error,retrying)=>retrying?unconfirmedSignIn(error)||'':signInAgain(error);
