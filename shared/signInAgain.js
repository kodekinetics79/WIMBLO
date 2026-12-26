// Many actions need a sign-in from the last 15 minutes. The server marks that refusal with its own code, so a screen
// never has to guess from words, and never mistakes it for missing permission.
export const SIGN_IN_AGAIN='SIGN_IN_AGAIN';
export const SIGN_IN_AGAIN_MESSAGE='Your sign-in is more than 15 minutes old. Sign out and sign in again to continue.';
// The sentence for a stale sign-in, or '' for any other error: `signInAgain(error)||'…'`.
export const signInAgain=error=>error?.code===SIGN_IN_AGAIN?SIGN_IN_AGAIN_MESSAGE:'';
