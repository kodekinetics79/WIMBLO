// Text messaging rules shared by the server and the browser: numbers, length, cost, keywords and quiet hours.
export const MAX_SMS=1600;
export const toE164=(value,countryCode='1')=>{
 const raw=String(value??'').trim();
 if(!raw||/[^0-9+()\-. ]/.test(raw))return null;
 let digits=raw.replace(/[^0-9]/g,'');
 const international=raw.startsWith('+')||raw.startsWith('00');
 if(raw.startsWith('00'))digits=digits.slice(2);
 if(!international){
  // A national number. North American numbers may be written with the leading 1.
  if(countryCode==='1'){
   if(digits.length===11&&digits.startsWith('1'))digits=digits.slice(1);
   if(digits.length!==10)return null;
  }else digits=digits.replace(/^0/,'');
  if(digits.length<6)return null;
  digits=countryCode+digits;
 }
 return /^[1-9][0-9]{6,14}$/.test(digits)?`+${digits}`:null;
};

const GSM=new Set("@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà");
const EXTENDED=new Set('^{}\\[~]|€\f');
export function segments(text){
 const value=String(text??'');
 let units=0,gsm=true;
 for(const character of value){
  if(GSM.has(character))units+=1;else if(EXTENDED.has(character))units+=2;else{gsm=false;break;}
 }
 if(!gsm)units=value.length;
 const [single,part]=gsm?[160,153]:[70,67];
 return {encoding:gsm?'GSM-7':'UCS-2',units,count:units===0?0:units<=single?1:Math.ceil(units/part)};
}
export function estimate(text,recipients,priceMicros){
 const {encoding,count}=segments(text),totalSegments=count*recipients;
 return {encoding,segments:count,recipients,totalSegments,costMicros:totalSegments*priceMicros};
}

const WORDS={stop:['stop','stopall','unsubscribe','cancel','end','quit','revoke','optout','opt-out','opt out'],start:['start','unstop'],help:['help','info']};
export function keywordOf(body){
 const word=String(body??'').trim().replace(/[.!]+$/,'').trim().toLowerCase();
 return Object.keys(WORDS).find(kind=>WORDS[kind].includes(word))??null;
}
export const withStopNotice=body=>/\b(reply|text)\s+STOP\b/i.test(body)?body:`${body}\nReply STOP to opt out.`;

// start and end are minutes after midnight in the workspace time zone. The end is the first minute that is allowed.
export function quietAt(at,timeZone,{start,end}){
 if(start===end)return false;
 const parts=new Intl.DateTimeFormat('en-GB',{timeZone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(at);
 const value=type=>Number(parts.find(part=>part.type===type).value);
 const minute=value('hour')*60+value('minute');
 return start<end?minute>=start&&minute<end:minute>=start||minute<end;
}
