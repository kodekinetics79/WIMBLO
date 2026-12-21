import assert from 'node:assert/strict';
import {openPeople,noOverflow,responseFor} from './core-journey.mjs';
import {button,navigate,checkPanel,createParty,runWorkspace} from './core-workspace-browser.mjs';

async function exercise(page,viewer,account,mobile){
 const staff=account.staff.identityId,manager=account.owner.identityId;
 const field=name=>page.locator('[name="'+name+'"]');
 const card=p=>p.locator('article.opportunity-card').filter({hasText:'Harbor renewal'});
 const ownerPath=id=>'/api/crm/subjects/'+id+'/owner';
 const ownerLabel=(record,name)=>record.getByText('Owner: '+name,{exact:true}).waitFor();
 const picker=record=>record.getByRole('combobox',{name:'Sales owner',exact:true});
 async function create(path,submit){
  const pending=responseFor(page,'/api/crm/'+path,'POST');
  await submit.click();
  const result=await pending;
  assert.equal(result.status(),201,path);
  return result.json();
 }
 async function choose(record,previous,next){
  // Keyboard events do not wait for a disabled control to become actionable.
  const action=button(record,previous?'Change owner':'Assign owner');
  await action.and(record.locator('button:enabled')).waitFor();
  await action.press('Enter');
  const select=picker(record);
  await select.waitFor();
  assert.equal(await select.inputValue(),previous??'');
  assert.deepEqual((await select.locator('option').evaluateAll(nodes=>nodes.map(node=>node.value))).sort(),['',staff,manager].sort());
  await select.selectOption(next??'');
 }
 async function save(record,id,expectedVersion,newOwnerIdentityId,status=200){
  const pending=responseFor(record.page(),ownerPath(id),'PATCH');
  await button(record,'Save owner').press('Enter');
  const response=await pending;
  assert.equal(response.status(),status);
  assert.deepEqual(response.request().postDataJSON(),{expectedVersion,newOwnerIdentityId});
  if(status===200){
   const {subject}=await response.json();
   assert.equal(subject.subjectId,id);
   assert.equal(subject.ownerIdentityId,newOwnerIdentityId);
   assert.equal(subject.version,expectedVersion+1);
  }
 }
 await openPeople(page,mobile);
 await createParty(page,'organization','Harbor Arts');
 await navigate(page,mobile,'Sales');
 const setup=page.getByRole('form',{name:'Set up sales pipeline'});
 await setup.getByLabel('Pipeline name',{exact:true}).fill('Owner handoffs');
 const {pipeline}=await create('pipelines/default',button(setup,'Create pipeline'));
 await field('leadPartySearch').fill('Harbor');
 await page.locator('ul[aria-label="Matching constituents"]').getByRole('button',{name:/Harbor Arts/}).click();
 await field('leadSource').fill('Referral');
 await field('leadAmount').fill('250.00');
 await field('leadCurrency').fill('USD');
 await field('leadStage').selectOption(pipeline.stages[0].stageId);
 await field('leadCloseDate').fill('2027-07-01');
 const {lead}=await create('leads',button(page,'Create lead'));
 const row=page.locator('li[data-lead-id="'+lead.leadId+'"]');
 await ownerLabel(row,'Unassigned');
 await choose(row,null,staff);
 await checkPanel(page,picker(row).locator('..'),{alignStart:true});
 await save(row,lead.leadId,lead.ownerVersion,staff);
 await ownerLabel(row,'Browser staff');
 await page.reload();
 await ownerLabel(row,'Browser staff');
 await row.locator('[name="opportunityName"]').fill('Harbor renewal');
 const {opportunity}=await create('leads/'+lead.leadId+'/convert',button(row,'Convert lead'));
 assert.equal(opportunity.ownerIdentityId,staff);
 const {opportunityId,ownerVersion}=opportunity;
 const deal=card(page);
 await ownerLabel(deal,'Browser staff');

 // A second tab takes over the opportunity while the first still has an old selection.
 await choose(deal,staff,null);
 await noOverflow(page);
 const second=await page.context().newPage();
 const errors=[];
 second.on('pageerror',err=>errors.push(err.message));
 second.on('request',req=>{if(new URL(req.url()).origin!==new URL(page.url()).origin)errors.push('nonlocal request');});
 second.on('response',res=>{if(res.status()>=500)errors.push('server error');});
 try{
  await second.goto(page.url());
  await ownerLabel(card(second),'Browser staff');
  await choose(card(second),staff,manager);
  await save(card(second),opportunityId,ownerVersion,manager);
  await ownerLabel(card(second),'Browser owner');
  assert.deepEqual(errors,[]);
 }finally{await second.close();}
 await save(deal,opportunityId,ownerVersion,null,409);
 await button(deal,'Check current owner').click();
 await ownerLabel(deal,'Browser owner');
 await navigate(viewer,mobile,'Sales Read-only');
 await card(viewer).waitFor();
 for(const name of ['Assign owner','Change owner','Save owner'])assert.equal(await button(viewer,name).count(),0);
 assert.equal(await picker(card(viewer)).count(),0);
 await noOverflow(viewer);

 // Drop only the receipt after PostgreSQL commits. Reconcile by reading, never replaying the write.
 await choose(deal,manager,null);
 let receipt,attempts=0;
 const path=ownerPath(opportunityId);
 page.on('request',req=>{if(req.method()==='PATCH'&&new URL(req.url()).pathname===path)attempts++;});
 await page.route('**'+path,async route=>{
  const response=await route.fetch();
  receipt={status:response.status(),body:await response.json(),request:route.request().postDataJSON()};
  await route.abort('failed');
 },{times:1});
 await button(deal,'Save owner').click();
 await button(deal,'Check current owner').click();
 assert.equal(receipt.status,200);
 assert.deepEqual(receipt.request,{expectedVersion:ownerVersion+1,newOwnerIdentityId:null});
 assert.equal(receipt.body.subject.version,ownerVersion+2);
 assert.equal(receipt.body.subject.ownerIdentityId,null);
 await ownerLabel(deal,'Unassigned');
 await page.reload();
 await ownerLabel(deal,'Unassigned');
 await button(deal,'Assign owner').waitFor();
 assert.equal(attempts,1);
 await noOverflow(page);
 return {assigned:true,inherited:true,cleared:true,reloaded:true,viewerReadOnly:true,noOverflow:true};
}

export function runSalesOwners(options){
 return runWorkspace(options,exercise,{includeSales:true,includeStaff:true});
}
