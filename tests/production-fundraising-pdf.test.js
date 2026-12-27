import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {inflateSync} from 'node:zlib';
import {renderDocumentPdf} from '../server/production/fundraisingPdf.js';
import {buildAnnualReceiptSnapshot} from '../server/production/fundraisingAnnualReceipts.js';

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

// Every page as the list of text runs on it, decoded through each font's own ToUnicode map.
function drawnPages(pdf){
  const objects=new Map([...pdf.toString('latin1').matchAll(/(\d+) 0 obj\n([\s\S]*?)\nendobj/g)].map(match=>[match[1],match[2]]));
  const stream=id=>inflateSync(Buffer.from(objects.get(id).match(/stream\n([\s\S]*?)\nendstream/)[1],'latin1')).toString('latin1');
  const fonts=resources=>Object.fromEntries([...objects.get(resources).matchAll(/\/(F\d+) (\d+) 0 R/g)].map(([,name,id])=>[name,
    [...stream(objects.get(id).match(/\/ToUnicode (\d+) 0 R/)[1]).match(/\[(.*)\]/)[1].matchAll(/<([0-9a-f ]*)>/g)]
      .map(entry=>entry[1].split(' ').filter(Boolean).map(hex=>String.fromCodePoint(parseInt(hex,16))).join(''))]));
  return [...objects.values()].filter(body=>/\/Type \/Page\b(?!s)/.test(body)).map(page=>{
    const map=fonts(page.match(/\/Resources (\d+) 0 R/)[1]);
    return [...stream(page.match(/\/Contents (\d+) 0 R/)[1]).matchAll(/BT\n([\s\S]*?)ET/g)].map(([,block])=>{
      const font=map[block.match(/\/(F\d+) [\d.]+ Tf/)[1]];
      return [...block.matchAll(/<([0-9a-f]+)>/g)].flatMap(hex=>hex[1].match(/..../g)).map(code=>font[parseInt(code,16)]).join('');
    });
  });
}

test('a receipt prints the fixed tax line only where its stored record carries one',async()=>{
  const words=async document=>drawnPages(await renderDocumentPdf(document)).flat().join('\n');
  const earlier=receipt('Riley Morgan');
  assert.match(await words(earlier),/Tax treatment: Not determined\./);
  const {taxDeductibility,...snapshot}=earlier.snapshot;
  const current=await words({...earlier,snapshot});
  assert.doesNotMatch(current,/Tax treatment|undefined/);assert.match(current,/Approved synthetic words\./);
});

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

test('a gift split across the most designations breaks inside its row, never one page per line',async()=>{
  const document=statement(0),names=gift=>Array.from({length:100},(_,i)=>`Designation ${gift}-${String(i+1).padStart(3,'0')}`);
  document.snapshot.lines=[1,2].map(gift=>({giftId:ID(gift),giftDate:`2025-0${gift}-01`,giftType:'cash',amountCents:100,receiptNumber:null,
    allocations:names(gift).map(name=>({name,amountCents:1}))}));
  const pages=drawnPages(await renderDocumentPdf(document)),runs=pages.flat();
  assert.ok(pages.length<=12,`${pages.length} pages`);
  for(const name of [...names(1),...names(2)])assert.equal(runs.filter(run=>run===name).length,1,name);
  assert.equal(runs.filter(run=>run==='USD 0.01').length,200);
  for(const page of pages.slice(0,-1))assert.ok(page.length>=30,`a page holds only ${page.length} runs`);
});

test('a long paragraph breaks across pages line by line and keeps every character in order',async()=>{
  const unbroken=receipt();unbroken.snapshot.policy={...policy,wording:'Ж'.repeat(4000)};
  const pages=drawnPages(await renderDocumentPdf(unbroken));
  assert.ok(pages.length<=3,`${pages.length} pages`);
  assert.equal(pages.flat().join('').split('Ж').length-1,4000);
  const words=Array.from({length:1500},(_,i)=>`word${String(i).padStart(4,'0')}`),spaced=receipt();
  spaced.snapshot.policy={...policy,wording:words.join(' ')};
  const spread=drawnPages(await renderDocumentPdf(spaced));
  assert.ok(spread.length<=4,`${spread.length} pages`);
  assert.deepEqual(spread.flat().join(' ').match(/word\d{4}/g),words);
});

test('a Persian name keeps its zero-width non-joiner; elsewhere invisible characters stay refused',async()=>{
  for(const name of ['رضا\u200cزاده','می\u200cروم'])assert.equal((await renderDocumentPdf(receipt(name))).subarray(0,5).toString(),'%PDF-');
  // The non-joiner takes effect: the letters around it are drawn differently than when they run together.
  assert.notEqual(sha(await renderDocumentPdf(receipt('می\u200cروم'))),sha(await renderDocumentPdf(receipt('میروم'))));
  for(const name of ['Ri\u200cley','رضا\u200dزاده','رضا\u200fزاده'])await assert.rejects(()=>renderDocumentPdf(receipt(name)),refused,JSON.stringify(name));
});

test('an annual receipt states what was received and infers nothing about deductibility',async()=>{
  const snapshot=buildAnnualReceiptSnapshot({profile,policy,party:{partyId:ID(3),displayName:'Riley Morgan'},calendarYear:2025,currency:'USD',preparedAt:'2026-01-09T00:00:00.000Z',
    gifts:[{giftId:ID(1),giftDate:'2025-03-01',amountCents:10001},{giftId:ID(2),giftDate:'2025-04-01',amountCents:10002}]});
  assert.doesNotMatch(JSON.stringify(snapshot),/deductib/i);
  const text=drawnPages(await renderDocumentPdf({kind:'annual_receipt',receiptNumber:'R-000002',issuedOn:'2026-01-10T00:00:00.000Z',snapshotSha256:'b'.repeat(64),snapshot})).flat();
  assert.doesNotMatch(text.join(' '),/deductib|tax treatment/i);
  assert.deepEqual(text.filter(run=>/USD/.test(run)),['USD 100.01','USD 100.02','USD 200.03'],'the only amounts are the gifts received and their total');
});

test('HUF and PKR documents print two decimals, as the amounts are stored',async()=>{
  for(const currency of ['HUF','PKR']){
    const base=receipt('Riley Morgan');
    const words=drawnPages(await renderDocumentPdf({...base,snapshot:{...base.snapshot,currency}})).flat().join('\n');
    assert.match(words,new RegExp(`${currency} 1,234\\.56|1,234\\.56 ${currency}`),currency);
  }
});
