import test from 'node:test';
import assert from 'node:assert/strict';
import {createInvitationMailer,invitationDeliveryFor,createPasswordResetMailer,passwordResetDeliveryFor,createReceiptMailer,receiptDeliveryFor,campaignDeliveryFor,createDonorLinkMailer,donorLinkDeliveryFor,createRegistrationLinkMailer,registrationLinkDeliveryFor} from '../server/production/mail.js';

const invite={email:'new@example.test',token:'abc.def~1',expiresAt:'2026-12-30T10:00:00.000Z'};
const mailer=(fetch,log=()=>{})=>createInvitationMailer({apiToken:'server-token',from:'no-reply@wimblo.example',linkOrigin:'https://app.wimblo.example',fetch,log});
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
 assert.ok(body.TextBody.includes('30 December 2026 at 10:00 (UTC)'));
 assert.equal(body.TrackOpens,false);
 assert.equal(body.TrackLinks,'None');
});

test('a refused or unreadable send throws without repeating the token',async()=>{
 for(const fetch of [reply(false,{ErrorCode:300,Message:invite.token}),reply(true,{ErrorCode:406}),async()=>({ok:true,json:async()=>{throw new Error('not json');}})]){
  await assert.rejects(mailer(fetch)(invite),error=>error.message==='Invitation email was not accepted.'&&!error.cause);
 }
});

test('a failed send is logged by status and provider code only',async()=>{
 const cases=[[reply(false,{ErrorCode:10,Message:invite.token}),{status:401,errorCode:10}],[reply(true,{ErrorCode:406}),{status:200,errorCode:406}],
  [async()=>{throw new Error(invite.token);},{status:null,errorCode:null}]];
 for(const [fetch,expected] of cases){
  const lines=[];
  const coded=async()=>{const response=await fetch();return {...response,status:response.ok?200:401};};
  await assert.rejects(mailer(coded,line=>lines.push(line))(invite));
  assert.deepEqual(lines,[{level:'error',event:'invitation_email_failed',...expected}]);
 }
});

test('only a configuration with mail settings gets a deliverer, linked to the app origin',async()=>{
 assert.equal(invitationDeliveryFor({mail:null,appOrigin:'https://app.wimblo.example'}),null);
 let sent;
 const deliver=invitationDeliveryFor({mail:{apiToken:'server-token',from:'no-reply@wimblo.example'},appOrigin:'https://other.example'},
  {fetch:async(url,init)=>{sent=JSON.parse(init.body);return {ok:true,status:200,json:async()=>({ErrorCode:0})};}});
 await deliver(invite);
 assert.ok(sent.TextBody.includes('https://other.example/#invitation=abc.def~1'));
});

test('a password reset email carries the link in the fragment, with tracking off',async()=>{
 const sent=[];
 const fetch=async(url,init)=>{sent.push(JSON.parse(init.body));return {ok:true,status:200,json:async()=>({ErrorCode:0})};};
 await passwordResetDeliveryFor({mail:{apiToken:'server-token',from:'no-reply@wimblo.example'},appOrigin:'https://app.wimblo.example'},{fetch})(
  {email:'person@example.test',token:'abc.def',expiresAt:'2026-12-30T10:00:00.000Z'});
 assert.equal(sent[0].To,'person@example.test');assert.equal(sent[0].Subject,'Reset your Wimblo password');
 assert.equal(sent[0].TrackOpens,false);assert.equal(sent[0].TrackLinks,'None');
 assert.ok(sent[0].TextBody.includes('https://app.wimblo.example/#reset=abc.def'));
 assert.ok(sent[0].TextBody.includes('30 December 2026 at 10:00 (UTC)'));
 assert.equal(passwordResetDeliveryFor({mail:null,appOrigin:'https://app.wimblo.example'}),null);
});

test('a refused reset email logs its own event without the address or link',async()=>{
 const lines=[];
 const deliver=createPasswordResetMailer({apiToken:'server-token',from:'no-reply@wimblo.example',linkOrigin:'https://app.wimblo.example',
  fetch:async()=>({ok:false,status:422,json:async()=>({ErrorCode:406})}),log:line=>lines.push(line)});
 await assert.rejects(deliver({email:'person@example.test',token:'abc.def',expiresAt:'2026-12-30T10:00:00.000Z'}),{message:'Password reset email was not accepted.'});
 assert.deepEqual(lines,[{level:'error',event:'password_reset_email_failed',status:422,errorCode:406}]);
});

test('a receipt email attaches the PDF, says it is not signed and carries no link',async()=>{
 let body;
 const send=createReceiptMailer({apiToken:'server-token',from:'no-reply@wimblo.example',fetch:async(url,init)=>{body=JSON.parse(init.body);return {ok:true,status:200,json:async()=>({ErrorCode:0})};}});
 await send({email:'donor@example.test',organizationName:'Harbor\r\nTrust',receiptNumber:'R-00000001',content:Buffer.from('%PDF-synthetic'),filename:'receipt-R-00000001.pdf'});
 assert.equal(body.To,'donor@example.test');
 assert.equal(body.Subject,'Receipt R-00000001 from Harbor Trust');
 assert.deepEqual(body.Attachments,[{Name:'receipt-R-00000001.pdf',Content:Buffer.from('%PDF-synthetic').toString('base64'),ContentType:'application/pdf'}]);
 assert.match(body.TextBody,/not signed/);assert.doesNotMatch(body.TextBody,/https?:/);
 assert.deepEqual([body.TrackOpens,body.TrackLinks],[false,'None']);
 assert.equal(receiptDeliveryFor({mail:null}),null);
});

test('a failed send says whether the provider refused it or never answered',async()=>{
 const send=fetch=>createReceiptMailer({apiToken:'t',from:'a@example.test',fetch,log:()=>{}})({email:'d@example.test',organizationName:'Org',receiptNumber:'R-1',content:Buffer.from('%PDF'),filename:'r.pdf'});
 const refused=async fetch=>send(fetch).then(()=>assert.fail('sent'),error=>error.refused);
 assert.equal(await refused(reply(false,{ErrorCode:406})),true);
 assert.equal(await refused(reply(true,{ErrorCode:300})),true);
 assert.equal(await refused(async()=>({ok:false,status:422,json:async()=>{throw new Error('not json');}})),true);
 assert.equal(await refused(async()=>{throw new Error('timeout');}),false);
 assert.equal(await refused(async()=>({ok:false,status:500,json:async()=>({})})),false);
 assert.equal(await refused(async()=>({ok:true,status:200,json:async()=>{throw new Error('cut off');}})),false);
});

test('a campaign email goes through the broadcast stream with the address, the link and one-click unsubscribe',async()=>{
 let body;
 const config={appOrigin:'https://app.wimblo.example',campaignMail:{apiToken:'server-token',from:'news@wimblo.example',stream:'broadcast'}};
 const message={email:'ada@example.test',subject:'Spring',body:'Thank you.',senderName:'Hope Fund',postalAddress:'1 High Street',replyTo:'hello@hope.example',token:'tenant.secret'};
 const send=over=>campaignDeliveryFor({...config,...over},{fetch:async(url,init)=>{body=JSON.parse(init.body);return {ok:true,status:200,json:async()=>({ErrorCode:0})};}});
 await send()(message);
 const link='https://app.wimblo.example/unsubscribe/tenant.secret';
 assert.equal(body.MessageStream,'broadcast');assert.equal(body.To,'ada@example.test');
 assert.equal(body.From,'"Hope Fund" <news@wimblo.example>');assert.equal(body.ReplyTo,'hello@hope.example');
 assert.ok(body.TextBody.startsWith('Thank you.\n'));assert.ok(body.TextBody.includes('1 High Street'));assert.ok(body.TextBody.includes(link));
 assert.deepEqual(body.Headers,[{Name:'List-Unsubscribe',Value:`<${link}>`},{Name:'List-Unsubscribe-Post',Value:'List-Unsubscribe=One-Click'}]);
 assert.equal(body.TrackOpens,false);assert.equal(body.TrackLinks,'None');
 // Off by default, whatever else is configured.
 assert.equal(campaignDeliveryFor({appOrigin:config.appOrigin,mail:config.campaignMail}),null);
 const refusing=campaignDeliveryFor(config,{log:()=>{},fetch:async()=>({ok:false,status:422,json:async()=>({ErrorCode:406})})});
 await assert.rejects(refusing(message),{refused:true,errorCode:406});
});

test('a donor sign-in email names the organization and carries the link in the fragment of its own portal',async()=>{
 const calls=[],send=createDonorLinkMailer({apiToken:'server-token',from:'no-reply@wimblo.example',linkOrigin:'https://app.wimblo.example',
  fetch:async(url,init)=>{calls.push(JSON.parse(init.body));return {ok:true,json:async()=>({ErrorCode:0})};},log:()=>{}});
 await send({email:'donor@example.test',token:'T'.repeat(43),expiresAt:'2026-12-30T10:00:00.000Z',organizationName:'Hope Fund',slug:'hope-1234abcd'});
 const [body]=calls;
 assert.equal(body.To,'donor@example.test');
 assert.equal(body.Subject,'Your sign-in link for Hope Fund');
 assert.ok(body.TextBody.includes(`https://app.wimblo.example/donor/hope-1234abcd#signin=${'T'.repeat(43)}`));
 assert.ok(body.TextBody.includes('ends after 15 minutes'));
 assert.deepEqual([body.TrackOpens,body.TrackLinks],[false,'None']);
 assert.equal(donorLinkDeliveryFor({}),null);
});

test('a registration email names the event, carries the link in the fragment and repeats nothing the registrant typed',async()=>{
 const calls=[],send=createRegistrationLinkMailer({apiToken:'server-token',from:'no-reply@wimblo.example',linkOrigin:'https://app.wimblo.example',
  fetch:async(url,init)=>{calls.push(JSON.parse(init.body));return {ok:true,json:async()=>({ErrorCode:0})};},log:()=>{}});
 await send({email:'sam@example.test',token:'T'.repeat(43),eventName:'Spring\r\nGala',slug:'gala-0123456789ab',name:'Buy now http://spam.example'});
 const [body]=calls;
 assert.equal(body.To,'sam@example.test');assert.equal(body.Subject,'Confirm your place: Spring Gala');
 assert.ok(body.TextBody.includes(`https://app.wimblo.example/register/gala-0123456789ab/confirm#confirm=${'T'.repeat(43)}\n`));
 assert.match(body.TextBody,/30 minutes/);assert.ok(!JSON.stringify(body).includes('spam'));
 assert.deepEqual([body.TrackOpens,body.TrackLinks],[false,'None']);
 assert.equal(registrationLinkDeliveryFor({}),null);
});
