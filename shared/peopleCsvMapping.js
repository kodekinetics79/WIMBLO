// Shared bounded CSV/header parsing; no Node, persistence or browser state dependencies.
// maxRows applies to people; the other record types are written row by row and keep maxOtherRows.
export const IMPORT_LIMITS=Object.freeze({maxBytes:4*1024*1024,maxRows:10000,maxOtherRows:1000,maxColumns:64,maxCellBytes:4096,maxHeaderBytes:256});
export const DEFAULT_PEOPLE_MAPPING=Object.freeze({externalKey:'external_key',displayName:'display_name',firstName:'first_name',lastName:'last_name'});
export const PEOPLE_IMPORT_FIELDS=Object.freeze({externalKey:'External key',displayName:'Display name',firstName:'First name',lastName:'Last name'});
const encoder=new TextEncoder(),byteLength=value=>encoder.encode(value).length;
const fail=message=>{throw new Error(message);};
const validHeader=value=>typeof value==='string'&&Boolean(value.trim())&&byteLength(value)<=IMPORT_LIMITS.maxHeaderBytes&&!/[\x00-\x1f\x7f-\x9f]/u.test(value);

// The limits are checked while reading: a matrix built first can exhaust memory on millions of short rows.
function parseCells(source){
 const rows=[];let row=[],cell='',quoted=false,afterQuote=false;
 const addCell=()=>{
  if(row.length===IMPORT_LIMITS.maxColumns)fail(rows.length?'CSV column limit was exceeded.':'CSV headers are invalid or exceed their byte limit.');
  row.push(cell);
 };
 const addRow=()=>{
  if(rows.length>IMPORT_LIMITS.maxRows)fail('CSV row limit was exceeded.');
  rows.push(row);
 };
 for(let index=0;index<source.length;index++){
  const char=source[index];
  if(char==='\0')fail('CSV contains a NUL byte.');
  if(cell.length>IMPORT_LIMITS.maxCellBytes)fail('CSV cell limit was exceeded.');
  if(quoted){
   if(char==='"'){
    if(source[index+1]==='"'){cell+='"';index++;}
    else {quoted=false;afterQuote=true;}
   }else cell+=char;
   continue;
  }
  if(afterQuote&&char!==','&&char!=='\n'&&char!=='\r')fail('CSV quote is malformed.');
  if(char==='"'){if(cell.length||afterQuote)fail('CSV quote is malformed.');quoted=true;continue;}
  if(char===','){addCell();cell='';afterQuote=false;continue;}
  if(char==='\n'||char==='\r'){
   if(char==='\r'&&source[index+1]==='\n')index++;
   const nonblank=row.length>0||cell.length>0||afterQuote;
   addCell();cell='';afterQuote=false;
   if(nonblank)addRow();
   row=[];
   continue;
  }
  cell+=char;
 }
 if(quoted)fail('CSV quote is malformed.');
 if(cell||row.length||afterQuote){addCell();addRow();}
 return rows;
}

export function readPeopleCsv(source){
 if(typeof source!=='string')fail('CSV text is required.');
 if(source.includes('\uFFFD'))fail('CSV encoding is invalid.');
 const byteCount=byteLength(source);
 if(byteCount<1||byteCount>IMPORT_LIMITS.maxBytes)fail('CSV byte limit was exceeded.');
 // A BOM precedes the first field, including a quoted header. Hash and count the original input.
 const matrix=parseCells(source.startsWith('\uFEFF')?source.slice(1):source);
 if(!matrix.length)fail('CSV header is required.');
 if(matrix[0].some(value=>!validHeader(value)))fail('CSV headers are invalid or exceed their byte limit.');
 const headers=matrix[0].map(value=>value.trim());
 if(new Set(headers).size!==headers.length)fail('CSV headers must be distinct.');
 for(const row of matrix.slice(1))if(row.some(value=>byteLength(value)>IMPORT_LIMITS.maxCellBytes))fail('CSV cell limit was exceeded.');
 return {headers,matrix,byteCount};
}

export const ENTITY_MAPPINGS=Object.freeze({
 people:DEFAULT_PEOPLE_MAPPING,
 organizations:Object.freeze({externalKey:'external_key',displayName:'display_name',legalName:'legal_name'}),
 contacts:Object.freeze({externalKey:'external_key',partyType:'party_type',partyExternalKey:'party_external_key',type:'type',value:'value'}),
 relationships:Object.freeze({externalKey:'external_key',fromPartyType:'from_party_type',fromPartyExternalKey:'from_party_external_key',toPartyType:'to_party_type',toPartyExternalKey:'to_party_external_key',type:'type',effectiveFrom:'effective_from'})
});
export const ENTITY_FIELD_LABELS=Object.freeze({
 people:PEOPLE_IMPORT_FIELDS,
 organizations:Object.freeze({externalKey:'External key',displayName:'Display name',legalName:'Legal name'}),
 contacts:Object.freeze({externalKey:'External key',partyType:'Party type',partyExternalKey:'Party external key',type:'Contact type',value:'Contact value'}),
 relationships:Object.freeze({externalKey:'External key',fromPartyType:'From party type',fromPartyExternalKey:'From party external key',toPartyType:'To party type',toPartyExternalKey:'To party external key',type:'Relationship type',effectiveFrom:'Effective from'})
});

export function normalizeEntityMapping(entityType,mapping,headers=null){
 if(typeof entityType!=='string'||!Object.hasOwn(ENTITY_MAPPINGS,entityType))fail('Invalid CSV record type.');
 const expected=ENTITY_MAPPINGS[entityType],fields=Object.keys(expected);
 if(!mapping||typeof mapping!=='object'||Array.isArray(mapping)||Object.keys(mapping).length!==fields.length||Object.keys(mapping).some(field=>!Object.hasOwn(expected,field)))
  fail(entityType==='people'?'CSV mapping must select exactly the four supported people fields.':'CSV mapping must select exactly the supported fields.');
 const selected=fields.map(field=>{
  if(!Object.hasOwn(mapping,field)||!validHeader(mapping[field]))fail('CSV mapping requires a bounded header for every '+(entityType==='people'?'people ':'')+'field.');
  const header=mapping[field].trim();
  if(headers&&!headers.includes(header))fail('CSV mapping references an unknown or missing header.');
  return [field,header];
 });
 if(new Set(selected.map(([,header])=>header)).size!==fields.length)fail('CSV mapping must use a different header for each field.');
 return Object.fromEntries(selected);
}

// Column names other systems commonly use. The template name always wins and every choice can be changed.
const COLUMN_ALIASES=Object.freeze({
 people:{
  externalKey:['lgl constituent id','constituent id','donor id','contact id','supporter id','constituent number','account number','record id','id'],
  displayName:['full name','constituent name','donor name','contact name','name'],
  firstName:['first name','first','given name'],
  lastName:['last name','last','surname','family name']
 },
 organizations:{
  externalKey:['account id','organization id','constituent id','donor id','account number','record id','id'],
  displayName:['organization name','organisation name','account name','company name','name'],
  legalName:['legal name']
 }
});
const plainName=value=>value.toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');

export function suggestColumns(entityType,headers){
 const used=new Set(),aliases=COLUMN_ALIASES[entityType]??{};
 const fields=Object.entries(ENTITY_MAPPINGS[entityType]);
 const chosen=Object.fromEntries(fields.map(([field,name])=>{
  if(!headers.includes(name))return [field,''];
  used.add(name);return [field,name];
 }));
 for(const [field,name] of fields){
  if(chosen[field])continue;
  for(const alias of [name,...(aliases[field]??[])]){
   const header=headers.find(value=>!used.has(value)&&plainName(value)===plainName(alias));
   if(header){chosen[field]=header;used.add(header);break;}
  }
 }
 return chosen;
}

export function normalizePeopleMapping(mapping=DEFAULT_PEOPLE_MAPPING,headers=null){
 return normalizeEntityMapping('people',mapping,headers);
}

// Carry column names separately from the untouched file and keep them out of URLs.
export function encodeColumnMapping(mapping){
 const bytes=encoder.encode(JSON.stringify(mapping));
 if(bytes.length>4096)fail('CSV mapping is too large.');
 return btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
}

// Compare the server's interpretation with the selection before approving any writes.
export async function expectedMappingSha256(kind,selection,headers){
 const mapping=normalizeEntityMapping(kind,selection,headers);
 if(kind==='organizations'&&!headers.includes('existing_party_id')&&JSON.stringify(mapping)===JSON.stringify(ENTITY_MAPPINGS.organizations)){
  mapping.existingPartyId='existing_party_id';
 }
 const bytes=await globalThis.crypto.subtle.digest('SHA-256',encoder.encode(JSON.stringify(mapping)));
 return Array.from(new Uint8Array(bytes),byte=>byte.toString(16).padStart(2,'0')).join('');
}
