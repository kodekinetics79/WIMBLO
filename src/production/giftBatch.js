// A stack of cheques or cash typed in one go. Each row is posted through the ordinary single-gift route with its own
// Idempotency-Key, so the server's validation, permissions, audit and replay rules apply unchanged.
// State lives here, not in the screen, so leaving the screen keeps the typed rows and their keys (see giftBatchStore.js).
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

// Where focus goes when a row is removed: the next row that can still be worked on, else the one before, else Add row.
export function focusAfterRemove(rows,id){
  if(rows.length<2)return null;
  const at=rows.findIndex(row=>row.id===id),open=row=>row.status!=='posted';
  const next=rows.slice(at+1).find(open)??rows.slice(0,at).reverse().find(open);
  return next?rowFocus(next):'fr-batch-add';
}
export const rowFocus=row=>`fr-batch-${row.id}-${row.status==='unknown'?'remove':row.donor?'amount':'donor'}`;

export function createGiftBatch({api,today='',newKey=()=>crypto.randomUUID()}){
  const day=typeof today==='function'?today:()=>today;
  let held=false;
  let lastId=0,state,stopRequested=false;
  const listeners=new Set();
  const row=(previous)=>({
    // Only a date someone typed is carried down; otherwise a new row is dated the day it is made.
    id:++lastId,donor:null,amount:'',externalRef:'',giftDate:previous?.dated?previous.giftDate:day(),dated:Boolean(previous?.dated),paymentMethod:previous?.paymentMethod??'check',designationId:previous?.designationId??'',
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
    if(state.posting||held)return;
    stopRequested=false;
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
      if(stopped||stopRequested){result[status==='unknown'?'unknown':'notSent'].push(id);continue;}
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
        // "Not recorded" needs a readable refusal. A lost, unreadable or timed-out answer is not one.
        const refused=error?.status>=400&&error.status<500&&error.status!==408&&error.code!=='UNREADABLE_RESPONSE';
        // After a lost answer only the server confirming the gift settles the row: a refusal cannot be told apart from
        // one made before the Idempotency-Key lookup, or while the first request was still running.
        const unknown=status==='unknown'||!refused;
        patchRow(id,{status:unknown?'unknown':'failed',message:described.message||'The request was interrupted.'});
        result[unknown?'unknown':'failed'].push(id);
        stopped=!refused||![400,404,409].includes(error.status);
      }
    }
    set({posting:false,result});
  }

  return Object.freeze({
    get:()=>state,
    subscribe(listener){listeners.add(listener);return()=>listeners.delete(listener);},
    post,
    // Send nothing further; the row already in flight still records its outcome.
    stop(){stopRequested=true;},
    // While someone is signing out, the run stops and Post does nothing.
    hold(){held=true;stopRequested=true;},
    release(){held=false;},
    refreshDates(){
      if(state.posting)return;
      const date=day(),stale=item=>isBlankRow(item)&&!item.dated&&item.giftDate!==date;
      if(state.rows.some(stale))set({rows:state.rows.map(item=>stale(item)?{...item,giftDate:date}:item)});
    },
    addRow(){
      if(state.posting||state.rows.length>=MAX_BATCH_ROWS)return null;
      const next=row(state.rows.at(-1));
      set({rows:[...state.rows,next]});
      return next.id;
    },
    setRow(id,patch){
      if(editable(state.rows.find(item=>item.id===id)))patchRow(id,{...patch,...('giftDate' in patch?{dated:true}:{}),status:'draft',errors:{},message:''});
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
