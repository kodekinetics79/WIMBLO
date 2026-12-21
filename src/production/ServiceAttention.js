export const metrics={open:'Open',waiting:'Waiting',closed:'Closed',unassigned:'Unassigned',mine:'Mine',overdue:'Overdue',escalated:'Escalated'};
function check(ok,message='Could not verify service deadlines.'){if(!ok)throw new Error(message);}
const instant=value=>typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)&&
 !value.startsWith('0000')&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;
export const utcLabel=value=>value.slice(0,-1).replace('T',' ')+' UTC';
export function parseDeadline(input){
 const parts=typeof input==='string'&&/^(\d{4}-\d\d-\d\dT\d\d:\d\d)(?::(\d\d)(?:\.(\d{1,3}))?)?$/.exec(input);
 const error='Enter an exact UTC date and time, including the year and minutes.';
 check(parts,error);
 const value=parts[1]+':'+(parts[2]||'00')+'.'+(parts[3]||'').padEnd(3,'0')+'Z';
 check(instant(value),error);
 return value;
}
function flags(row){
 check((row.dueAt===null||instant(row.dueAt))&&typeof row.escalated==='boolean');
 if(row.status==='closed')check(!row.escalated);
}
export function checkAttention(row){
 flags(row);
 check(typeof row.overdue==='boolean'&&(!row.overdue||(row.status!=='closed'&&row.dueAt!==null)));
}
export function checkDecision(item,prior){
 flags(item);
 if(item.action==='create'||item.action==='reopen')check(item.dueAt===null&&!item.escalated);
 if(item.action==='escalate')check(item.escalated);
 if(item.action==='resolve-escalation')check(!item.escalated);
 if(!prior)return;
 if(item.action!=='reopen')check((item.action==='deadline')===(item.dueAt!==prior.dueAt));
 if(item.action!=='close')check((item.action==='escalate'||item.action==='resolve-escalation')===(item.escalated!==prior.escalated));
}
function counts(record){
 for(const key of Object.keys(metrics))check(Number.isSafeInteger(record[key])&&record[key]>=0);
 const unresolved=record.open+record.waiting;
 check(Number.isSafeInteger(unresolved)&&record.mine+record.unassigned<=unresolved&&record.overdue<=unresolved&&record.escalated<=unresolved);
}
export function verifyOverview(data){
 const {asOf,totals,queues}=data;
 check(instant(asOf)&&Array.isArray(queues)&&new Set(queues.map(q=>q.queueId)).size===queues.length);
 counts(totals);
 for(const queue of queues){
  check(typeof queue.queueId==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(queue.queueId));
  check(typeof queue.queueName==='string'&&queue.queueName.trim()&&typeof queue.queueActive==='boolean');
  counts(queue);
 }
 for(const key of Object.keys(metrics))check(queues.reduce((sum,row)=>sum+row[key],0)===totals[key]);
 return {asOf,totals,queues};
}
export function overviewFilters(key,queueId){
 const filters=queueId?{queueId}:{};
 if(['mine','unassigned'].includes(key))return {...filters,status:'unresolved',owner:key};
 if(['overdue','escalated'].includes(key))return {...filters,status:'unresolved',attention:key};
 return {...filters,status:key};
}
