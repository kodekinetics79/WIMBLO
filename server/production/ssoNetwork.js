// The issuer address is typed by a workspace owner, so everything fetched from it is treated as hostile: public https on
// port 443 only, the address that was checked is the one connected to, no redirects, bounded size and time.
import {lookup as dnsLookup,resolveTxt as dnsResolveTxt} from 'node:dns/promises';
import {request as httpsRequest} from 'node:https';
import {BlockList,isIP} from 'node:net';

const blocked=new BlockList(),globalUnicast=new BlockList();
for(const [net,bits] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]])blocked.addSubnet(net,bits,'ipv4');
// IPv6 is allowed only inside global unicast, minus the ranges that tunnel or document.
globalUnicast.addSubnet('2000::',3,'ipv6');
for(const [net,bits] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]])blocked.addSubnet(net,bits,'ipv6');

export function isPublicAddress(address){
 const family=isIP(address);
 if(family===4)return !blocked.check(address,'ipv4');
 if(family===6)return globalUnicast.check(address,'ipv6')&&!blocked.check(address,'ipv6');
 return false;
}

const refuse=()=>{throw new Error('The identity provider address is not allowed. Use its public https address.');};

export function createSsoFetch({lookup=host=>dnsLookup(host,{all:true}),request=httpsRequest,maxBytes=1_000_000,timeoutMs=10_000}={}){
 return async function ssoFetch(input,options={}){
  let url;try{url=new URL(input);}catch{refuse();}
  const host=url.hostname.toLowerCase().replace(/\.$/,'');
  if(url.protocol!=='https:'||url.username||url.password||url.port||host.startsWith('[')||isIP(host)||!host.includes('.')||/\.(?:localhost|local|internal|home\.arpa)$/.test(host))refuse();
  let addresses;try{addresses=await lookup(host);}catch{refuse();}
  if(!addresses.length||!addresses.every(item=>isPublicAddress(item.address)))refuse();
  const headers=Object.fromEntries(new Headers(options.headers).entries());
  const body=options.body===undefined||options.body===null?null:Buffer.from(String(options.body));
  if(body)headers['content-length']=String(body.length);
  return new Promise((resolve,reject)=>{
   const pinned=(name,opts,callback)=>opts.all?callback(null,addresses):callback(null,addresses[0].address,addresses[0].family);
   const req=request(url,{method:options.method||'GET',headers,lookup:pinned,agent:false,signal:options.signal??undefined},res=>{
    const parts=[];let size=0;
    res.on('data',part=>{
     size+=part.length;
     // Settle first: destroying the reply means neither 'end' nor an error may ever follow.
     if(size>maxBytes){reject(new Error('The identity provider reply is too large.'));req.destroy();return;}
     parts.push(part);
    });
    res.on('error',reject);
    res.on('close',()=>{if(res.complete===false)reject(new Error('The identity provider reply was cut off.'));});
    res.on('end',()=>{
     if(size>maxBytes)return;
     const status=res.statusCode,type=res.headers['content-type'];
     const reply={status,headers:{...(type?{'content-type':type}:{}),...(res.headers['www-authenticate']?{'www-authenticate':res.headers['www-authenticate']}:{})}};
     try{resolve(new Response([204,205,304].includes(status)?null:Buffer.concat(parts),reply));}catch(error){reject(error);}
    });
   });
   const timer=setTimeout(()=>req.destroy(new Error('The identity provider did not answer in time.')),timeoutMs);timer.unref?.();
   req.on('error',error=>{clearTimeout(timer);reject(error);});
   req.on('close',()=>clearTimeout(timer));
   req.end(body??undefined);
  });
 };
}

export const productionSsoNetwork=Object.freeze({fetch:createSsoFetch(),resolveTxt:name=>dnsResolveTxt(name)});
