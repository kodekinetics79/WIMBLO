import {createHmac,timingSafeEqual} from 'node:crypto';
import {z} from 'zod';

const id=z.string().uuid();
const notice=z.object({eventId:id,credentialId:id,tenantId:id,partyId:id}).strict();
function reject(){throw new Error('Local receiver refused notice.');}

// Private in-process fixture. Never opens a socket or persists a payload.
export function createLocalReceiver(secret,now=Date.now){
 if(typeof secret!=='string'||secret.length<32)throw new Error('A local signing key is required.');
 const events=new Map();
 async function receive({body,signature,timestamp}){
  if(typeof body!=='string'||Buffer.byteLength(body)>1024||typeof timestamp!=='string'||
     !/^\d{10}$/.test(timestamp)||Math.abs(Math.floor(now()/1000)-Number(timestamp))>300||
     typeof signature!=='string'||!/^[a-f0-9]{64}$/.test(signature))reject();
  const expected=createHmac('sha256',secret).update(timestamp+'.'+body).digest();
  if(!timingSafeEqual(expected,Buffer.from(signature,'hex')))reject();
  let data;
  try{data=notice.parse(JSON.parse(body));}catch{reject();}
  const previous=events.get(data.eventId);
  if(previous&&(previous.partyId!==data.partyId||previous.tenantId!==data.tenantId||
     previous.credentialId!==data.credentialId))reject();
  if(!previous)events.set(data.eventId,data);
  return {eventId:data.eventId};
 }
 return Object.freeze({receive,size:()=>events.size,
  has:(tenantId,partyId)=>[...events.values()].some(row=>row.tenantId===tenantId&&row.partyId===partyId)});
}
