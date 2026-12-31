import test from 'node:test';
import assert from 'node:assert/strict';
import {alsoNeeded,functionFor} from '../server/production/functionCatalog.js';
import {textingMigrations} from '../server/persistence/textingMigrations.js';
import {CAPABILITY_CATALOG} from '../server/production/moduleService.js';
import {estimate,keywordOf,quietAt,segments,toE164,withStopNotice} from '../shared/sms.js';

test('Phone numbers become E.164 or nothing',()=>{
 assert.equal(toE164('(555) 010-1234','1'),'+15550101234');
 assert.equal(toE164('1 555 010 1234','1'),'+15550101234');
 assert.equal(toE164('+44 20 7946 0958','1'),'+442079460958');
 assert.equal(toE164('00 44 20 7946 0958','1'),'+442079460958');
 for(const bad of ['','12345','ext. 9','555-010-1234 x2','+1234567890123456',null])assert.equal(toE164(bad,'1'),null,String(bad));
});

test('Segments follow the GSM-7 and UCS-2 limits',()=>{
 const count=text=>segments(text).count;
 assert.deepEqual(segments('Hello'),{encoding:'GSM-7',units:5,count:1});
 assert.equal(count('a'.repeat(160)),1);assert.equal(count('a'.repeat(161)),2);assert.equal(count('a'.repeat(307)),3);
 assert.equal(segments('€').units,2);
 assert.deepEqual(segments('héllo 😀'),{encoding:'UCS-2',units:8,count:1});
 assert.equal(count('ü'.repeat(160)),1);
 assert.equal(count('汉'.repeat(70)),1);assert.equal(count('汉'.repeat(71)),2);
 assert.equal(count(''),0);
});

test('Cost is segments times recipients times the price',()=>{
 assert.deepEqual(estimate('a'.repeat(200),3,8300),{encoding:'GSM-7',segments:2,recipients:3,totalSegments:6,costMicros:49800});
});

test('STOP, START and HELP are read from the whole message only',()=>{
 for(const word of ['STOP',' stop. ','Unsubscribe','CANCEL','end','QUIT','STOPALL','revoke','optout','OPT-OUT'])assert.equal(keywordOf(word),'stop',word);
 for(const word of ['START','unstop'])assert.equal(keywordOf(word),'start',word);
 for(const word of ['HELP','info'])assert.equal(keywordOf(word),'help',word);
 for(const word of ['please stop by','yes','thanks',''])assert.equal(keywordOf(word),null,word);
});

test('Quiet hours use the workspace time zone and may cross midnight',()=>{
 const night={start:21*60,end:9*60};
 assert.equal(quietAt(new Date('2026-01-15T02:30:00Z'),'America/New_York',night),true);
 assert.equal(quietAt(new Date('2026-01-15T14:00:00Z'),'America/New_York',night),false);
 assert.equal(quietAt(new Date('2026-01-15T13:59:00Z'),'America/New_York',night),true);
 assert.equal(quietAt(new Date('2026-07-15T13:00:00Z'),'America/New_York',night),false);
 assert.equal(quietAt(new Date('2026-01-15T12:00:00Z'),'UTC',{start:12*60,end:13*60}),true);
 assert.equal(quietAt(new Date('2026-01-15T13:00:00Z'),'UTC',{start:12*60,end:13*60}),false);
 assert.equal(quietAt(new Date('2026-01-15T03:00:00Z'),'UTC',{start:0,end:0}),false,'equal ends mean no quiet hours');
});

test('A campaign message always says how to opt out',()=>{
 assert.equal(withStopNotice('Gala tonight'),'Gala tonight\nReply STOP to opt out.');
 assert.equal(withStopNotice('Text STOP to end these.'),'Text STOP to end these.');
 assert.equal(withStopNotice('Reply stop to end these.'),'Reply stop to end these.');
 assert.equal(withStopNotice('Meet at the bus STOP'),'Meet at the bus STOP\nReply STOP to opt out.','the word alone is not the notice');
});

test('Turning texting off stops campaigns too',()=>{
 assert.deepEqual(alsoNeeded('/api/texting/campaigns/x/continue'),['core.texting']);
 assert.equal(functionFor('/api/texting/campaigns').key,'marketing.texting');
});

test('The capability catalog names the migration that adds texting',()=>{
 const [{version}]=textingMigrations((version,name,statements)=>({version,name,statements}));
 for(const code of ['core','marketing'])assert.ok(CAPABILITY_CATALOG.find(item=>item.code===code).implementation.migrations.includes(String(version)),code);
});
