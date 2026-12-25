import assert from 'node:assert/strict';
import {responseFor,openPeople,noOverflow} from './core-journey.mjs';

export async function runCoreSecurityWorkflows({page,harness,account,mobile,party}){
 const other=harness.accounts[mobile?'desktop':'mobile'];
 const original=await page.evaluate(()=>fetch('/api/auth/me').then(r=>r.json()));
 const before=await harness.tenantPool.withTenantSession(account.tenantId,async session=>(await session.query('SELECT party_id,display_name,version FROM parties ORDER BY party_id')).rows);
 const csrf=await page.evaluate(async partyId=>{
  const statuses=[];
  for(const token of [null,'forged-token']){
   const headers={'Content-Type':'application/json'};if(token)headers['X-CSRF-Token']=token;
   const response=await fetch(`/api/crm/parties/${partyId}`,{method:'PATCH',headers,body:JSON.stringify({displayName:'Unauthorized change',expectedVersion:1})});statuses.push(response.status);await response.arrayBuffer();
  }
  return statuses;
 },party.partyId);
 assert.deepEqual(csrf,[403,403]);
 const membership=await harness.grantMembership({tenantId:other.tenantId,identityId:account.owner.identityId,role:'viewer'});
 await page.reload();
 try{await page.getByRole('combobox',{name:/^Organization/}).waitFor();}catch(error){throw new Error(`${error.message}; workspace: ${await page.locator('body').innerText()}`);}
 const oldCookie=(await page.context().cookies()).find(cookie=>cookie.name==='wimblo_session');
 const switched=responseFor(page,'/api/auth/tenant','POST');
 await page.getByRole('combobox',{name:/^Organization/}).selectOption(membership.membershipId);
 assert.equal((await switched).status(),200);
 await page.getByRole('heading',{name:'Today’s operating brief',exact:true}).waitFor();
 const current=await page.evaluate(()=>fetch('/api/auth/me').then(r=>r.json()));
 assert.equal(current.membership.tenantId,other.tenantId);
 assert.equal(current.membership.role,'viewer');
 assert.notEqual(current.csrfToken,original.csrfToken);
 assert.notEqual((await page.context().cookies()).find(cookie=>cookie.name==='wimblo_session').value,oldCookie.value);
 const oldSession=await page.context().request.get(`${harness.origin}/api/auth/me`,{headers:{Cookie:`wimblo_session=${oldCookie.value}`}});
 assert.equal(oldSession.status(),401,'Tenant switch revokes the former session');
 await openPeople(page,mobile);
 assert.equal(await page.getByRole('button',{name:'Add relationship',exact:true}).count(),0);
 for(const record of before)assert.equal(await page.locator('.party-workspace').getByText(record.display_name,{exact:true}).count(),0,'Prior tenant records disappear from the rendered workspace');
 const denied=await page.evaluate(async partyId=>{
  const me=await fetch('/api/auth/me').then(r=>r.json());
  const read=await fetch(`/api/crm/parties/${partyId}`);
  const write=await fetch(`/api/crm/parties/${partyId}`,{method:'PATCH',headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken},body:JSON.stringify({displayName:'Cross tenant write',expectedVersion:1})});
  await Promise.all([read.arrayBuffer(),write.arrayBuffer()]);
  const list=await fetch('/api/crm/parties').then(r=>r.json());
  return {read:read.status,write:write.status,ids:list.parties.map(p=>p.partyId)};
 },party.partyId);
 assert.equal(denied.read,404);assert.equal(denied.write,403);assert.ok(!denied.ids.includes(party.partyId));
 const otherIds=await harness.tenantPool.withTenantSession(other.tenantId,async session=>(await session.query('SELECT party_id FROM parties ORDER BY party_id')).rows.map(row=>row.party_id));
 assert.deepEqual([...denied.ids].sort(),otherIds.sort());
 const restored=responseFor(page,'/api/auth/tenant','POST');
 await page.getByRole('combobox',{name:/^Organization/}).selectOption(original.membership.membershipId);
 assert.equal((await restored).status(),200);
 await page.getByRole('heading',{name:'Today’s operating brief',exact:true}).waitFor();
 await openPeople(page,mobile);
 assert.equal(await page.getByRole('button',{name:'Add relationship',exact:true}).count(),1);
 const after=await harness.tenantPool.withTenantSession(account.tenantId,async session=>(await session.query('SELECT party_id,display_name,version FROM parties ORDER BY party_id')).rows);
 assert.deepEqual(after,before,'Refused writes and tenant switching do not mutate business records');
 await noOverflow(page);
 // Finish the restored workspace reads before deliberately revoking its session.
 await page.waitForLoadState('networkidle');
 await harness.revokeSessions({identityId:account.owner.identityId,tenantId:account.tenantId});
 // Trigger the central 401 handler in the already-open customer screen before any reload.
 // The reports screen starts concurrent requests. The first 401 clears the
 // workspace and can abort the remaining requests before their responses arrive.
 const reportReads=new Set(['/api/crm/reports','/api/crm/report-schedules','/api/crm/dashboard']);
 const [refused]=await Promise.all([page.waitForResponse(response=>{
  const url=new URL(response.url());
  return url.origin===harness.origin&&reportReads.has(url.pathname)&&response.request().method()==='GET';
 }),(async()=>{
  if(mobile)await page.getByRole('button',{name:'Menu, open navigation',exact:true}).click();
  await page.getByRole('navigation',{name:'Workspace sections'}).getByRole('button',{name:'Reports & data',exact:true}).click();
 })()]);
 assert.equal(refused.status(),401);
 await page.getByRole('heading',{name:'Sign in to Wimblo',exact:true}).waitFor();
 assert.equal(await page.locator('.party-workspace').count(),0,'Revoked sessions clear customer workspace');
 assert.equal(await page.locator('.production-shell').count(),0);
 await page.reload();await page.getByRole('heading',{name:'Sign in to Wimblo',exact:true}).waitFor();
 assert.equal(await page.evaluate(async()=>(await fetch('/api/crm/parties')).status),401);
 return {csrfDenied:true,tenantSwitch:true,sessionRotated:true,formerSessionRevoked:true,crossTenantReadDenied:true,viewerWriteDenied:true,tenantRestore:true,revokedSessionClearsWorkspace:true,databaseUnchanged:true};
}
