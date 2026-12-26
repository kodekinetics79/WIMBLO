// Existing amounts are in hundredths. A nonstandard scale requires an explicit
// marker on both the saved record and the request. Never guess a legacy unit.
const supported=new Set(Intl.supportedValuesOf('currency'));
const scales=new Map([
 ...['JPY','KRW','CLP','VND'].map(code=>[code,0]),
 ...['KWD','BHD','OMR','JOD','TND','LYD'].map(code=>[code,3])
]);
export function salesScale(code){
 if(!supported.has(code))return null;
 if(!scales.has(code)){
  const digits=new Intl.NumberFormat('en',{style:'currency',currency:code}).resolvedOptions().maximumFractionDigits;
  scales.set(code,digits===2?2:null);
 }
 return scales.get(code);
}
export function isSalesCurrency(code,scale){
 const digits=salesScale(code);
 return digits!==null&&digits===(scale??2);
}
// Fundraising and grants store and show hundredths, so only two-decimal currencies can be chosen.
export const TWO_DECIMAL_CURRENCY='Choose a currency that uses two decimal places.';
export function salesScaleFields(code){
 const scale=salesScale(code);
 return scale===0||scale===3?{currencyScale:scale}:{};
}
export function parseSalesAmount(text,code){
 const scale=salesScale(code);
 if(scale===null||typeof text!=='string'||text.length>40)return null;
 const match=/^(\d+)(?:\.(\d+))?$/.exec(text.trim());
 if(!match||(match[2]?.length??0)>scale)return null;
 const units=Number(match[1]+(match[2]??'').padEnd(scale,'0'));
 return Number.isSafeInteger(units)?units:null;
}
export function formatSalesAmount(value,code){
 const scale=salesScale(code);
 if(scale===null||!(typeof value==='bigint'||Number.isSafeInteger(value)||typeof value==='string'&&/^\d+$/.test(value))||value<0)throw new RangeError('Invalid Sales amount');
 const digits=String(value).padStart(scale+1,'0');
 return scale===0?digits:digits.slice(0,-scale)+'.'+digits.slice(-scale);
}
