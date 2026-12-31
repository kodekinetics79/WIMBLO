// The only way Wimblo calls an address a customer typed. The name is resolved here, every answer must be public, and the
// connection is made to the checked address, so a second lookup cannot send it somewhere private. Redirects are not followed.
import {createHmac} from 'node:crypto';
import {Resolver} from 'node:dns/promises';
import {request as httpsRequest} from 'node:https';
import {BlockList,isIP} from 'node:net';

const blocked=new BlockList();
for(const [network,prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],
 ['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],
 ['224.0.0.0',4],['240.0.0.0',4]])blocked.addSubnet(network,prefix,'ipv4');
// IPv6 is allowed only from the global unicast block, less the parts of it that tunnel or document other addresses.
const global6=new BlockList();global6.addSubnet('2000::',3,'ipv6');
const special6=new BlockList();
for(const [network,prefix] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]])special6.addSubnet(network,prefix,'ipv6');
const mapped=new BlockList();mapped.addSubnet('::ffff:0:0',96,'ipv6');

export function privateAddress(address){
 const family=isIP(address);
 if(family===4)return blocked.check(address,'ipv4');
 if(family!==6)return true;
 // BlockList reads a mapped address as its IPv4 form against the IPv4 rules.
 if(mapped.check(address,'ipv6'))return blocked.check(address,'ipv6');
 return !global6.check(address,'ipv6')||special6.check(address,'ipv6');
}

export class RefusedAddress extends Error{
 constructor(){super('This address cannot be used.');this.name='RefusedAddress';}
}
const refuse=()=>{throw new RefusedAddress();};

export function webhookUrl(value){
 let url;
 try{url=new URL(value);}catch{refuse();}
 const host=url.hostname.replace(/\.$/,'');
 // A literal address is refused outright: a receiver has a name and a certificate for it.
 if(String(value).length>1000||url.protocol!=='https:'||url.username||url.password||url.hash||!['','443','8443'].includes(url.port)||
   host.startsWith('[')||isIP(host)||!host.includes('.')||/\.(localhost|local|internal|home\.arpa|invalid|onion)$/.test(host))refuse();
 return url;
}

const TIMEOUT=10_000;
// Only the status is read; whatever the receiver answers with is discarded.
const httpsTransport=({url,address,family,body,headers})=>new Promise((resolve,reject)=>{
 const request=httpsRequest(url,{method:'POST',headers:{...headers,'Content-Length':Buffer.byteLength(body)},agent:false,
  signal:AbortSignal.timeout(TIMEOUT),
  lookup:(name,options,done)=>options?.all?done(null,[{address,family}]):done(null,address,family)},response=>{
  resolve(response.statusCode);
  response.destroy();
 });
 request.on('error',reject);
 request.end(body);
});

// Asks the DNS servers directly. dns.lookup would use libuv's few shared threads and cannot be cancelled, so one slow
// nameserver could hold up other work in the process. A family with no records is empty; any other failure refuses.
export function publicNames({Resolver:Client=Resolver,deadlineMs=TIMEOUT}={}){
 return async host=>{
  const client=new Client({timeout:3000,tries:2});
  const timer=setTimeout(()=>client.cancel(),deadlineMs);
  const answers=(query,family)=>client[query](host).then(list=>list.map(address=>({address,family})),
   error=>{if(error.code==='ENODATA'||error.code==='ENOTFOUND')return [];throw error;});
  try{return (await Promise.all([answers('resolve4',4),answers('resolve6',6)])).flat();}
  finally{clearTimeout(timer);client.cancel();}
 };
}

export function createWebhookSender({resolve=publicNames(),transport=httpsTransport}={}){
 return async({url,body,headers})=>{
  const failed=(code,status=null)=>({ok:false,status,code});
  let target,addresses;
  try{target=webhookUrl(url);}catch{return failed('BLOCKED_ADDRESS');}
  try{addresses=await resolve(target.hostname);}catch{return failed('DNS');}
  if(!addresses.length)return failed('DNS');
  if(addresses.some(entry=>privateAddress(entry.address)))return failed('BLOCKED_ADDRESS');
  try{
   const status=await transport({url:target,address:addresses[0].address,family:addresses[0].family,body,headers});
   return status>=200&&status<300?{ok:true,status,code:null}:failed('HTTP_STATUS',status);
  }catch{return failed('NETWORK');}
 };
}

export const signatureFor=(secret,body,time)=>`t=${time},v1=${createHmac('sha256',secret).update(`${time}.${body}`).digest('hex')}`;
