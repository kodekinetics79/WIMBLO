import test from 'node:test';
import assert from 'node:assert/strict';
import {createSsoFetch,isPublicAddress} from '../server/production/ssoNetwork.js';

test('only public unicast addresses count as public',()=>{
 for(const address of ['8.8.8.8','93.184.216.34','2606:4700:4700::1111'])assert.equal(isPublicAddress(address),true,address);
 for(const address of ['127.0.0.1','10.1.2.3','172.16.0.1','172.31.255.255','192.168.1.1','169.254.169.254','100.64.0.1','0.0.0.0','224.0.0.1','255.255.255.255','198.18.0.1','::1','::','fe80::1','fc00::1','fd00:ec2::254','ff02::1','::ffff:127.0.0.1','::ffff:8.8.8.8','64:ff9b::a00:1','2002:7f00:1::','2001:db8::1','2001::1','nonsense',''])
  assert.equal(isPublicAddress(address),false,address);
});

test('discovery refuses anything but public https before it connects',async()=>{
 let connected=0;
 const fetch=createSsoFetch({lookup:async host=>host==='mixed.example.com'?[{address:'8.8.8.8',family:4},{address:'10.0.0.1',family:4}]:[{address:'127.0.0.1',family:4}],request:()=>{connected++;throw new Error('connected');}});
 for(const url of ['http://idp.example.com/x','https://127.0.0.1/x','https://[::1]/x','https://2130706433/x','https://localhost/x','https://idp.localhost/x','https://printer.local/x','https://metadata.internal/x','https://intranet/x','https://user:secret@idp.example.com/x','https://idp.example.com:8443/x','https://idp.example.com/x','https://mixed.example.com/x','file:///etc/passwd'])
  await assert.rejects(fetch(url,{}),/identity provider address/i,url);
 assert.equal(connected,0);
});

test('a public host is contacted only at the address that was checked, and redirects and oversized replies are not followed',async()=>{
 const {EventEmitter}=await import('node:events');
 const fake=(status,body,headers={})=>(url,options,onResponse)=>{
  const req=new EventEmitter();req.setTimeout=()=>{};req.destroy=error=>queueMicrotask(()=>req.emit('error',error));
  req.end=()=>{
   options.lookup('idp.example.com',{},(error,address)=>assert.equal(address,'93.184.216.34'));
   options.lookup('idp.example.com',{all:true},(error,list)=>assert.deepEqual(list,[{address:'93.184.216.34',family:4}]));
   const res=new EventEmitter();res.statusCode=status;res.headers=headers;res.destroy=()=>{};
   onResponse(res);queueMicrotask(()=>{res.emit('data',Buffer.from(body));res.emit('end');});
  };
  return req;
 };
 const lookup=async()=>[{address:'93.184.216.34',family:4}];
 const ok=await createSsoFetch({lookup,request:fake(200,'{"a":1}',{'content-type':'application/json'})})('https://idp.example.com/x',{});
 assert.deepEqual(await ok.json(),{a:1});
 const moved=await createSsoFetch({lookup,request:fake(302,'',{location:'http://169.254.169.254/'})})('https://idp.example.com/x',{});
 assert.equal(moved.status,302);
 await assert.rejects(createSsoFetch({lookup,request:fake(200,'x'.repeat(20)),maxBytes:10})('https://idp.example.com/x',{}),/too large/i);
});

test('a reply over the size limit is refused from a real connection, not left hanging',async t=>{
 const {createServer,request}=await import('node:http');
 const server=createServer((req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.write('x'.repeat(200_000));});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>{server.closeAllConnections();server.close();});
 // The address check runs as usual; only the socket goes to the local server.
 const fetch=createSsoFetch({lookup:async()=>[{address:'93.184.216.34',family:4}],maxBytes:1000,timeoutMs:60_000,
  request:(url,options,onResponse)=>request({host:'127.0.0.1',port:server.address().port,method:options.method,agent:false},onResponse)});
 let timer;
 const hung=new Promise((resolve,reject)=>{timer=setTimeout(()=>reject(new Error('the request never settled')),5000);});
 try{await assert.rejects(Promise.race([fetch('https://idp.example.com/x',{}),hung]),/too large/i);}finally{clearTimeout(timer);}
});
