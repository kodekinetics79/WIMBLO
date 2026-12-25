import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {inflateSync} from 'node:zlib';
import {renderDocumentPdf} from '../server/production/fundraisingPdf.js';

const ID=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const profile={profileVersion:1,organizationName:'Synthetic Trust',address:'1 Example Road\nTestville',taxIdentifier:'SYN-1',signatureLabel:'Treasurer',customFooter:null};
const policy={version:1,jurisdictionCode:'US',wording:'Approved synthetic words.'};
const receipt=(name='Zoë Morgan-Ωμέγα')=>({kind:'receipt',receiptNumber:'R-000001',issuedOn:'2026-01-10T00:00:00.000Z',snapshotSha256:'a'.repeat(64),
  snapshot:{currency:'USD',profile,policy,recipient:{displayName:name},gift:{giftDate:'2026-01-02',giftType:'cash',paymentMethod:'bank_transfer',externalRef:'REF-1',amountCents:123456},
    monetaryCents:123456,noncashDescription:null,benefits:null,taxDeductibility:'Not determined'}});
const annual={kind:'annual_receipt',receiptNumber:'R-000002',issuedOn:'2026-01-10T00:00:00.000Z',snapshotSha256:'b'.repeat(64),
  snapshot:{currency:'USD',calendarYear:2025,totalCents:300,giftCount:2,profile,policy,recipient:{displayName:'Riley Morgan'},gifts:[{giftId:ID(1),giftDate:'2025-03-01',amountCents:100},{giftId:ID(2),giftDate:'2025-04-01',amountCents:200}]}};
const statement=(lines=2)=>({kind:'statement',issuedOn:'2026-01-10T10:11:12.000Z',snapshotSha256:'c'.repeat(64),
  snapshot:{title:'Giving statement',currency:'USD',basis:'calendar',year:2025,period:{start:'2025-01-01',end:'2025-12-31',label:'2025'},profile,policy,recipient:{displayName:'Riley Morgan'},
    cashCents:100*lines,giftCount:lines+1,excluded:{feePayments:1,receiptedGifts:0},semantics:'A summary of recorded gifts.',
    lines:[...Array.from({length:lines},(_,i)=>({giftId:ID(i+10),giftDate:'2025-03-01',giftType:'cash',amountCents:100,receiptNumber:null,allocations:[{name:'Education fund',amountCents:100}]})),
      {giftId:ID(9),giftDate:'2025-04-01',giftType:'in_kind',amountCents:null,receiptNumber:null,allocations:[{name:'صندوق التعليم',amountCents:null}]}]}});
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const refused={code:'PERSISTENCE_CONFLICT'};
// The characters a PDF draws in the Arabic font, left to right as they sit on the page, decoded through its own ToUnicode map.
function drawnArabic(pdf){
  const streams=[];
  for(const match of pdf.toString('latin1').matchAll(/stream\n([\s\S]*?)\nendstream/g)){
    try{streams.push(inflateSync(Buffer.from(match[1],'latin1')).toString('latin1'));}catch{/* a font file or image */}
  }
  const maps=streams.filter(body=>body.includes('beginbfrange')).map(body=>[...body.match(/\[(.*)\]/)[1].matchAll(/<([0-9a-f ]*)>/g)]
    .map(entry=>entry[1].split(' ').filter(Boolean).map(hex=>String.fromCodePoint(parseInt(hex,16))).join('')));
  const map=maps.find(entries=>entries.some(entry=>/\p{Script=Arabic}/u.test(entry)));
  const runs=streams.flatMap(body=>[...body.matchAll(/\/F2 [\d.]+ Tf\s+([\s\S]*?)ET/g)]);
  assert.equal(runs.length,1,'one field uses the Arabic font');
  return [...runs[0][1].matchAll(/<([0-9a-f]+)>/g)].flatMap(hex=>hex[1].match(/..../g)).map(code=>map[parseInt(code,16)]).join('');
}

test('the same snapshot gives the same bytes, here and in another process',async()=>{
  const here=[];
  for(const document of [receipt(),annual,statement()]){
    const first=await renderDocumentPdf(document),second=await renderDocumentPdf(document);
    assert.equal(first.subarray(0,5).toString(),'%PDF-');assert.ok(first.equals(second));
    here.push(sha(first));
  }
  const script=`import {createHash} from 'node:crypto';import {renderDocumentPdf} from ${JSON.stringify(new URL('../server/production/fundraisingPdf.js',import.meta.url).href)};
    const out=[];for(const d of JSON.parse(process.argv[1]))out.push(createHash('sha256').update(await renderDocumentPdf(d)).digest('hex'));process.stdout.write(out.join(','));`;
  const there=execFileSync(process.execPath,['--input-type=module','-e',script,JSON.stringify([receipt(),annual,statement()])],{cwd:fileURLToPath(new URL('../',import.meta.url))}).toString();
  assert.equal(there,here.join(','));
});

test('the issue facts are part of the file',async()=>{
  const one=await renderDocumentPdf(receipt()),other=await renderDocumentPdf({...receipt(),receiptNumber:'R-000009'});
  assert.notEqual(sha(one),sha(other));
  assert.match(one.toString('latin1'),/D:20260110000000Z/);
});

test('a long statement runs over several pages',async()=>{
  const pdf=await renderDocumentPdf(statement(120));
  assert.ok((pdf.toString('latin1').match(/\/Type \/Page\b(?!s)/g)||[]).length>=3);
});

test('a right-to-left name with a space is drawn as one shaped run, so the words keep their order',async()=>{
  // Visually the last word sits leftmost and every word reads right to left. Drawing word by word would swap the two.
  assert.equal(drawnArabic(await renderDocumentPdf(receipt('محمد علي'))),[...'محمد علي'].reverse().join(''));
});

test('text the fonts or the layout cannot draw correctly is refused, never drawn wrongly',async()=>{
  for(const name of ['王小明','דוד','राम','Ali علي','علي 12','علي ١٢','(علي)','Riley 😀','Riley\u202eMorgan','محمد '.repeat(60).trim()]){
    await assert.rejects(()=>renderDocumentPdf(receipt(name)),error=>{
      assert.equal(error.code,refused.code,name);assert.match(error.message,/PDF_TEXT_UNSUPPORTED/);assert.doesNotMatch(error.message,/علي|Riley|王/);return true;
    },name);
  }
});
