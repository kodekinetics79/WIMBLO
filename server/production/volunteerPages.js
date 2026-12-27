// Keyset pages for the volunteer lists, following the cursor rules in
// grantsRules.js: canonical base64url over the sort key. The cursor also carries
// a digest of the list, tenant, parent and filters, so it works nowhere else.
import {PERSISTENCE_CODES as C,persistenceFail,recordChecksum} from '../persistence/contract.js';

const invalid=message=>persistenceFail(C.INVALID,message);
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Date.parse rolls 31 February over and accepts year 0000; PostgreSQL does not.
function realInstant(value){
 const at=Date.parse(value);
 return Number.isFinite(at)&&!value.startsWith('0000')&&new Date(at).toISOString().slice(0,19)===value.slice(0,19);
}
const keys={
 time:value=>/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(value)&&realInstant(value),
 id:value=>uuid.test(value),
 number:value=>/^[1-9]\d{0,17}$/.test(value)
};
const filterRules={
 shiftId:value=>uuid.test(value)&&value.toLowerCase(),
 signupId:value=>uuid.test(value)&&value.toLowerCase(),
 status:value=>['confirmed','waitlisted','cancelled'].includes(value)&&value,
 state:value=>['pending','approved','declined'].includes(value)&&value,
 q:value=>value.trim().length<=100&&!/[\x00-\x1f\x7f]/.test(value)&&value.trim()
};

export function readPage(query={},allowed=[]){
 const filters={};
 let limit=50,cursor=null;
 for(const [name,value] of Object.entries(query)){
  if(typeof value!=='string'||!value)invalid('Unexpected volunteer query.');
  if(name==='limit'){
   if(!/^[1-9]\d{0,2}$/.test(value)||Number(value)>100)invalid('The page limit must be between 1 and 100.');
   limit=Number(value);
  }else if(name==='cursor')cursor=value;
  else{
   const parsed=allowed.includes(name)&&filterRules[name](value);
   if(typeof parsed!=='string')invalid('Unexpected volunteer query.');
   if(parsed)filters[name]=parsed;
  }
 }
 return {limit,cursor,filters};
}

export const cursorScope=(list,tenantId,opportunityId=null,shiftId=null,filters={})=>
 recordChecksum({list,tenantId,opportunityId,shiftId,filters}).slice(0,32);

export const encodeCursor=(scope,key)=>Buffer.from(JSON.stringify({s:scope,k:key})).toString('base64url');

export function decodeCursor(value,scope,kinds){
 if(value===null)return null;
 try{
  if(typeof value!=='string'||value.length>400)throw new Error('cursor');
  const bytes=Buffer.from(value,'base64url');
  if(bytes.toString('base64url')!==value)throw new Error('cursor');
  const parsed=JSON.parse(bytes.toString('utf8'));
  if(Object.keys(parsed).sort().join()!=='k,s'||parsed.s!==scope||!Array.isArray(parsed.k)||parsed.k.length!==kinds.length||
     !kinds.every((kind,index)=>typeof parsed.k[index]==='string'&&keys[kind](parsed.k[index])))throw new Error('cursor');
  return parsed.k;
 }catch{invalid('The cursor is invalid.');}
}

// Callers select limit+1 rows; the extra row only says that another page exists.
export function pageOf(rows,limit,scope,keyOf,item){
 const page=rows.slice(0,limit);
 return {items:page.map(item),nextCursor:rows.length>limit?encodeCursor(scope,keyOf(page.at(-1))):null};
}
