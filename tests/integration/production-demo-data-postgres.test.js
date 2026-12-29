import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {request} from 'playwright-core';
import {totp} from '../../server/mfa.js';
import {loadDemoData} from '../../scripts/demo-data.mjs';
import {createProductionHarness} from '../e2e/production-harness.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
async function login(t,origin,{email,password,secret}){
 assert.equal(new URL(origin).hostname,'127.0.0.1');
 const client=await request.newContext({baseURL:origin,ignoreHTTPSErrors:true,extraHTTPHeaders:{Origin:origin},maxRedirects:0});
 t.after(()=>client.dispose());
 const {challengeToken}=await (await client.post('/api/auth/login',{data:{email,password}})).json();
 const {csrfToken}=await (await client.post('/api/auth/mfa/verify',{data:{challengeToken,code:totp(secret)}})).json();
 return async(url,data,{method=data===undefined?'GET':'POST',headers={}}={})=>{
  const response=await client.fetch(url,{method,data,headers:{'X-CSRF-Token':csrfToken,...headers}});
  const body=await response.json();
  assert.ok(response.ok(),method+' '+url+' '+response.status()+' '+JSON.stringify(body)+' '+JSON.stringify(data));
  return body;
 };
}

test('the demo loader fills every enabled module through the real API, and leaves it alone the second time',async t=>{
 const {origin,accounts}=await createProductionHarness(root,cleanup=>t.after(cleanup),{includeService:true,
  includeMembership:true,includeEvents:true,includeVolunteer:true,includeFundraising:true,includeGrants:true,includeStaff:true});
 const [api,recorder]=await Promise.all([accounts.desktop.owner,accounts.desktop.staff].map(user=>login(t,origin,user)));
 const added=[];
 await loadDemoData({api,recorder,people:12,log:line=>added.push(line)});
 assert.equal(added.length,8,added.join('\n'));

 assert.match(added.join('\n'),/Skipped donations/);

 // Once the workspace has saved its own fundraising setup, a second run adds the donations and nothing else.
 await api('/api/fundraising/settings',{baseCurrency:'USD',fiscalYearStartMonth:7,acknowledgementTaskEnabled:false,expectedVersion:0},{method:'PUT'});
 const later=[];
 await loadDemoData({api,recorder,people:12,log:line=>later.push(line)});
 assert.equal(later.length,1,later.join('\n'));
 assert.ok((await api('/api/fundraising/gifts')).gifts.length>0);

 const totals=await api('/api/home/totals');
 assert.ok(totals.memberships.active>0&&totals.memberships.grace>0&&totals.memberships.lapsed>0,JSON.stringify(totals.memberships));
 assert.ok(totals.volunteerHours.months.filter(month=>month.approvedMinutes>0).length>=6,'approved hours in at least six months');
 assert.ok(totals.volunteerHours.pendingMinutes>0,'some hours wait for approval');

 const again=[];
 await loadDemoData({api,people:12,log:line=>again.push(line)});
 assert.deepEqual(again,[]);

 await api('/api/crm/people',{displayName:'A Real Person',firstName:'A',lastName:'Person',status:'active'});
 await assert.rejects(loadDemoData({api}),/did not make/);
});
