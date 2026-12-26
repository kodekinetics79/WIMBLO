import {useRef} from 'react';

// A finished load may move keyboard focus to its result only if the person has not moved since it started.
const CONTROL=':is(button,a[href],input,select,textarea,summary)';

export function loadFocus(){
 let from,box,held=false,background=false;
 return {
  // Call as a load starts. Pass false after a save: the closing dialog moves focus itself.
  start(compare=true){
   from=compare?globalThis.document?.activeElement:undefined;box=from?.closest?.('dialog');held=background=false;
  },
  // Call as a background recheck starts: nobody asked, so a control the person is still on keeps focus.
  // Checked in the focus effect, after rendering, so a control the recheck removed does not count.
  // True means the person is on a control now, so its removal needs somewhere for focus to go.
  keep(){from=undefined;held=false;background=true;return Boolean(globalThis.document?.activeElement?.closest?.(CONTROL));},
  // Call when the response arrives, before showing it. False means the person is on another control.
  settle(){
   if(from===undefined)return !held;
   const active=globalThis.document?.activeElement;
   // A dialog that has since closed hands focus back by itself.
   held=Boolean(from&&active!==from&&box?.isConnected!==false&&active?.closest?.(CONTROL));
   from=undefined;return !held;
  },
  // Call from the focus effect. The verdict counts once, so later messages take focus as before.
  claim(){
   const free=!held&&!(background&&globalThis.document?.activeElement?.closest?.(CONTROL));
   held=background=false;return free;
  }
 };
}

export function useLoadFocus(){
 const ref=useRef(null);
 return ref.current??=loadFocus();
}
