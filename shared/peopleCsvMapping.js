// Shared bounded CSV/header parsing; no Node, persistence or browser state dependencies.
export const IMPORT_LIMITS=Object.freeze({maxBytes:1024*1024,maxRows:1000,maxColumns:64,maxCellBytes:4096,maxHeaderBytes:256});
export const DEFAULT_PEOPLE_MAPPING=Object.freeze({externalKey:'external_key',displayName:'display_name',firstName:'first_name',lastName:'last_name'});
export const PEOPLE_IMPORT_FIELDS=Object.freeze({externalKey:'External key',displayName:'Display name',firstName:'First name',lastName:'Last name'});
const encoder=new TextEncoder(),byteLength=value=>encoder.encode(value).length;
const fail=message=>{throw new Error(message);};
const validHeader=value=>typeof value==='string'&&Boolean(value.trim())&&byteLength(value)<=IMPORT_LIMITS.maxHeaderBytes&&!/[\x00-\x1f\x7f-\x9f]/u.test(value);

function parseCells(source){
 const rows=[];let row=[],cell='',quoted=false,afterQuote=false;
 for(let index=0;index<source.length;index++){
  const char=source[index];
  if(char==='\0')fail('CSV contains a NUL byte.');
  if(quoted){
   if(char==='"'){
    if(source[index+1]==='"'){cell+='"';index++;}
    else {quoted=false;afterQuote=true;}
   }else cell+=char;
   continue;
  }
  if(afterQuote&&char!==','&&char!=='\n'&&char!=='\r')fail('CSV quote is malformed.');
  if(char==='"'){if(cell.length||afterQuote)fail('CSV quote is malformed.');quoted=true;continue;}
  if(char===','){row.push(cell);cell='';afterQuote=false;continue;}
  if(char==='\n'||char==='\r'){
   if(char==='\r'&&source[index+1]==='\n')index++;
   row.push(cell);cell='';afterQuote=false;
   if(row.some(value=>value!==''))rows.push(row);
   row=[];
   continue;
  }
  cell+=char;
 }
 if(quoted)fail('CSV quote is malformed.');
 if(cell||row.length){row.push(cell);if(row.some(value=>value!==''))rows.push(row);}
 return rows;
}

export function readPeopleCsv(source){
 if(typeof source!=='string')fail('CSV text is required.');
 if(source.includes('\uFFFD'))fail('CSV encoding is invalid.');
 const byteCount=byteLength(source);
 if(byteCount<1||byteCount>IMPORT_LIMITS.maxBytes)fail('CSV byte limit was exceeded.');
 const matrix=parseCells(source);
 if(!matrix.length)fail('CSV header is required.');
 if(matrix[0].length>IMPORT_LIMITS.maxColumns||matrix[0].some(value=>!validHeader(value)))fail('CSV headers are invalid or exceed their byte limit.');
 const headers=matrix[0].map(value=>value.trim());
 if(new Set(headers).size!==headers.length)fail('CSV headers must be distinct.');
 if(matrix.length-1>IMPORT_LIMITS.maxRows)fail('CSV row limit was exceeded.');
 for(const row of matrix.slice(1))if(row.some(value=>byteLength(value)>IMPORT_LIMITS.maxCellBytes))fail('CSV cell limit was exceeded.');
 return {headers,matrix,byteCount};
}

export function normalizePeopleMapping(mapping=DEFAULT_PEOPLE_MAPPING,headers=null){
 const fields=Object.keys(DEFAULT_PEOPLE_MAPPING);
 if(!mapping||typeof mapping!=='object'||Array.isArray(mapping)||Object.keys(mapping).length!==fields.length||Object.keys(mapping).some(field=>!Object.hasOwn(DEFAULT_PEOPLE_MAPPING,field)))fail('CSV mapping must select exactly the four supported people fields.');
 const selected=fields.map(field=>{
  if(!Object.hasOwn(mapping,field)||!validHeader(mapping[field]))fail('CSV mapping requires a bounded header for every people field.');
  const header=mapping[field].trim();
  if(headers&&!headers.includes(header))fail('CSV mapping references an unknown or missing header.');
  return [field,header];
 });
 if(new Set(selected.map(([,header])=>header)).size!==fields.length)fail('CSV mapping must use a different header for each field.');
 return Object.fromEntries(selected);
}
