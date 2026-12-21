import assert from 'node:assert/strict';
import {noOverflow,responseFor} from './core-journey.mjs';
import {button,checkPanel,runWorkspace} from './core-workspace-browser.mjs';
import {prepare,save,verify} from './service-cases.mjs';

const cases='/api/service/cases',overview='/api/service/overview';
const region=(page,name)=>page.getByRole('region',{name,exact:true});
const dialog=(page,name)=>page.getByRole('dialog',{name,exact:true});
const enter=(scope,label)=>button(scope,label).and(scope.locator('button:enabled')).press('Enter');
const show=(scope,text)=>scope.getByText(text,{exact:true}).waitFor();
const endpoint=data=>cases+'/'+data.case.caseId;
const empty={open:0,waiting:0,closed:0,unassigned:0,mine:0,overdue:0,escalated:0};
const choices={
 set:['Set deadline','Save deadline','deadline','Record the prior workshop target'],
 change:['Change deadline','Save deadline','deadline','New date agreed internally'],
 remove:['Remove deadline','Confirm removal','deadline','Remove superseded target'],
 wait:['Mark waiting','Confirm waiting','wait','Awaiting further details'],
 escalate:['Escalate case','Confirm escalation','escalate','Staff review required'],
 resolve:['Resolve escalation','Confirm resolution','resolve-escalation','Coordinator reviewed'],
 close:['Close case','Confirm closure','close','Internal work complete'],
 reopen:['Reopen case','Confirm reopening','reopen','New review requested']
};
async function read(pending){
 const response=await pending;
 assert.equal(response.status(),200,new URL(response.url()).pathname);
 return response.json();
}

async function summary(page,data){
 const {dueAt,escalated,overdue}=data.case;
 const panel=region(page,'Case details').locator('.svc-summary').first();
 await panel.waitFor();
 if(dueAt)await panel.locator('time[datetime="'+dueAt+'"]').waitFor();
 else await show(panel,'No deadline');
 for(const [label,present] of [['Overdue',overdue],['Escalated',escalated]]){
  assert.equal(await panel.locator('.svc-labels').getByText(label,{exact:true}).count(),present?1:0);
 }
 await noOverflow(page);
}

async function mark(page,prior,key,{deadline=null,late=false,loseReply=false}={}){
 const [title,submit,action,description]=choices[key];
 const current=prior.case,expectedVersion=current.version,version=expectedVersion+1;
 const reason=description+' · local entry '+version;
 const path=endpoint(prior),url=path+'/'+action;
 await enter(page,title);
 const form=dialog(page,title);
 if(deadline){
  const field=form.getByLabel(/^Deadline \(UTC\)/);
  await field.fill(deadline.slice(0,16));
 }
 await form.getByLabel(/^Reason/).fill(reason);
 if(key==='set')await checkPanel(page,form);
 let original;
 if(loseReply){
  // Persist the local escalation but interrupt delivery of the first receipt.
  await page.route('**'+url,async route=>{
   const response=await route.fetch();
   original={status:response.status(),body:route.request().postDataJSON(),result:await response.json()};
   await route.abort('failed');
  },{times:1});
  await enter(form,submit);
  await form.getByRole('alert').filter({hasText:'Save unconfirmed.'}).waitFor();
  assert.equal(original.status,200);
  assert.equal(original.result.replayed,false);
  await enter(form,'Keep for retry');
  await form.waitFor({state:'hidden'});
  await enter(page,'Resume save');
 }
 const posting=responseFor(page,url,'POST'),loading=responseFor(page,path,'GET');
 await enter(form,loseReply?'Retry save':submit);
 const response=await posting,result=await read(response);
 const {requestId}=result,body=response.request().postDataJSON();
 const fields={requestId,expectedVersion,reason};
 if(action==='deadline')fields.dueAt=deadline;
 assert.deepEqual(body,fields);
 assert.deepEqual(result,{requestId,caseId:current.caseId,version,action,replayed:loseReply});
 if(loseReply){
  assert.deepEqual(body,original.body);
  assert.deepEqual(result,{...original.result,replayed:true});
 }
 await form.waitFor({state:'hidden'});
 const detail=await loading;
 const {updatedAt}=(await read(detail)).case;
 assert.ok(Number.isFinite(Date.parse(updatedAt)));
 const status=({wait:'waiting',close:'closed',reopen:'open'})[key]??current.status;
 const dueAt=action==='deadline'?deadline:key==='reopen'?null:current.dueAt;
 const escalated=key==='escalate'||(!['resolve','close','reopen'].includes(key)&&current.escalated);
 const overdue=status!=='closed'&&Boolean(dueAt)&&(action==='deadline'?late:current.overdue);
 const record={...current,version,status,dueAt,escalated,overdue,updatedAt};
 const event={...prior.events[0],version,action,reason,status,dueAt,escalated,at:updatedAt};
 const expected={...prior,case:record,events:[event,...prior.events]};
 await verify(page,detail,expected);
 await summary(page,expected);
 return expected;
}

async function dashboard(page,fixture,values){
 const totals={...empty,...values};
 const loading=responseFor(page,overview,'GET');
 await enter(page,'Overview');
 const data=await read(loading);
 assert.ok(Number.isFinite(Date.parse(data.asOf)));
 assert.deepEqual(data.totals,totals);
 assert.equal(data.queues.length,2);
 const panel=region(page,'Service overview');
 const group=name=>panel.getByRole('group',{name,exact:true});
 for(const [queue,counts] of [[fixture.intake,totals],[fixture.destination,empty],[null,totals]]){
  if(queue){
   assert.deepEqual(data.queues.find(item=>item.queueId===queue.queueId),
    {queueId:queue.queueId,queueName:queue.name,queueActive:true,...counts});
  }
  const block=group(queue?.name??'All queues');
  for(const [key,count] of Object.entries(counts)){
   await button(block,key[0].toUpperCase()+key.slice(1)+' '+count).waitFor();
  }
 }
 await noOverflow(page);
 return group(fixture.intake.name);
}

async function attention(page,queue,expected){
 const loading=responseFor(page,cases,'GET');
 await enter(queue,'Overdue 1');
 const response=await loading;
 const query=new URL(response.url()).searchParams;
 assert.equal(query.get('queueId'),expected.case.queueId);
 assert.equal(query.get('status'),'unresolved');
 assert.equal(query.get('attention'),'overdue');
 assert.deepEqual(await read(response),{cases:[expected.case],page:1,hasMore:false});
 const control=page.getByRole('combobox',{name:'Attention'});
 assert.equal(await control.inputValue(),'overdue');
 await control.selectOption('escalated');
 const searching=responseFor(page,cases,'GET');
 await enter(page,'Search');
 const filtered=await searching;
 assert.equal(new URL(filtered.url()).searchParams.get('attention'),'escalated');
 assert.deepEqual((await read(filtered)).cases,[expected.case]);
 await noOverflow(page);
}

async function open(page,expected){
 const pending=responseFor(page,endpoint(expected),'GET');
 await enter(page,'Open case');
 await verify(page,pending,expected);
 await summary(page,expected);
}

async function exercise(page,viewer,account,mobile){
 const fixture=await prepare(page,mobile);
 const initial=await save(page,'create',fixture,account.owner.identityId);
 await summary(page,initial);
 const day=Date.parse(initial.case.updatedAt);
 const target=offset=>new Date(day+offset*86400000).toISOString().slice(0,10)+'T14:35:00.000Z';
 const past=await mark(page,initial,'set',{deadline:target(-3),late:true});
 const waiting=await mark(page,past,'wait');
 const escalated=await mark(page,waiting,'escalate',{loseReply:true});
 const queue=await dashboard(page,fixture,{waiting:1,overdue:1,escalated:1,unassigned:1});
 await attention(page,queue,escalated);
 await open(page,escalated);
 const resolved=await mark(page,escalated,'resolve');
 const upcoming=await mark(page,resolved,'change',{deadline:target(4)});
 const removed=await mark(page,upcoming,'remove');
 const adjusted=await mark(page,removed,'set',{deadline:target(6)});
 const again=await mark(page,adjusted,'escalate');
 const closed=await mark(page,again,'close');
 assert.equal(closed.case.dueAt,target(6));
 const closedQueue=await dashboard(page,fixture,{closed:1});
 const listing=responseFor(page,cases,'GET');
 await enter(closedQueue,'Closed 1');
 assert.deepEqual((await read(listing)).cases,[closed.case]);
 await open(page,closed);
 const reopened=await mark(page,closed,'reopen');
 assert.equal(reopened.case.dueAt,null);
 assert.equal(reopened.case.escalated,false);
 const loading=responseFor(page,cases,'GET');
 await page.reload();
 assert.deepEqual((await read(loading)).cases,[reopened.case]);
 await open(page,reopened);
 await dashboard(page,fixture,{open:1,unassigned:1});
 assert.equal(await viewer.evaluate(async path=>(await fetch(path)).status,overview),403);
 return {deadline:true,overdue:true,waiting:true,escalated:true,exactRetry:true,overview:true,filtered:true,resolved:true,
  changed:true,closed:true,reopened:true,history:true,reloaded:true,keyboard:true,noOverflow:true};
}

export async function runServiceDeadlines(options){
 return runWorkspace(options,exercise,{includeService:true});
}
