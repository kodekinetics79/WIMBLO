// Shareable record links: ?view=<module>&id=<uuid>. The address carries nothing else about the record.
import React from 'react';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const parse=href=>new URL(href,'http://link.invalid');

export function readLink(href){
 const params=parse(href).searchParams,ids=params.getAll('id');
 const id=ids.length===1&&UUID.test(ids[0])?ids[0].toLowerCase():null;
 return {view:params.get('view')||'home',id,invalid:ids.length>0&&!id};
}

export function linkPath(href,view,id=null){
 const url=parse(href);
 url.searchParams.delete('id');
 view==='home'?url.searchParams.delete('view'):url.searchParams.set('view',view);
 if(id&&UUID.test(id))url.searchParams.set('id',id.toLowerCase());
 return url.pathname+url.search;
}

// After a save refused because the person was merged away: the surviving record, in a new tab so the typing stays.
export function survivorLink(id,href=globalThis.location?.href??'/'){
 const found=readLink(`?id=${encodeURIComponent(id??'')}`).id;
 return found?React.createElement('p',null,React.createElement('a',{href:linkPath(href,'people',found),target:'_blank',rel:'noopener'},'Open the current record (opens in a new tab)')):null;
}
