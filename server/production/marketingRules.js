import {PERSISTENCE_CODES,canonicalJson,persistenceFail,sha256} from '../persistence/contract.js';

export const CHANNELS=Object.freeze(['Email','SMS','Mail']);
export const PURPOSES=Object.freeze(['Marketing','Transactional']);
export const MERGE_FIELDS=Object.freeze(['display_name','first_name','last_name']);
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail=message=>persistenceFail(PERSISTENCE_CODES.INVALID,message);
const conflict=message=>persistenceFail(PERSISTENCE_CODES.CONFLICT,message);
export const isUuid=value=>typeof value==='string'&&UUID.test(value);
export const uid=(value,label)=>{if(!isUuid(value))fail(`${label} is invalid.`);return value.toLowerCase();};
export const optionalUid=(value,label)=>value===undefined||value===null?null:uid(value,label);
export const text=(value,label,max)=>{const out=typeof value==='string'?value.trim():'';if(!out||out.length>max)fail(`${label} must contain between 1 and ${max} characters.`);return out;};
export const optionalText=(value,label,max)=>value===undefined||value===null?null:text(value,label,max);
export const oneOf=(value,allowed,label)=>{if(!allowed.includes(value))fail(`${label} is invalid.`);return value;};
export const version=value=>{if(!Number.isSafeInteger(value)||value<1)fail('Version must be a positive integer.');return value;};
export const idempotencyKey=value=>{const out=typeof value==='string'?value.trim():'';if(!out||out.length>200||/[\u0000-\u001f\u007f]/.test(out))fail('An Idempotency-Key header of 1 to 200 printable characters is required.');return out;};
export const isoInstant=value=>{if(typeof value!=='string'||Number.isNaN(Date.parse(value))||new Date(value).toISOString()!==value)fail('Timestamp must be a canonical ISO instant.');return value;};
export const digest=value=>sha256(canonicalJson(value));
export const mergeFieldsOf=body=>{const values=[...String(body).matchAll(/\{\{\s*([a-z_]+)\s*\}\}/g)].map(match=>match[1]);for(const field of values)if(!MERGE_FIELDS.includes(field))fail(`Merge field ${field} is not approved.`);return [...new Set(values)].sort();};
export const renderTemplate=(body,party)=>String(body).replace(/\{\{\s*([a-z_]+)\s*\}\}/g,(_,field)=>field==='display_name'?party.displayName:field==='first_name'?(party.firstName??party.displayName):field==='last_name'?(party.lastName??''):'');
export const normalizeCriteria=input=>{
 if(!input||typeof input!=='object'||Array.isArray(input))fail('Audience criteria must be an object.');
 const allowed=new Set(['partyType','partyStatus','search']);
 for(const key of Object.keys(input))if(!allowed.has(key))fail(`Audience criterion ${key} is not approved.`);
 const out={
  ...(input.partyType===undefined?{}:{partyType:oneOf(input.partyType,['person','organization'],'Party type')}),
  ...(input.partyStatus===undefined?{}:{partyStatus:oneOf(input.partyStatus,['active','inactive','merged'],'Party status')}),
  ...(input.search===undefined?{}:{search:text(input.search,'Search',100)})
 };
 for(const [key,value] of Object.entries(out))if(value==='')fail(`Audience criterion ${key} is empty.`);
 return out;
};
export const assertCampaignTransition=(from,to)=>{
 if(from==='draft'&&['prepared','cancelled'].includes(to))return;
 if(from==='prepared'&&['executing','provider_disabled','cancelled'].includes(to))return;
 if(from==='executing'&&['test_handoff_recorded','provider_disabled','completed','failed','reconciliation_required'].includes(to))return;
 conflict(`Campaign cannot move from ${from} to ${to}.`);
};
