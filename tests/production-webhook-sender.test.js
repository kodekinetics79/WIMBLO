// Outgoing webhooks: only public https addresses are called, the connection is pinned to the checked address, and the
// body is signed so a receiver can tell it came from us.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {createWebhookSender,privateAddress,publicNames,signatureFor,webhookUrl} from '../server/production/publicApi/outbound.js';

test('only public https addresses without credentials are accepted',()=>{
 assert.equal(webhookUrl('https://hooks.example.org/wimblo?x=1').hostname,'hooks.example.org');
 for(const bad of ['http://example.org/x','ftp://example.org','https://user:pw@example.org/x','https://example.org:22/x',
  'https://localhost/x','https://app.localhost/x','https://db.internal/x','https://printer.local/x','https://intranet/x',
  'https://127.0.0.1/x','https://10.1.2.3/x','https://[::1]/x','https://2130706433/x','https://0x7f.1/x',
  'https://169.254.169.254/latest','not a url','https://example.org/'+'a'.repeat(2000),'https://example.org./#f'])
  assert.throws(()=>webhookUrl(bad),{name:'RefusedAddress'},bad);
});

test('private, loopback, link-local and other special addresses are recognised in every spelling',()=>{
 for(const address of ['0.0.0.0','10.0.0.1','100.64.0.1','127.8.8.8','169.254.169.254','172.16.0.1','172.31.255.255','192.0.0.8',
  '192.168.1.1','198.18.0.1','224.0.0.1','255.255.255.255','::','::1','fe80::1','fc00::1','fd12::9','ff02::1',
  '::ffff:127.0.0.1','::ffff:10.0.0.1','64:ff9b::7f00:1','2002:7f00:1::','2001::1','2001:db8::1'])
  assert.equal(privateAddress(address),true,address);
 for(const address of ['8.8.8.8','93.184.216.34','172.32.0.1','2606:4700:4700::1111','::ffff:8.8.8.8'])
  assert.equal(privateAddress(address),false,address);
});

test('a name that resolves to any private address is never connected to',async()=>{
 let connected=0;
 const send=createWebhookSender({resolve:async()=>[{address:'93.184.216.34',family:4},{address:'10.0.0.5',family:4}],transport:async()=>{connected++;return 200;}});
 assert.deepEqual(await send({url:'https://hooks.example.org/x',body:'{}',headers:{}}),{ok:false,status:null,code:'BLOCKED_ADDRESS'});
 assert.equal(connected,0);
});

test('the request goes to the address that was checked, and every outcome is reported without the response',async()=>{
 const seen=[],resolve=async()=>[{address:'93.184.216.34',family:4}];
 const send=status=>createWebhookSender({resolve,transport:async request=>{seen.push(request);if(status instanceof Error)throw status;return status;}});
 assert.deepEqual(await send(204)({url:'https://hooks.example.org/x',body:'{"a":1}',headers:{'X-A':'1'}}),{ok:true,status:204,code:null});
 assert.equal(seen[0].address,'93.184.216.34');
 assert.equal(seen[0].url.hostname,'hooks.example.org');
 assert.deepEqual(await send(302)({url:'https://hooks.example.org/x',body:'{}',headers:{}}),{ok:false,status:302,code:'HTTP_STATUS'});
 assert.deepEqual(await send(new Error('secret reason'))({url:'https://hooks.example.org/x',body:'{}',headers:{}}),{ok:false,status:null,code:'NETWORK'});
 const failing=createWebhookSender({resolve:async()=>{throw new Error('nxdomain');},transport:async()=>200});
 assert.deepEqual(await failing({url:'https://hooks.example.org/x',body:'{}',headers:{}}),{ok:false,status:null,code:'DNS'});
});

test('the signature covers the time and the exact body',()=>{
 assert.equal(signatureFor('s3cret','{"a":1}',1700000000),
  't=1700000000,v1='+createHmac('sha256','s3cret').update('1700000000.{"a":1}').digest('hex'));
});

// dns.lookup runs on four shared threads and cannot be stopped, so a slow nameserver would hold up other work.
const names=(four,six,seen={cancelled:0})=>publicNames({deadlineMs:20,Resolver:class{
 constructor(){this.waiting=[];}
 resolve4(){return four(this);}
 resolve6(){return six(this);}
 cancel(){seen.cancelled++;for(const stop of this.waiting.splice(0))stop(Object.assign(new Error('cancelled'),{code:'ECANCELLED'}));}
}});
const answer=(...list)=>async()=>list,fails=code=>async()=>{throw Object.assign(new Error(code),{code});};
const silent=client=>new Promise((_,reject)=>client.waiting.push(reject));

test('a name is looked up without the shared threads, keeping both address families',async()=>{
 assert.deepEqual(await names(answer('93.184.216.34'),answer('2606:4700:4700::1111'))('hooks.example.org'),
  [{address:'93.184.216.34',family:4},{address:'2606:4700:4700::1111',family:6}]);
 for(const none of ['ENODATA','ENOTFOUND'])assert.deepEqual(await names(answer('93.184.216.34'),fails(none))('hooks.example.org'),[{address:'93.184.216.34',family:4}]);
 // A family that cannot be checked refuses the name.
 await assert.rejects(names(answer('93.184.216.34'),fails('ESERVFAIL'))('hooks.example.org'),{code:'ESERVFAIL'});
 const send=createWebhookSender({resolve:names(answer('93.184.216.34'),answer('fd12::9')),transport:async()=>assert.fail('connected')});
 assert.equal((await send({url:'https://hooks.example.org/x',body:'{}',headers:{}})).code,'BLOCKED_ADDRESS');
});

test('a lookup that gets no answer is cancelled',async()=>{
 const seen={cancelled:0};
 await assert.rejects(names(silent,silent,seen)('hooks.example.org'),{code:'ECANCELLED'});
 assert.ok(seen.cancelled>0);
});
