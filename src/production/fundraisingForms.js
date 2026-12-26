// Validation for declarative field specs. A spec is {name,label,type,required,options,help,maxLength,min,max,value,mustBeTrue,validate}.
// Types: text, textarea, date, select, money, number (whole numbers), checkbox, donor.
// `when(values)` hides a field, and skips its validation, until the other values call for it.
import {toLocal} from './workspaceTime.js';
import {parseMoneyToCents} from './fundraisingMoney.js';
import {lower,resolveTerms} from '../../shared/organizationWording.js';

export const todayIso=()=>new Date().toISOString().slice(0,10);
// The calendar day in the workspace time zone, which the server uses for its "not in the future" checks.
export const todayIn=timeZone=>toLocal(new Date().toISOString(),timeZone).slice(0,10);

const realDate=text=>{
  if(!/^\d{4}-\d{2}-\d{2}$/.test(text))return false;
  const date=new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime())&&date.toISOString().slice(0,10)===text;
};

export const initialValuesOf=fields=>Object.fromEntries(fields.map(spec=>[
  spec.name,spec.type==='checkbox'?Boolean(spec.value):spec.type==='donor'?spec.value??null:spec.value??(spec.type==='date'&&spec.defaultToday?todayIso():'')
]));

export const shownFields=(fields,values)=>fields.filter(spec=>!spec.when||spec.when(values));

export function validateFields(specs,values,terms=resolveTerms()){
  const fields=shownFields(specs,values);
  const errors={},clean={};
  for(const spec of fields){
    const raw=values[spec.name];
    if(spec.type==='checkbox'){
      if(spec.mustBeTrue&&raw!==true)errors[spec.name]=typeof spec.mustBeTrue==='string'?spec.mustBeTrue:'Confirm to continue.';
      clean[spec.name]=raw===true;
      continue;
    }
    if(spec.type==='donor'){
      if(!raw?.partyId){if(spec.required)errors[spec.name]=`Choose the ${lower(terms.donor.singular)}.`;clean[spec.name]=null;}else clean[spec.name]=raw;
      continue;
    }
    const text=typeof raw==='string'?raw.trim():typeof raw==='number'?String(raw):'';
    if(!text){
      if(spec.required)errors[spec.name]=spec.requiredMessage??`${spec.label} is required.`;
      clean[spec.name]=spec.type==='money'?null:'';
      continue;
    }
    if(spec.maxLength&&text.length>spec.maxLength){errors[spec.name]=`Use ${spec.maxLength} characters or fewer.`;continue;}
    if(spec.type==='date'){
      if(!realDate(text)){errors[spec.name]='Enter a real date.';continue;}
      if(spec.min&&text<spec.min){errors[spec.name]=`Use ${spec.min} or later.`;continue;}
      if(spec.max&&text>spec.max){errors[spec.name]=`Use ${spec.max} or earlier.`;continue;}
    }
    if(spec.type==='money'){
      const parsed=parseMoneyToCents(text,{allowZero:Boolean(spec.allowZero)});
      if(!parsed.ok){errors[spec.name]=parsed.message;continue;}
      clean[spec.name]=parsed.cents;
      continue;
    }
    if(spec.type==='number'){
      if(!/^\d{1,9}$/.test(text)){errors[spec.name]='Enter a whole number.';continue;}
      const number=Number(text);
      if((spec.min!==undefined&&number<spec.min)||(spec.max!==undefined&&number>spec.max)){errors[spec.name]=`Enter a number from ${spec.min} to ${spec.max}.`;continue;}
      clean[spec.name]=number;
      continue;
    }
    clean[spec.name]=text;
  }
  for(const spec of fields){
    if(errors[spec.name]||typeof spec.validate!=='function')continue;
    const message=spec.validate(clean[spec.name],clean);
    if(message)errors[spec.name]=message;
  }
  return {errors,values:clean,ok:!Object.keys(errors).length};
}

// Keeps only the entries whose value differs from the saved record (PATCH bodies are partial).
export function changedOnly(saved,next,keys){
  const body={};
  for(const key of keys)if((saved[key]??null)!==(next[key]??null))body[key]=next[key]??null;
  return body;
}
