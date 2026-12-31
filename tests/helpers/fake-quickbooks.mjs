// A stand-in for Intuit's sandbox, with the parts of the QuickBooks Online API Wimblo uses. No network: pass `fetch` to
// the client. It keeps what was posted, rotates refresh tokens, honours requestid and can be told to fail.
import {randomBytes} from 'node:crypto';

export const FAKE_CLIENT={clientId:'fake-client',clientSecret:'fake-secret'};
const json=(status,body)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json'}});
const fault=(status,code,message)=>json(status,{Fault:{Error:[{code,Message:message,Detail:message}],type:'ValidationFault'}});
const account=(Id,Name,AccountType,AcctNum,Classification)=>({Id,Name,AccountType,AcctNum,Classification,Active:true,FullyQualifiedName:Name});

export function createFakeQuickBooks({realmId='9130000000000001',companyName='Sandbox Company_US_1',currency='USD'}={}){
 const state={realmId,companyName,currency,
  accounts:[account('35','Checking','Bank','1000','Asset'),account('4','Undeposited Funds','Other Current Asset','1050','Asset'),
   account('79','Contributions','Income','4000','Revenue'),account('80','Restricted Contributions','Income','4100','Revenue'),account('84','Accounts Receivable','Accounts Receivable','1100','Asset')],
  customers:[],journals:[],codes:new Map(),refresh:new Set(),access:new Set(),replies:new Map(),calls:[],faults:[],revoked:[],nextId:100};
 const issue=()=>{
  const access=`at-${randomBytes(12).toString('hex')}`,refresh=`rt-${randomBytes(12).toString('hex')}`;
  state.access.add(access);state.refresh.add(refresh);
  return json(200,{token_type:'bearer',access_token:access,refresh_token:refresh,expires_in:3600,x_refresh_token_expires_in:8726400});
 };
 const id=()=>String(state.nextId++);
 const unquote=value=>value.replace(/\\(.)/g,'$1');
 function query(text){
  if(/^select \* from Account\b/i.test(text))return {Account:state.accounts};
  const customer=/^select \* from Customer where DisplayName = '((?:\\.|[^'\\])*)'$/i.exec(text);
  if(customer)return {Customer:state.customers.filter(row=>row.DisplayName.toLowerCase()===unquote(customer[1]).toLowerCase())};
  const journal=/^select \* from JournalEntry where DocNumber = '((?:\\.|[^'\\])*)'$/i.exec(text);
  if(journal)return {JournalEntry:state.journals.filter(row=>row.DocNumber===unquote(journal[1]))};
  throw new Error(`Unsupported query: ${text}`);
 }
 async function handle(url,{method='GET',headers={},body}={}){
  const {hostname,pathname,searchParams}=new URL(url);
  const call={method,hostname,path:pathname,query:Object.fromEntries(searchParams),headers,body};state.calls.push(call);
  const index=state.faults.findIndex(item=>item.match(call));
  if(index>=0){
   const item=state.faults[index];if(!(--item.times>0))state.faults.splice(index,1);
   // `after` does the work and then loses the answer, as a dropped connection would.
   if(item.after)await route(call,pathname,searchParams);
   if(item.network)throw new TypeError('fetch failed');
   return fault(item.status,item.code,item.message);
  }
  return route(call,pathname,searchParams);
 }
 async function route(call,pathname,searchParams){
  const {method,headers,body}=call;
  if(pathname==='/oauth2/v1/tokens/bearer'){
   if(headers.Authorization!==`Basic ${Buffer.from(`${FAKE_CLIENT.clientId}:${FAKE_CLIENT.clientSecret}`).toString('base64')}`)return json(401,{error:'invalid_client'});
   const form=new URLSearchParams(body);
   if(form.get('grant_type')==='authorization_code')return state.codes.delete(form.get('code'))?issue():json(400,{error:'invalid_grant'});
   return state.refresh.delete(form.get('refresh_token'))?issue():json(400,{error:'invalid_grant'});
  }
  if(pathname==='/v2/oauth2/tokens/revoke'){state.revoked.push(JSON.parse(body).token);state.refresh.delete(JSON.parse(body).token);return new Response('',{status:200});}
  const match=/^\/v3\/company\/([^/]+)\/(.+)$/.exec(pathname);
  if(!match)return fault(404,'610','Not found');
  if(!state.access.has(String(headers.Authorization).replace('Bearer ','')))return fault(401,'3200','Token expired');
  if(match[1]!==state.realmId)return fault(403,'3100','Wrong company');
  const resource=match[2];
  if(resource.startsWith('companyinfo/'))return json(200,{CompanyInfo:{CompanyName:state.companyName}});
  if(resource==='preferences')return json(200,{Preferences:{CurrencyPrefs:{HomeCurrency:{value:state.currency}}}});
  if(resource==='query')return json(200,{QueryResponse:query(searchParams.get('query'))});
  if(method==='POST'){
   const key=`${resource}:${searchParams.get('requestid')}`,earlier=state.replies.get(key);
   if(earlier)return json(200,earlier);
   const value=JSON.parse(body);let reply;
   if(resource==='customer'){
    if(state.customers.some(row=>row.DisplayName.toLowerCase()===value.DisplayName.toLowerCase()))return fault(400,'6240','Duplicate Name Exists Error');
    const row={...value,Id:id(),Active:true};state.customers.push(row);reply={Customer:row};
   }else if(resource==='journalentry'){
    const debit=value.Line.filter(line=>line.JournalEntryLineDetail.PostingType==='Debit').reduce((sum,line)=>sum+line.Amount,0);
    const credit=value.Line.filter(line=>line.JournalEntryLineDetail.PostingType==='Credit').reduce((sum,line)=>sum+line.Amount,0);
    if(Math.round(debit*100)!==Math.round(credit*100))return fault(400,'6000','Debits and credits do not balance');
    for(const line of value.Line)if(!state.accounts.some(row=>row.Id===line.JournalEntryLineDetail.AccountRef.value&&row.Active))return fault(400,'2500','Invalid Reference Id : Accounts element');
    const row={...value,Id:id()};state.journals.push(row);reply={JournalEntry:row};
   }else return fault(404,'610','Not found');
   state.replies.set(key,reply);return json(200,reply);
  }
  return fault(404,'610','Not found');
 }
 return {state,fetch:handle,
  // What Intuit's consent page would send back to the redirect address.
  authorize(){const code=`code-${randomBytes(8).toString('hex')}`;state.codes.set(code,true);return {code,realmId:state.realmId};},
  fail(match,options){state.faults.push({match,times:1,...options});},
  // Signed amounts by account: debits positive.
  balances(){const totals={};for(const journal of state.journals)for(const line of journal.Line){const detail=line.JournalEntryLineDetail;
   totals[detail.AccountRef.value]=(totals[detail.AccountRef.value]??0)+Math.round(line.Amount*100)*(detail.PostingType==='Debit'?1:-1);}return totals;}};
}
