// The only place that knows Twilio. A provider sends one message and checks the signature of its own webhooks.
// send() answers with the provider's ID, or throws: refused (it said no, nothing was sent), retry (nothing was sent,
// try again later), or anything else (nobody knows, so the message is never sent again).
import {createHmac,timingSafeEqual} from 'node:crypto';

export const OPTED_OUT_CODE=21610;
export function signatureFor(authToken,url,params){
 const data=Object.keys(params).sort().reduce((text,key)=>text+key+String(params[key]),url);
 return createHmac('sha1',authToken).update(data,'utf8').digest('base64');
}

export function createTwilioProvider({fetch:call=globalThis.fetch}={}){
 return Object.freeze({
  async send({accountSid,authToken,from,messagingServiceSid,to,body,statusCallback}){
   const form=new URLSearchParams({To:to,Body:body,StatusCallback:statusCallback,
    ...(messagingServiceSid?{MessagingServiceSid:messagingServiceSid}:{From:from})});
   const response=await call(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`,{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(10_000),body:form.toString(),
    headers:{authorization:`Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`,'content-type':'application/x-www-form-urlencoded'}});
   let answer=null;
   try{answer=await response.json();}catch{/* no readable answer */}
   if(response.ok&&typeof answer?.sid==='string')return {sid:answer.sid};
   // Only Twilio's own numbered error proves nothing was sent.
   if(response.status>=400&&response.status<500&&Number.isInteger(answer?.code)){
    const later=[401,403,429].includes(response.status);
    throw Object.assign(new Error('The text provider refused the message.'),{refused:!later,retry:later,errorCode:answer.code});
   }
   throw new Error('The text provider did not confirm the message.');
  },
  verify({authToken,url,params,signature}){
   const expected=Buffer.from(signatureFor(authToken,url,params)),given=Buffer.from(String(signature??''));
   return expected.length===given.length&&timingSafeEqual(expected,given);
  }
 });
}
