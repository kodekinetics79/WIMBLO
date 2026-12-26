import PDFDocument from 'pdfkit';
import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {refuse} from './fundraisingRules.js';

// The PDF of an issued receipt or statement, drawn from its frozen snapshot and its issue facts only, so the same input
// gives the same bytes. pdfkit has no bidirectional text handling: a field is either left to right, or wholly
// right to left and drawn as one unwrapped run. Anything else is refused, never drawn wrongly.
export const RENDERER_VERSION='pdfkit-0.21.0/1';
const fontFile=name=>readFileSync(new URL(`./fonts/${name}`,import.meta.url));
// The Latin font is stored compressed to stay under the repository's 512 KiB file limit.
const LATIN='latin',ARABIC='arabic',FONTS={[LATIN]:gunzipSync(fontFile('NotoSans-Regular.ttf.gz')),[ARABIC]:fontFile('NotoSansArabic-Regular.ttf')};
const MARGIN=54,SIZE=10,SMALL=8,TITLE=12,HEAD=15;

const unsupported=()=>refuse('A name or wording cannot be drawn correctly in a PDF. Use Print instead. (PDF_TEXT_UNSUPPORTED)');
// No digits, Latin letters or brackets inside right-to-left text: their order and mirroring would need bidi handling.
const RIGHT_TO_LEFT=/^[\p{Script=Arabic}\p{Script=Inherited} .,:'\-،؛؟]+$/u;
const LEFT_TO_RIGHT=/^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Common}\p{Script=Inherited}]*$/u;

export const money=(cents,currency)=>{
  const digits=String(Math.abs(cents)).padStart(3,'0');
  return `${currency} ${cents<0?'-':''}${digits.slice(0,-2).replace(/\B(?=(\d{3})+$)/g,',')}.${digits.slice(-2)}`;
};
const label=value=>{const words=String(value).replaceAll('_',' ');return words.charAt(0).toUpperCase()+words.slice(1);};

// Words kept whole where they fit; a word wider than the box is broken between characters.
function wrap(doc,text,boxWidth){
  const fits=value=>doc.widthOfString(value)<=boxWidth,out=[];
  let line='';
  for(const word of text.match(/\s*\S+/g)||[]){
    if(fits(line+word)){line+=word;continue;}
    if(line)out.push(line);
    line=line?word.trimStart():word;
    if(fits(line))continue;
    let part='';
    for(const {segment} of new Intl.Segmenter().segment(line)){
      if(part&&!fits(part+segment)){out.push(part);part='';}
      part+=segment;
    }
    line=part;
  }
  out.push(line||' ');
  return out;
}

function newDocument(options={}){
  const doc=new PDFDocument({size:'LETTER',margin:MARGIN,font:null,...options});
  for(const [name,file] of Object.entries(FONTS))doc.registerFont(name,file);
  return doc.font(LATIN);
}

// One line of source text: picks the font, checks it can be drawn, and returns it as the lines that will be printed.
function measure(doc,raw,size,boxWidth){
  const value=raw.replaceAll('\t',' ');
  const rtl=/\p{Script=Arabic}/u.test(value);
  // Persian spelling uses the zero-width non-joiner (U+200C); no other invisible or control character is drawn.
  if(/[\p{Cc}\p{Cf}]/u.test(rtl?value.replaceAll('\u200c',''):value)||!(rtl?RIGHT_TO_LEFT:LEFT_TO_RIGHT).test(value)||(rtl&&/\p{Nd}/u.test(value)))unsupported();
  const face=rtl?ARABIC:LATIN,features=rtl?{features:[]}:{};
  doc.font(face).fontSize(size);
  for(const char of value)if(!doc._font.font.hasGlyphForCodePoint(char.codePointAt(0)))unsupported();
  if(rtl&&doc.widthOfString(value,features)>boxWidth)unsupported();
  const height=doc.currentLineHeight(true);
  return (rtl?[value]:wrap(doc,value,boxWidth)).map(text=>({height,
    draw:(x,at)=>doc.font(face).fontSize(size).text(text,x,at,{lineBreak:false,...features})}));
}

// Whether every line of a text can be drawn at its printed size.
function canDrawInPdf(wording,size){
  const doc=newDocument();
  try{
    for(const line of String(wording).split(/\r\n|\r|\n/))measure(doc,line,size,doc.page.width-2*MARGIN);
    return true;
  }catch(error){
    if(error.message.includes('PDF_TEXT_UNSUPPORTED'))return false;
    throw error;
  }
}

// Warnings for approved text a PDF cannot draw, one per field, as [label, printed text, printed size]. Approval is not
// refused: the text still prints from the browser; only the PDF download refuses it.
export const PDF_SIZES=Object.freeze({body:SIZE,title:TITLE,heading:HEAD});
export const pdfWarnings=fields=>fields.filter(([,value,size=SIZE])=>value&&!canDrawInPdf(value,size))
  .map(([label])=>`${label} cannot be drawn in a PDF. It still prints, but PDF download is not available for documents that show it.`);

function writer(doc){
  const width=doc.page.width-2*MARGIN,bottom=()=>doc.page.height-MARGIN;
  let y=MARGIN;
  const lines=(value,size,boxWidth)=>String(value).split(/\r\n|\r|\n/).flatMap(line=>measure(doc,line,size,boxWidth));
  const turn=()=>{doc.addPage();y=MARGIN;};
  const room=height=>{if(y+height>bottom())turn();};
  // Draws columns of printed lines side by side, continuing on new pages. pdfkit is never left to add a page itself.
  const columns=laid=>{
    const drawn=laid.map(()=>0);
    for(;;){
      let end=y;
      laid.forEach((cell,i)=>{
        let at=y;
        while(drawn[i]<cell.items.length&&at+cell.items[drawn[i]].height<=bottom()){const item=cell.items[drawn[i]++];item.draw(cell.at,at);at+=item.height;}
        end=Math.max(end,at);
      });
      if(laid.every((cell,i)=>drawn[i]===cell.items.length)){y=end;return;}
      turn();
    }
  };
  return {
    text(value,{size=SIZE,gap=3}={}){
      columns([{at:MARGIN,items:lines(value,size,width)}]);
      y+=gap;
    },
    fact(name,value){this.text(name,{size:SMALL,gap:0});this.text(value,{gap:5});},
    // cells: [{share,values:[...]}]; every value is its own field, so a name never shares a line with an amount.
    row(cells,{size=SIZE}={}){
      let x=MARGIN;
      const laid=cells.map(cell=>{
        const boxWidth=width*cell.share-6,at=x;x+=width*cell.share;
        return {at,items:cell.values.flatMap(value=>lines(value,size,boxWidth))};
      });
      // A row moves to a new page whole; only a row taller than a page is broken inside.
      const height=Math.max(...laid.map(cell=>cell.items.reduce((sum,item)=>sum+item.height,0)));
      if(height<=bottom()-MARGIN)room(height);
      columns(laid);
      y+=3;
    },
    space(height=8){y+=height;},
    signature(name){
      room(60);y+=34;
      doc.moveTo(MARGIN,y).lineTo(MARGIN+220,y).lineWidth(0.5).stroke();y+=3;
      this.text(name);
    }
  };
}

function head(page,{profile},title){
  page.text(profile.organizationName,{size:HEAD});
  page.text(profile.address);
  page.text(`Tax identifier: ${profile.taxIdentifier}`);
  page.space();
  page.text(title,{size:TITLE});
  page.space();
}
function close(page,{profile,policy},digest,{signature=false}={}){
  page.space();
  if(policy)page.text(policy.wording);else page.text('Issued before policy records.');
  if(profile.customFooter)page.text(profile.customFooter);
  if(signature)page.signature(profile.signatureLabel);
  page.space();
  page.text(`Profile version ${profile.profileVersion}. Snapshot SHA-256: ${digest}`,{size:SMALL});
}

const LAYOUTS={
  receipt(page,{snapshot,receiptNumber,issuedOn,snapshotSha256}){
    const {recipient,gift,benefits,currency}=snapshot;
    head(page,snapshot,`Receipt ${receiptNumber} · issued ${issuedOn.slice(0,10)}`);
    page.fact('Received from',recipient.displayName);
    page.fact('Gift date',gift.giftDate);
    page.fact('Gift type',label(gift.giftType));
    page.fact('Payment method',label(gift.paymentMethod));
    if(gift.externalRef)page.fact('Reference',gift.externalRef);
    page.fact('Amount received',money(gift.amountCents,currency));
    page.fact('Amount shown on this receipt',money(snapshot.monetaryCents,currency));
    if(snapshot.noncashDescription){page.fact('Donated property',snapshot.noncashDescription);page.text('No value is assigned by the organization.');}
    if(benefits){
      page.fact('Goods or services provided',benefits.description);
      if(typeof benefits.valueCents==='number')page.fact('Value of goods or services',money(benefits.valueCents,currency));
    }
    if(snapshot.taxDeductibility)page.text(`Tax treatment: ${snapshot.taxDeductibility}.`);
    close(page,snapshot,snapshotSha256,{signature:true});
  },
  annual_receipt(page,{snapshot,receiptNumber,issuedOn,snapshotSha256}){
    const {recipient,currency}=snapshot,columns=(date,amount)=>[{share:0.5,values:[date]},{share:0.5,values:[amount]}];
    head(page,snapshot,`Receipt ${receiptNumber} · issued ${issuedOn.slice(0,10)}`);
    page.fact('Annual employee receipt for',recipient.displayName);
    page.fact('Calendar year',String(snapshot.calendarYear));
    page.fact('Gifts received',String(snapshot.giftCount));
    page.space();
    page.row(columns('Gift date','Amount'),{size:SMALL});
    for(const gift of snapshot.gifts)page.row(columns(gift.giftDate,money(gift.amountCents,currency)));
    page.row(columns('Total received',money(snapshot.totalCents,currency)));
    close(page,snapshot,snapshotSha256,{signature:true});
  },
  statement(page,{snapshot,issuedOn,snapshotSha256}){
    const {recipient,period,currency,excluded}=snapshot;
    const columns=(...values)=>[0.17,0.25,0.4,0.18].map((share,index)=>({share,values:values[index]}));
    head(page,snapshot,snapshot.title);
    page.fact('For',recipient.displayName);
    page.fact(snapshot.basis==='fiscal'?'Fiscal year':'Calendar year',`${period.label} (${period.start} to ${period.end})`);
    page.fact('Issued',issuedOn.slice(0,10));
    page.fact('Gifts listed',String(snapshot.giftCount));
    page.fact('Money given',money(snapshot.cashCents,currency));
    page.space();
    page.row(columns(['Gift date'],['Amount'],['Designation'],['Receipt number']),{size:SMALL});
    for(const line of snapshot.lines){
      page.row(columns([line.giftDate],[line.amountCents===null?'In kind, no value':money(line.amountCents,currency)],
        line.allocations.flatMap(a=>a.amountCents===null||line.allocations.length===1?[a.name]:[a.name,money(a.amountCents,currency)]),
        [line.receiptNumber||'—']));
    }
    page.space();
    if(excluded.feePayments)page.text(`Fee payments are not listed: ${excluded.feePayments}.`);
    if(excluded.receiptedGifts)page.text(`Gifts already receipted and not listed: ${excluded.receiptedGifts}.`);
    page.text(snapshot.semantics);
    close(page,snapshot,snapshotSha256);
  }
};

// document: {kind, snapshot, snapshotSha256, issuedOn (ISO instant, UTC), receiptNumber?}
export function renderDocumentPdf(document){
  return new Promise((resolve,reject)=>{
    const issued=new Date(document.issuedOn);
    const doc=newDocument({pdfVersion:'1.7',info:{Producer:'Wimblo CRM',Creator:'Wimblo CRM',CreationDate:issued,ModDate:issued}});
    const chunks=[];
    doc.on('data',chunk=>chunks.push(chunk));
    doc.on('end',()=>resolve(Buffer.concat(chunks)));
    doc.on('error',reject);
    try{LAYOUTS[document.kind](writer(doc),document);doc.end();}
    catch(error){reject(error);}
  });
}
