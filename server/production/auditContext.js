import {AsyncLocalStorage} from 'node:async_hooks';

const storage=new AsyncLocalStorage();
export const runWithAuditSession=(session,fn)=>storage.run(session,fn);
export const currentAuditSession=()=>storage.getStore()??null;
// A change made through an API key says which key, as well as whose it is.
export const madeWithKey=details=>{const apiKeyId=currentAuditSession()?.apiKeyId;return apiKeyId?{...details,apiKeyId}:details;};
