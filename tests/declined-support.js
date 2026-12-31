import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {SIGN_IN_AGAIN,SIGN_IN_AGAIN_MESSAGE} from '../shared/signInAgain.js';

// The refusal a change gets when the person cancels "Confirm it's you". The server did nothing with that request.
export const declined=()=>{throw Object.assign(new Error(SIGN_IN_AGAIN_MESSAGE),{status:440,code:SIGN_IN_AGAIN});};
const sentence=renderToStaticMarkup(React.createElement('i',null,SIGN_IN_AGAIN_MESSAGE)).slice(3,-4);
const says=html=>assert.ok(html.includes(sentence),'expected the sign-in sentence in '+html);
// A first attempt that was never sent: say why, and claim nothing about an unconfirmed save.
export function saysNotSent(html){
 says(html);
 assert.doesNotMatch(html,/unconfirmed|not confirmed|could not (confirm|be confirmed)|Retry (save|original)|Resume save/i);
}
// A retry that was not sent: the earlier attempt is still unknown, and it must still be offered.
export function saysStillUnconfirmed(html){
 says(html);assert.match(html,/still unconfirmed|not yet confirmed|still not confirmed/i);
}
