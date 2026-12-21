const policyPath='/intelligence/policy',priorities='/intelligence/priorities';
const version=n=>Number.isSafeInteger(n)&&n>0&&n<=2147483647;
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
const instant=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
function check(ok){if(!ok)throw new Error('Unable to verify the current priorities.');}

export function intelligenceAccess(access){
 const admin=['owner','admin'].includes(access?.role)&&access?.admin===true;
 return {read:admin||access?.role==='staff',write:admin&&access?.writable===true};
}
function priorityItem({taskId,taskVersion,title,dueAt,priority,proof,basis},at){
 check(uuid(taskId)&&version(taskVersion)&&typeof title==='string'&&title.trim()&&[...title].length<=300);
 check(instant(dueAt)&&typeof proof==='string'&&/^[a-f0-9]{64}$/.test(proof));
 if(dueAt<at)check(priority==='overdue'&&basis==='past_due');
 else check(dueAt.slice(0,10)===at.slice(0,10)&&priority==='today'&&basis==='due_today');
 return {taskId,taskVersion,title,dueAt,priority,proof,basis};
}
export function intelligenceApi(client){
 return {
  async policy(signal){
   const {version:v,enabled,changedAt,provider}=await client.request(policyPath,{signal});
   check(provider==='disabled'&&typeof enabled==='boolean'&&(v===0?!enabled&&changedAt===null:version(v)&&instant(changedAt)));
   return {version:v,enabled,changedAt,provider};
  },
  async save(body,signal){
   const result=await client.request(policyPath,{method:'POST',body,signal});
   check(result.requestId===body.requestId&&result.enabled===body.enabled&&result.version===body.expectedVersion+1&&typeof result.replayed==='boolean');
   return {enabled:result.enabled,version:result.version};
  },
  async list(page,policyVersion,signal){
   check(version(policyVersion)&&version(page)&&page<=9999999);
   const data=await client.request(priorities+'?page='+page,{signal});
   const {asOf,hasMore,items}=data;
   check(data.page===page&&data.policyVersion===policyVersion&&instant(asOf)&&typeof hasMore==='boolean');
   check(Array.isArray(items)&&items.length<=25&&(!hasMore||items.length===25));
   const safe=items.map(item=>priorityItem(item,asOf));
   check(new Set(safe.map(item=>item.taskId)).size===safe.length);
   for(let i=1;i<safe.length;i++){
    const previous=safe[i-1],current=safe[i];
    check(previous.dueAt<current.dueAt||previous.dueAt===current.dueAt&&previous.taskId<current.taskId);
   }
   return {asOf,policyVersion,page,hasMore,items:safe};
  },
  async verify({policyVersion,asOf},item,signal){
   const query=new URLSearchParams({taskVersion:String(item.taskVersion),policyVersion:String(policyVersion),asOf,proof:item.proof});
   const data=await client.request(priorities+'/'+item.taskId+'?'+query,{signal});
   check(instant(data.verifiedAt)&&data.policyVersion===policyVersion&&data.verifiedAt>=asOf&&Date.parse(data.verifiedAt)-Date.parse(asOf)<=300000);
   const current=priorityItem(data.item,data.verifiedAt);
   check(['taskId','taskVersion','title','dueAt','priority','basis'].every(key=>current[key]===item[key]));
   return {verifiedAt:data.verifiedAt,policyVersion,item:current};
  }
 };
}
