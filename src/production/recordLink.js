// Shareable record links: ?view=<module>&id=<uuid>. The address carries nothing else about the record.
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
