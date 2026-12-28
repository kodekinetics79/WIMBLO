// A stack of cheques or cash typed in one go. Each row is posted through the ordinary single-gift route with its own
// Idempotency-Key, so the server's validation, permissions, audit and replay rules apply unchanged.
// State lives here, not in the screen, so switching fundraising tabs keeps the typed rows and their keys.
import {describeFundraisingError} from './fundraisingApi.js';
import {blankDraft,validateGiftDraft} from './fundraisingGiftDraft.js';
import {formatMoney,parseMoneyToCents,sumCents} from './fundraisingMoney.js';

export const MAX_BATCH_ROWS=200;

export const isBlankRow=row=>row.status==='draft'&&!row.donor&&!row.amount.trim()&&!row.externalRef.trim();

export function batchTotals(rows){
  const used=rows.filter(row=>!isBlankRow(row)),parsed=used.map(row=>parseMoneyToCents(row.amount));
  return {count:used.length,totalCents:sumCents(parsed.filter(item=>item.ok).map(item=>item.cents)),unreadable:parsed.filter(item=>!item.ok).length};
}

// The optional figures written on the paper stack. An empty box is not checked.
function controlProblem(rows,expected,{currency,locale}){
  const totals=batchTotals(rows),count=expected.count.trim(),total=expected.total.trim();
  if(count&&(!/^\d+$/.test(count)||Number(count)!==totals.count))return `The count does not match: you expected ${count}, the rows hold ${totals.count}. Nothing was posted.`;
  if(total){
    const parsed=parseMoneyToCents(total);
    if(!parsed.ok)return `Expected total: ${parsed.message} Nothing was posted.`;
    if(parsed.cents!==totals.totalCents)return `The total does not match: you expected ${formatMoney(parsed.cents,currency,locale)}, the rows add to ${formatMoney(totals.totalCents,currency,locale)}. Nothing was posted.`;
  }
  return '';
}

export function createGiftBatch({api,today='',newKey=()=>crypto.randomUUID()}){
  let lastId=0,state;
  const listeners=new Set();
  const row=(previous)=>({
    id:++lastId,donor:null,amount:'',externalRef:'',giftDate:previous?.giftDate??today,paymentMethod:previous?.paymentMethod??'check',designationId:previous?.designationId??'',
    status:'draft',errors:{},message:'',key:null,body:null
  });
  const fresh=()=>({rows:[row()],expected:{count:'',total:''},posting:false,result:null});
  const set=next=>{state={...state,...next};listeners.forEach(listener=>listener());};
  const patchRow=(id,patch)=>set({rows:state.rows.map(item=>item.id===id?{...item,...patch}:item)});
  state=fresh();

  // Posted rows are history, an unconfirmed row may already be a gift, and nothing moves while posting.
  const editable=item=>item&&!state.posting&&(item.status==='draft'||item.status==='failed');

  const draftOf=item=>({...blankDraft(),donor:item.donor,giftDate:item.giftDate,amount:item.amount,paymentMethod:item.paymentMethod,externalRef:item.externalRef,
    allocations:[{designationId:item.designationId,amount:item.amount}]});

  async function post(options){
    if(state.posting)return;
    const pending=state.rows.filter(item=>item.status!=='posted'&&!isBlankRow(item));
    if(!pending.length)return;
    // An unconfirmed row is sent again exactly as it was; everything else is checked before anything is sent.
    const checked=new Map(pending.filter(item=>item.status!=='unknown').map(item=>[item.id,validateGiftDraft(draftOf(item),options)]));
    const rows=state.rows.map(item=>checked.has(item.id)?{...item,errors:checked.get(item.id).errors}:item);
    const invalid=rows.filter(item=>checked.has(item.id)&&!checked.get(item.id).ok).map(item=>item.id);
    const problem=invalid.length?`Fix ${invalid.length===1?'row':'rows'} ${invalid.join(', ')}. Nothing was posted.`:controlProblem(rows,state.expected,options);
    const result={problem,posted:[],failed:[],unknown:[],notSent:[]};
    if(problem){set({rows,result});return;}
    set({rows,posting:true,result:null});
    let stopped=false;
    for(const {id,status} of pending){
      if(stopped){result[status==='unknown'?'unknown':'notSent'].push(id);continue;}
      const current=state.rows.find(item=>item.id===id);
      const body=status==='unknown'?current.body:checked.get(id).payload;
      // Same body, same key: a retry replays. A changed body needs a new key.
      const key=current.key&&JSON.stringify(current.body)===JSON.stringify(body)?current.key:newKey();
      patchRow(id,{status:'sending',key,body,message:''});
      try{
        await api.createGift(body,key);
        patchRow(id,{status:'posted'});result.posted.push(id);
      }catch(error){
        const described=describeFundraisingError(error);
        // Only these answers come from the recording step itself. After a lost answer, nothing else settles the row.
        const settled=[400,404,409].includes(error?.status);
        const unknown=!settled&&(status==='unknown'||!error?.status||error.status>=500);
        patchRow(id,{status:unknown?'unknown':'failed',message:described.message||'The request was interrupted.'});
        result[unknown?'unknown':'failed'].push(id);
        stopped=!settled;
      }
    }
    set({posting:false,result});
  }

  return Object.freeze({
    get:()=>state,
    subscribe(listener){listeners.add(listener);return()=>listeners.delete(listener);},
    post,
    addRow(){
      if(state.posting||state.rows.length>=MAX_BATCH_ROWS)return null;
      const next=row(state.rows.at(-1));
      set({rows:[...state.rows,next]});
      return next.id;
    },
    setRow(id,patch){
      if(editable(state.rows.find(item=>item.id===id)))patchRow(id,{...patch,status:'draft',errors:{},message:''});
    },
    removeRow(id){
      const item=state.rows.find(entry=>entry.id===id);
      if(!item||state.posting||item.status==='posted')return;
      const rest=state.rows.filter(entry=>entry.id!==id);
      set({rows:rest.length?rest:[row(item)],result:null});
    },
    setExpected(name,value){if(!state.posting)set({expected:{...state.expected,[name]:value}});},
    unposted:()=>state.rows.filter(item=>item.status!=='posted'&&!isBlankRow(item)).length,
    reset(){if(!state.posting)set(fresh());}
  });
}
