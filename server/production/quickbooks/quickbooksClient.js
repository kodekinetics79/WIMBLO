// Intuit's QuickBooks Online API, sandbox only: the production API host is deliberately not in this file.
// Every failure becomes a QuickBooksError whose message is written for the person using Wimblo. `definitive` means
// QuickBooks answered and did not take the request; without it the request may or may not have been recorded.
const URLS=Object.freeze({
 authorize:'https://appcenter.intuit.com/connect/oauth2',
 token:'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer',
 revoke:'https://developer.api.intuit.com/v2/oauth2/tokens/revoke',
 api:'https://sandbox-quickbooks.api.intuit.com/v3/company'
});
const SCOPE='com.intuit.quickbooks.accounting';
const MINOR_VERSION='75';

export class QuickBooksError extends Error{
 constructor(kind,message,{definitive=false,code=null}={}){super(message);this.name='QuickBooksError';this.kind=kind;this.definitive=definitive;this.code=code;}
}
const plain={
 6140:'QuickBooks already has an entry with this number.',
 6240:'QuickBooks already has a customer, vendor or employee with this name.',
 6200:'QuickBooks has closed the books for this date. Reopen the period in QuickBooks, or enter this change there by hand.',
 6210:'QuickBooks has closed the books for this date. Reopen the period in QuickBooks, or enter this change there by hand.',
 2500:'QuickBooks no longer has one of the chosen accounts or the customer, or it is inactive. Check the account mapping.',
 610:'QuickBooks no longer has one of the chosen accounts or the customer, or it is inactive. Check the account mapping.'
};
export const RECONNECT_MESSAGE='QuickBooks no longer accepts the connection. Connect again.';
const UNREACHABLE='QuickBooks did not answer. Nothing is lost: try again in a moment.';

async function failure(response){
 const body=await response.json().catch(()=>null),error=body?.Fault?.Error?.[0],code=error?.code?String(error.code):null;
 if(response.status===401)return new QuickBooksError('auth',RECONNECT_MESSAGE,{definitive:true});
 if(response.status===429)return new QuickBooksError('throttled','QuickBooks asked Wimblo to slow down. Wait a minute and try again.',{definitive:true});
 if(response.status>=500)return new QuickBooksError('server',UNREACHABLE);
 const said=String(error?.Detail||error?.Message||`Error ${response.status}`).replace(/\s+/g,' ').slice(0,200);
 return new QuickBooksError('rejected',plain[code]??`QuickBooks did not accept this: ${said}`,{definitive:true,code});
}

export function createQuickBooksClient({clientId,clientSecret,fetchImpl=fetch,timeoutMs=10_000}={}){
 if(!clientId||!clientSecret)throw new TypeError('QuickBooks client credentials are required.');
 const basic=`Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
 async function send(url,options){
  try{return await fetchImpl(url,{...options,redirect:'error',signal:AbortSignal.timeout(timeoutMs)});}
  catch{throw new QuickBooksError('network',UNREACHABLE);}
 }
 async function token(form){
  const response=await send(URLS.token,{method:'POST',body:new URLSearchParams(form).toString(),
   headers:{Authorization:basic,Accept:'application/json','Content-Type':'application/x-www-form-urlencoded','x-include-refresh-token-hard-expires-in':'true'}});
  const body=await response.json().catch(()=>null);
  if(response.status===400&&body?.error==='invalid_grant')throw new QuickBooksError('grant',RECONNECT_MESSAGE,{definitive:true});
  if(!response.ok||!body?.access_token||!body?.refresh_token)throw new QuickBooksError('server','QuickBooks could not confirm the connection. Try again in a moment.');
  return {accessToken:body.access_token,refreshToken:body.refresh_token,expiresIn:Number(body.expires_in)||3600,refreshExpiresIn:Number(body.x_refresh_token_expires_in)||8_640_000};
 }
 return Object.freeze({
  authorizeUrl:({redirectUri,state})=>`${URLS.authorize}?${new URLSearchParams({client_id:clientId,redirect_uri:redirectUri,response_type:'code',scope:SCOPE,state})}`,
  exchange:({code,redirectUri})=>token({grant_type:'authorization_code',code,redirect_uri:redirectUri}),
  refresh:refreshToken=>token({grant_type:'refresh_token',refresh_token:refreshToken}),
  async revoke(refreshToken){
   const response=await send(URLS.revoke,{method:'POST',headers:{Authorization:basic,Accept:'application/json','Content-Type':'application/json'},body:JSON.stringify({token:refreshToken})});
   return response.ok;
  },
  company({realmId,accessToken}){
   async function call(method,path,{params={},body}={}){
    const response=await send(`${URLS.api}/${encodeURIComponent(realmId)}/${path}?${new URLSearchParams({...params,minorversion:MINOR_VERSION})}`,
     {method,headers:{Authorization:`Bearer ${accessToken}`,Accept:'application/json',...(body?{'Content-Type':'application/json'}:{})},body:body&&JSON.stringify(body)});
    if(!response.ok)throw await failure(response);
    const result=await response.json().catch(()=>null);
    if(!result)throw new QuickBooksError('server',UNREACHABLE);
    return result;
   }
   const quote=value=>`'${String(value).replaceAll('\\','\\\\').replaceAll("'","\\'")}'`;
   const find=async(entity,where='')=>(await call('GET','query',{params:{query:`select * from ${entity}${where}`}})).QueryResponse?.[entity]??[];
   return Object.freeze({
    name:async()=>(await call('GET',`companyinfo/${encodeURIComponent(realmId)}`)).CompanyInfo?.CompanyName??'QuickBooks company',
    homeCurrency:async()=>(await call('GET','preferences')).Preferences?.CurrencyPrefs?.HomeCurrency?.value??null,
    // A company file has a few hundred accounts at most; 1,000 is the API's page limit.
    accounts:()=>find('Account',' maxresults 1000'),
    customersNamed:name=>find('Customer',` where DisplayName = ${quote(name)}`),
    journalsNumbered:number=>find('JournalEntry',` where DocNumber = ${quote(number)}`),
    createCustomer:async(value,requestid)=>(await call('POST','customer',{params:{requestid},body:value})).Customer,
    createJournal:async(value,requestid)=>(await call('POST','journalentry',{params:{requestid},body:value})).JournalEntry
   });
  }
 });
}
