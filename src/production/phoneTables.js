// On a phone each row of a wide table is a card (phone.css), so each cell needs its column's name beside it.
export function labelCells(table){
 const heads=[...table.querySelectorAll(':scope>thead>tr>th')].map(head=>head.textContent.trim());
 for(const row of table.querySelectorAll(':scope>tbody>tr,:scope>tfoot>tr'))
  for(const cell of row.cells)cell.setAttribute('data-label',cell.colSpan>1?'':heads[cell.cellIndex]??'');
}
// Gifts, pledges and grant detail tables already have their own card layouts.
const wide='table.fr-table:not(.gr-detail-table,.fr-nested),table.report-table';
export function watchTables(doc=document){
 const label=()=>{for(const table of doc.querySelectorAll(wide)){
  if(table.closest('.fr-gifts,.fr-pledges'))continue;
  table.setAttribute('data-cards','');labelCells(table);
 }};
 // Only childList is watched, so setting attributes here does not call it again.
 new MutationObserver(label).observe(doc.body,{childList:true,subtree:true});
 label();
}
