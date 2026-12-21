import {mayManage} from './MarketingApi.js';

const keyFor={audiences:'audienceId',templates:'templateId'};
const id=s=>typeof s==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s);
const positive=n=>Number.isSafeInteger(n)&&n>0;
const count=n=>Number.isSafeInteger(n)&&n>=0;
const text=s=>typeof s==='string'&&Boolean(s.trim());
const line=/^[^\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]*$/u;
const plain=/^[^\x00-\x09\x0b-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]+$/u;
function check(ok,message='Could not verify Marketing data.'){if(!ok)throw new Error(message);}
function base(kind){check(Object.hasOwn(keyFor,kind));return '/marketing/'+kind;}
function pageNumber(n){check(positive(n)&&n<=9999999);}
const markup=/<[\/!?A-Za-z][^>]*>/u;
function clean(value,label,limit=120,optional=false){
 if(optional&&value===null)return null;
 check(typeof value==='string'&&value.isWellFormed()&&line.test(value)&&
  (optional?!value.includes(',')&&!markup.test(value):!/[<>]/.test(value))&&value.trim().length<=limit&&(optional||text(value)),
  'Enter '+label+' on one line, up to '+limit+' characters, without '+(optional?'commas, markup':'angle brackets')+' or control characters.');
 return value.trim()||null;
}
function fields(kind,values){
 const name=clean(values.name,'a name');
 if(kind==='audiences'){
  const {partyType}=values;
  check(['all','person','organization'].includes(partyType),'Choose a party type.');
  return {name,partyType,tag:clean(values.tag,'a tag',80,true),list:clean(values.list,'a list',80,true)};
 }
 const subject=clean(values.subject,'a subject');
 const body=values.body.replaceAll('\r\n','\n');
 check(body.isWellFormed()&&plain.test(body)&&text(body)&&body.trim().length<=10000&&!markup.test(body),
  'Enter 1 to 10,000 characters of plain text without HTML, tabs or hidden controls.');
 return {name,subject,body:body.trim()};
}
const same=(row,expected)=>Object.entries(expected).every(([key,value])=>row[key]===value);
function verify(kind,row){
 check(id(row[keyFor[kind]])&&positive(row.version)&&same(row,fields(kind,row)));
 if(kind==='templates')check(['approved','draft'].includes(row.status));
}
export function definitionCommand(kind,access,row,values,approve=false){
 const path=base(kind);
 check(mayManage(access),'You do not have permission to make this change.');
 if(row)verify(kind,row);
 if(approve)check(kind==='templates'&&row?.status==='draft','Only the current draft can be approved.');
 const content=approve?{}:fields(kind,values);
 check(!row||approve||!same(row,content),'Change at least one field before saving a revision.');
 return {kind,path:path+(row?'/'+row[keyFor[kind]]:'')+(approve?'/approve':''),
  body:{requestId:crypto.randomUUID(),expectedVersion:row?.version||0,...content},row,approve};
}

export function createDefinitionsApi(client){
 return {
  async list(kind,page,signal){
   pageNumber(page);
   const data=await client.request(base(kind)+'?page='+page,{signal});
   const rows=data[kind];
   check(data.page===page&&typeof data.hasMore==='boolean'&&Array.isArray(rows)&&rows.length<=25&&(!data.hasMore||rows.length===25));
   rows.forEach(row=>verify(kind,row));
   check(new Set(rows.map(row=>row[keyFor[kind]])).size===rows.length);
   return {rows,page,hasMore:data.hasMore};
  },
  async preview(row,page,signal){
   pageNumber(page);verify('audiences',row);
   const data=await client.request(base('audiences')+'/'+row.audienceId+'/preview?version='+row.version+'&page='+page,{signal});
   const {audience,matchedCount,eligibleCount,excludedCount,sourceDigest,recipients,hasMore}=data;
   verify('audiences',audience);
   check(audience.audienceId===row.audienceId&&audience.version===row.version&&same(audience,fields('audiences',row)));
   check(data.page===page&&typeof sourceDigest==='string'&&/^[0-9a-f]{64}$/.test(sourceDigest));
   check([matchedCount,eligibleCount,excludedCount].every(count)&&matchedCount===eligibleCount+excludedCount);
   const remaining=Math.max(0,eligibleCount-25*(page-1));
   check(Array.isArray(recipients)&&recipients.length===Math.min(remaining,25)&&hasMore===(remaining>25));
   for(const item of recipients){
    check(id(item.partyId)&&id(item.contactId)&&text(item.partyName)&&text(item.email));
    check([item.partyVersion,item.contactVersion,item.consentVersion].every(positive));
   }
   for(const key of ['partyId','contactId'])check(new Set(recipients.map(r=>r[key])).size===recipients.length);
   return {audience,page,hasMore,matchedCount,eligibleCount,excludedCount,sourceDigest,recipients};
  },
  async save({kind,path,body,row,approve},signal){
   const result=await client.request(path,{method:'POST',body,signal});
   const key=keyFor[kind];
   check(result.requestId===body.requestId&&result.version===body.expectedVersion+1&&typeof result.replayed==='boolean');
   check(id(result[key])&&(!row||row[key]===result[key]));
   if(kind==='templates')check(result.status===(approve?'approved':'draft'));
   return result;
  }
 };
}

export function savedNotice({rows},{command,result}){
 const {kind,body,row,approve}=command,key=keyFor[kind];
 const current=rows.find(r=>r[key]===result[key]);
 // An exact replay can refer to a revision that has already left page one.
 if(!current)return 'Version '+result.version+' saved. Browse the latest revisions to locate the record.';
 check(current.version>=result.version);
 if(current.version>result.version)return 'Version '+result.version+' saved. A newer revision is shown.';
 check(same(current,fields(kind,approve?row:body)));
 if(kind==='templates')check(current.status===result.status);
 return kind==='audiences'?'Audience saved.':approve?'Template approved.':'Draft saved.';
}
