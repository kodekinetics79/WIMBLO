import {useRef} from 'react';

// A finished load may move keyboard focus to its result only if the person has not moved since it started.
const CONTROL=':is(button,a[href],input,select,textarea,summary)';

export function loadFocus(){
 let from,at,box,drawn=false,held=false,background=false;
 // A dialog that has since closed hands focus back by itself.
 const moved=since=>{const active=globalThis.document?.activeElement;return Boolean(since&&active!==since&&box?.isConnected!==false&&active?.closest?.(CONTROL));};
 return {
  // Call as a load starts. Pass false after a save: the closing dialog moves focus itself.
  start(compare=true){
   from=compare?globalThis.document?.activeElement:undefined;box=from?.closest?.('dialog');at=undefined;held=background=false;
  },
  // Call as a background recheck starts: nobody asked, so a control the person is still on keeps focus.
  // Checked in the focus effect, after rendering, so a control the recheck removed does not count.
  // True means the person is on a control now, so its removal needs somewhere for focus to go.
  keep(){from=at=undefined;held=false;background=true;return Boolean(globalThis.document?.activeElement?.closest?.(CONTROL));},
  // Call when the response arrives, before showing it. False means the person is on another control.
  settle(){
   if(from===undefined)return !held;
   held=moved(from);at=from&&globalThis.document?.activeElement;box=at?.closest?.('dialog')??(box?.isConnected?box:undefined);drawn=false;
   from=undefined;return !held;
  },
  // Runs on every render. The result is drawn a moment after the response, so a control reached in between counts too.
  // By the next render that is over: what the person does later is not about this load.
  render(){if(drawn)at=undefined;drawn=true;},
  // Call from the focus effect. The verdict counts once, so later messages take focus as before.
  claim(){
   const free=!held&&!moved(at)&&!(background&&globalThis.document?.activeElement?.closest?.(CONTROL));
   at=undefined;held=background=false;return free;
  }
 };
}

export function useLoadFocus(){
 const ref=useRef(null),hold=ref.current??=loadFocus();
 hold.render();
 return hold;
}
