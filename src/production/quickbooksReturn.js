// Intuit sends the browser to /quickbooks/callback with a one-time code. It is taken into memory at once, so it does not
// stay in the address bar or history, and the signed-in Accounting export screen finishes the connection with it.
let answer=null;

export function takeQuickBooksReturn(scope=globalThis.window){
  if(scope?.location?.pathname!=='/quickbooks/callback')return;
  const query=new URLSearchParams(scope.location.search);
  answer={code:query.get('code'),state:query.get('state'),realmId:query.get('realmId'),error:query.get('error')};
  scope.history.replaceState(scope.history.state,'','/?view=fundraising');
}
takeQuickBooksReturn();
export const quickbooksReturn=()=>answer;
export const clearQuickBooksReturn=()=>{answer=null;};
