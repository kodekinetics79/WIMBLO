import test from 'node:test';
import assert from 'node:assert/strict';
import {createInvitationMailer} from '../server/production/mail.js';

const invite={email:'new@example.test',token:'abc.def~1',expiresAt:'2026-12-30T10:00:00.000Z'};
const mailer=fetch=>createInvitationMailer({apiToken:'server-token',from:'no-reply@wimblo.example',linkOrigin:'https://app.wimblo.example',fetch});
const reply=(ok,body)=>async()=>({ok,json:async()=>body});

test('an invitation email carries the fragment link once and turns provider tracking off',async()=>{
 const calls=[];
 await mailer(async(url,init)=>{calls.push({url,init});return {ok:true,json:async()=>({ErrorCode:0})};})(invite);
 assert.equal(calls.length,1);
 const {url,init}=calls[0],body=JSON.parse(init.body);
 assert.equal(url,'https://api.postmarkapp.com/email');
 assert.equal(init.method,'POST');
 assert.equal(init.headers['X-Postmark-Server-Token'],'server-token');
 assert.equal(init.redirect,'error');
 assert.ok(init.signal instanceof AbortSignal);
 assert.equal(body.From,'no-reply@wimblo.example');
 assert.equal(body.To,'new@example.test');
 assert.ok(body.TextBody.includes('https://app.wimblo.example/#invitation=abc.def~1'));
 assert.ok(body.TextBody.includes('30 December 2026'));
 assert.equal(body.TrackOpens,false);
 assert.equal(body.TrackLinks,'None');
});

test('a refused or unreadable send throws without repeating the token',async()=>{
 for(const fetch of [reply(false,{ErrorCode:300,Message:invite.token}),reply(true,{ErrorCode:406}),async()=>({ok:true,json:async()=>{throw new Error('not json');}})]){
  await assert.rejects(mailer(fetch)(invite),error=>error.message==='Invitation email was not accepted.'&&!error.cause);
 }
});
