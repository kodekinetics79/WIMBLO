import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import {signInAgain,unconfirmedSignIn} from '../../shared/signInAgain.js';
import {formatSalesAmount,isSalesCurrency,parseSalesAmount,salesScale,salesScaleFields} from '../../shared/salesMoney.js';
import {useWording} from './wording.jsx';
import './SalesCatalog.css';

const PAGE=20;
const SKU=/^[A-Z0-9][A-Z0-9._-]{0,63}$/;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const first={status:'active',offset:0,q:''};
const validName=name=>typeof name==='string'&&name.trim().length>0&&name.length<=160;
const validProduct=p=>p&&typeof p.productId==='string'&&UUID.test(p.productId)&&typeof p.sku==='string'&&SKU.test(p.sku)&&
 validName(p.name)&&['product','service'].includes(p.kind)&&typeof p.currency==='string'&&/^[A-Z]{3}$/.test(p.currency)&&
 Number.isSafeInteger(p.unitPriceCents)&&p.unitPriceCents>=0&&['active','archived'].includes(p.status)&&
 Number.isSafeInteger(p.version)&&p.version>=1;
function validPage(result,status){
 const rows=result?.products;
 return Array.isArray(rows)&&rows.length<=PAGE&&typeof result.hasMore==='boolean'&&
  rows.every(row=>validProduct(row)&&row.status===status)&&new Set(rows.map(row=>row.productId)).size===rows.length;
}
function prepare(editor){
 const {original,action}=editor,name=editor.name.trim();
 if(!validName(name))return 'Enter a name of up to 160 characters.';
 const currency=original?.currency??editor.currency.trim().toUpperCase();
 const digits=salesScale(currency);
 if(digits===null)return 'Enter a supported currency code, such as USD, JPY or KWD.';
 const unitPriceCents=parseSalesAmount(editor.price,currency);
 if(unitPriceCents===null)return 'Enter a price from 0 to '+formatSalesAmount(Number.MAX_SAFE_INTEGER,currency)+
  (digits?' with up to '+digits+' decimal places.':' in whole units.');
 if(original){
  if(!isSalesCurrency(original.currency,original.currencyScale))return 'Review the original currency before editing this item.';
  const status=action==='archive'?'archived':action==='restore'?'active':original.status;
  if(name===original.name&&unitPriceCents===original.unitPriceCents&&status===original.status)return 'Change the name or unit price before saving.';
  return {method:'PATCH',path:'/crm/products/'+original.productId,
   body:{expectedVersion:original.version,name,unitPriceCents,status,...salesScaleFields(currency)},
   expected:{...original,name,unitPriceCents,status,version:original.version+1}};
 }
 const sku=editor.sku.trim().toUpperCase();
 if(!SKU.test(sku))return 'Start the SKU with a letter or number. Use up to 64 letters, numbers, periods, hyphens or underscores.';
 if(!['product','service'].includes(editor.kind))return 'Choose product or service.';
 const body={productId:crypto.randomUUID(),sku,name,kind:editor.kind,unitPriceCents,currency,...salesScaleFields(currency)};
 return {method:'POST',path:'/crm/products',body,expected:{...body,status:'active',version:1}};
}
function confirmed(product,expected){
 return validProduct(product)&&isSalesCurrency(product.currency,product.currencyScale)&&['productId','sku','name','kind','unitPriceCents','currency','status','version'].every(key=>product[key]===expected[key]);
}
const uncertain=e=>!e?.status||e.status>=500||e.status===408||e.code==='UNREADABLE_RESPONSE';

export default function SalesCatalog({client,readOnly=false}){
 const {defaultCurrency}=useWording();
 const enabled=Boolean(client&&!client.synthetic);
 const [open,setOpen]=useState(false),[filter,setFilter]=useState(first),[search,setSearch]=useState('');
 const [page,setPage]=useState(null),[busy,setBusy]=useState(''),[editor,setEditor]=useState(null);
 const [retry,setRetry]=useState(null),[stale,setStale]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const operation=useRef(null),pending=useRef(null),current=useRef(null),allowed=useRef(false);
 const alert=useRef(null),title=useRef(null),returnTo=useRef(null);
 const hold=useLoadFocus();
 const editable=enabled&&!readOnly,locked=Boolean(busy||retry),draft=editable?editor:null;
 const priceScale=draft?salesScale(draft.currency.trim().toUpperCase()):null;
 const changingStatus=draft?.action==='archive'||draft?.action==='restore';
 function edit(value){current.current=value;setEditor(value);}
 useEffect(()=>{
  allowed.current=editable;
  return ()=>{
   allowed.current=false;operation.current?.abort();operation.current=null;pending.current=null;current.current=null;
  };
 },[client,editable]);
 useEffect(()=>{
  setOpen(false);setPage(null);setBusy('');setRetry(null);edit(null);setError('');setNotice('');setSearch('');setFilter(first);setStale(false);
 },[client,editable]);
 useEffect(()=>{
  if(draft)title.current?.focus();
  else if(returnTo.current){returnTo.current.focus();returnTo.current=null;}
 },[draft?.action]);
 useEffect(()=>{const free=hold.claim();if(free&&(error||notice))alert.current?.focus();},[error,notice]);
 async function load(next,success='',reviewStale=false){
  if(!enabled||operation.current||pending.current||(current.current&&!reviewStale))return;
  hold.start(!success);
  const controller=new AbortController();
  operation.current=controller;
  setBusy('load');setError('');setNotice(success);setPage(null);setFilter(next);setSearch(next.q);setStale(false);edit(null);
  try{
   const path='/crm/products?status='+next.status+'&limit='+PAGE+'&offset='+next.offset+(next.q?'&q='+encodeURIComponent(next.q):'');
   const result=await client.request(path,{signal:controller.signal});
   if(controller.signal.aborted)return;
   if(!validPage(result,next.status))throw new Error('Invalid catalog page');
   setPage(result);
  }catch(e){
   if(controller.signal.aborted)return;
   hold.settle();setError(signInAgain(e)||(e?.status===403?'You do not have access to the catalog.':'Could not load the catalog. Refresh the catalog to try again.'));
  }finally{
   if(operation.current===controller){operation.current=null;setBusy('');}
  }
 }
 function toggle(){
  if(operation.current||pending.current||current.current)return;
  setOpen(!open);
  if(!open)return load(filter);
  setPage(null);
 }
 function begin(action,original,event){
  if(original&&!isSalesCurrency(original.currency,original.currencyScale))return;
  if(!allowed.current||operation.current||current.current||pending.current||stale||!page)return;
  returnTo.current=event?.currentTarget;
  setError('');setNotice('');
  edit({action,original,name:original?.name??'',sku:original?.sku??'',kind:original?.kind??'product',
   price:original?formatSalesAmount(original.unitPriceCents,original.currency):'',currency:original?.currency??defaultCurrency??''});
 }
 function change(field,value){
  if(!allowed.current||operation.current||pending.current||current.current!==draft||changingStatus||stale)return;
  edit({...draft,[field]:value});setError('');
 }
 function cancel(){
  if(operation.current||pending.current||stale)return;
  edit(null);setError('');
 }
 async function save(event,replay=null){
  event?.preventDefault();
  if(!allowed.current||!draft||draft!==current.current||operation.current||stale||pending.current!==replay)return;
  const request=replay??prepare(draft);
  if(typeof request==='string'){setError(request);return;}
  const {method,path,body,expected}=request;
  const controller=new AbortController();
  operation.current=controller;setBusy('save');setError('');
  try{
   const result=await client.request(path,{method,body,signal:controller.signal});
   if(controller.signal.aborted)return;
   if(!confirmed(result?.product,expected))throw new Error('Unverified product');
  }catch(e){
   if(controller.signal.aborted)return;
   if(method==='POST'&&(uncertain(e)||(replay&&e?.status!==409))){
    pending.current=request;setRetry(request);
    setError(unconfirmedSignIn(e,'Creation is still unconfirmed.')||'Creation could not be confirmed. Keep this catalog open and retry the same item.');
   }else if(method==='POST'&&e?.status===409&&!replay){
    setError('This SKU is already in use. Check active and archived items or enter a different SKU.');
   }else if(e?.status===409||e?.status===404||uncertain(e)){
    pending.current=null;setRetry(null);setStale(true);
    setError(replay?'The original item may already exist. Refresh the catalog and verify its SKU before adding another item.':
     'The item changed or the save could not be confirmed. Refresh the catalog to review the current record before editing again.');
   }else{
    setError(signInAgain(e)||(e?.status===401||e?.status===403?'Check your access and sign in again if necessary.':'The item could not be saved. Check the details and try again.'));
   }
   return;
  }finally{
   if(operation.current===controller){operation.current=null;setBusy('');}
  }
  pending.current=null;setRetry(null);returnTo.current=null;edit(null);
  const message={create:'created',edit:'updated',archive:'archived',restore:'restored'}[draft.action];
  const next=method==='POST'?{...first,q:expected.sku}:
   changingStatus&&page.products.length===1?{...filter,offset:Math.max(0,filter.offset-PAGE)}:filter;
  return load(next,expected.sku+' '+message+'.');
 }
 if(!enabled)return null;
 const disabled=locked||stale;
 const refresh=()=>load(stale&&draft?.action==='create'?{...first,q:draft.sku.trim().toUpperCase()}:filter,'',stale);
 const submitLabel={create:'Create item',edit:'Save changes',archive:'Confirm archive',restore:'Confirm restore'}[draft?.action];
 return <section className="sales-catalog" aria-labelledby="catalog-toggle">
  <h2><button id="catalog-toggle" type="button" aria-controls="sales-catalog-body" aria-expanded={open}
   disabled={locked||Boolean(draft)} onClick={toggle}>Products and services</button></h2>
  <div id="sales-catalog-body" hidden={!open}>
   {open?<div className="catalog-body">
    <form className="catalog-filters" aria-label="Search catalog" onSubmit={event=>{
     event.preventDefault();if(!draft&&!locked)return load({...filter,q:search.trim(),offset:0});
    }}>
     <label>Search by SKU or name<input type="search" name="productSearch" value={search} maxLength={160} disabled={locked||Boolean(draft)} onChange={e=>setSearch(e.target.value)}/></label>
     <button type="submit" className="catalog-secondary" disabled={locked||Boolean(draft)}>Search catalog</button>
     <label>Status<select name="productStatus" value={filter.status} disabled={locked||Boolean(draft)}
      onChange={e=>load({status:e.target.value,q:search.trim(),offset:0})}>
      <option value="active">Active</option><option value="archived">Archived</option>
     </select></label>
     {editable?<button type="button" disabled={locked||!page||Boolean(draft)} onClick={event=>begin('create',null,event)}>Add product or service</button>:null}
    </form>
    {notice?<p role="status" className="prod-notice" ref={error?null:alert} tabIndex={-1}>{notice}</p>:null}
    {error?<div role="alert" className="prod-inline-error" ref={alert} tabIndex={-1}>
     <p>{error}</p>
     {retry&&editable?<button type="button" disabled={Boolean(busy)} onClick={()=>save(null,retry)}>Retry create</button>:null}
     {stale||!page?<button type="button" disabled={locked} onClick={refresh}>Refresh catalog</button>:null}
    </div>:null}
    {busy?<p role="status">{busy==='save'?'Saving item…':'Loading catalog…'}</p>:null}
    {draft?<form className="catalog-editor" aria-labelledby="catalog-editor-title" onSubmit={event=>save(event)}>
     <h3 ref={title} tabIndex={-1} id="catalog-editor-title">{{create:'Add product or service',edit:'Edit item',archive:'Archive item',restore:'Restore item'}[draft.action]}</h3>
     {draft.original?<p><strong>{draft.sku}</strong> · {draft.kind} · {draft.currency}</p>:null}
     {changingStatus?<p>{draft.name} · {draft.currency} {draft.price}. {draft.action==='archive'?'This item will move to the archived catalog.':'This item will return to the active catalog.'}</p>:
     <div className="catalog-inputs">
      {!draft.original?<><label>SKU<input name="productSku" required maxLength={64} value={draft.sku} disabled={disabled} onChange={e=>change('sku',e.target.value)}/></label>
       <label>Type<select name="productKind" value={draft.kind} disabled={disabled} onChange={e=>change('kind',e.target.value)}>
        <option value="product">Product</option><option value="service">Service</option>
       </select></label></>:null}
      <label>Name<input name="productName" required maxLength={160} disabled={disabled} value={draft.name} onChange={e=>change('name',e.target.value)}/></label>
      <label>Unit price<input name="productPrice" required inputMode={priceScale===0?'numeric':'decimal'} placeholder={priceScale===0?'0':priceScale===3?'0.000':'0.00'} maxLength={20} value={draft.price} disabled={disabled} onChange={e=>change('price',e.target.value)}/></label>
      {!draft.original?<><label>Currency<input name="productCurrency" autoCapitalize="characters" autoCorrect="off" aria-describedby="catalog-currency-help" required maxLength={3} value={draft.currency} disabled={disabled} onChange={e=>change('currency',e.target.value)}/></label>
       <small id="catalog-currency-help">{priceScale===null?'Enter a supported code, such as USD, JPY or KWD.':priceScale===0?'Enter whole units only.':'Use up to '+priceScale+' decimal places.'}</small></>:null}
     </div>}
     <div className="catalog-actions"><button type="submit" disabled={disabled}>{submitLabel}</button>
      <button type="button" className="catalog-secondary" disabled={disabled} onClick={cancel}>Cancel</button></div>
    </form>:null}
    {page?<>
     <p role="status">{page.products.length?statusesText(filter):filter.q?'No matches in the '+filter.status+' catalog.':'No '+filter.status+' products or services.'}</p>
     <ul className="catalog-products">{page.products.map(row=><li key={row.productId} data-product-id={row.productId}>
      <div><strong id={'catalog-'+row.productId}>{row.name}</strong><p>{row.sku} · {row.kind}</p></div>
      <span>{isSalesCurrency(row.currency,row.currencyScale)?row.currency+' '+formatSalesAmount(row.unitPriceCents,row.currency):row.currency+' requires review. Price hidden. Check the original currency and amount.'}</span>
      {editable&&isSalesCurrency(row.currency,row.currencyScale)?<div className="catalog-actions">
       <button type="button" className="catalog-secondary" aria-describedby={'catalog-'+row.productId} disabled={locked||Boolean(draft)} onClick={event=>begin('edit',row,event)}>Edit</button>
       <button type="button" className="catalog-secondary" aria-describedby={'catalog-'+row.productId} disabled={locked||Boolean(draft)}
        onClick={event=>begin(row.status==='active'?'archive':'restore',row,event)}>{row.status==='active'?'Archive':'Restore'}</button>
      </div>:null}
     </li>)}</ul>
     {filter.offset>0||page.hasMore?<div className="catalog-actions">
      <button type="button" className="catalog-secondary" disabled={locked||Boolean(draft)||!filter.offset} onClick={()=>load({...filter,offset:filter.offset-PAGE})}>Previous page</button>
      <button type="button" className="catalog-secondary" disabled={locked||Boolean(draft)||!page.hasMore} onClick={()=>load({...filter,offset:filter.offset+PAGE})}>Next page</button>
     </div>:null}
    </>:null}
   </div>:null}
  </div>
 </section>;
}

function statusesText(filter){
 return (filter.status==='active'?'Active':'Archived')+' items · Page '+(filter.offset/PAGE+1);
}
