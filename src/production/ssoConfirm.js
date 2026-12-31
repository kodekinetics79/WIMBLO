// Confirming a sign-in by single sign-on. The provider is a full page away, so it happens in a new tab and the open
// page, with whatever is typed on it, stays put. The new tab only carries the provider's answer back: the open page
// finishes the sign-in itself, and the server decides whether that sign-in is recent enough.
export const SSO_MESSAGES=Object.freeze({
 expired:'That sign-in took too long or was started in another browser. Start again.',
 changed:'Single sign-on settings changed while you were signing in. Start again.',
 off:'Single sign-on is turned off for your organization. Sign in with your password.',
 provider:'Your provider’s answer could not be verified. Try again, or ask your workspace owner to test the setup.',
 email_unverified:'Your provider did not confirm your email address, so Wimblo could not sign you in.',
 domain:'That account’s email domain is not set up for this workspace.',
 no_account:'There is no active Wimblo account for that email in this workspace. Ask your workspace owner for an invitation.',
 mismatch:'That email is linked to a different account at your provider. Ask your workspace owner to unlink it.',
});

const CHANNEL='wimblo-sso-confirm',KEY='wimblo-sso-confirm';
const ID=/^[0-9a-f-]{36}$/;
export const confirmHref=id=>`/#sso-confirm=${id}`;

// Null unless this tab was opened to confirm a sign-in: `result` is null on the way to the provider, and what it said on
// the way back. Changes nothing, so it can be asked again.
export function readSsoConfirm(target=window){
 const found=new URLSearchParams(target.location.hash.slice(1));
 const asked=found.get('sso-confirm');
 if(asked!==null)return ID.test(asked)?{id:asked,result:null}:null;
 let id;try{id=target.sessionStorage.getItem(KEY);}catch{return null;}
 if(!id)return null;
 const challengeToken=found.get('sso-mfa'),error=found.get('sso-error');
 return {id,result:challengeToken?{challengeToken}:error?{error}:found.get('sso-enroll')?{setup:true}:{done:true}};
}

// Remembers why the tab is away, or forgets once it is back, and clears the address.
export function keepSsoConfirm({id,result},target=window){
 if(result)target.sessionStorage.removeItem(KEY);else target.sessionStorage.setItem(KEY,id);
 target.history.replaceState(target.history.state,'',target.location.pathname+(target.location.search||''));
}

export function reportSsoConfirm(id,result){
 const channel=new BroadcastChannel(CHANNEL);
 channel.postMessage({id,result});channel.close();
}

export function listenForSsoConfirm(id,handler){
 if(typeof BroadcastChannel==='undefined')return ()=>{};
 const channel=new BroadcastChannel(CHANNEL);
 channel.onmessage=({data})=>{if(data?.id===id&&data.result)handler(data.result);};
 return ()=>channel.close();
}
