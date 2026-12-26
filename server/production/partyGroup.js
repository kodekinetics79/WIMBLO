import {PERSISTENCE_CODES,persistenceFail} from '../persistence/contract.js';

// Which record is the person now, and which earlier records were merged into it. Reads existing merge receipts only.
export async function resolveParty(session,tenantId,partyId){
 const {rows}=await session.query(`/*party:group*/ WITH RECURSIVE forward(party_id,path) AS (
    SELECT party_id,ARRAY[party_id] FROM parties WHERE tenant_id=$1 AND party_id=$2
    UNION ALL SELECT m.target_party_id,f.path||m.target_party_id FROM forward f
     JOIN crm_party_merges m ON m.tenant_id=$1 AND m.source_party_id=f.party_id WHERE NOT m.target_party_id=ANY(f.path)
   ), survivor AS (SELECT party_id FROM forward ORDER BY cardinality(path) DESC LIMIT 1),
   members(party_id,path) AS (
    SELECT party_id,ARRAY[party_id] FROM survivor
    UNION ALL SELECT m.source_party_id,g.path||m.source_party_id FROM members g
     JOIN crm_party_merges m ON m.tenant_id=$1 AND m.target_party_id=g.party_id WHERE NOT m.source_party_id=ANY(g.path)
   ) SELECT g.party_id,s.party_id AS survivor_id,p.party_type FROM members g CROSS JOIN survivor s
     JOIN parties p ON p.tenant_id=$1 AND p.party_id=s.party_id`,[tenantId,partyId]);
 if(!rows.length)return null;
 const {survivor_id:survivorId,party_type:partyType}=rows[0];
 return {survivorId,partyType,ids:rows.map(row=>row.party_id),merged:survivorId!==partyId};
}

// Refuses a new row for a record that was merged away. The server never redirects the write: the caller chooses again.
// Self-service and helper callers learn that it was refused, not which record took its place.
export async function requireUnmerged(session,tenantId,partyId,{reveal=true}={}){
 const {rows:[row]}=await session.query(`/*party:unmerged*/ SELECT ${personColumn('party_id','survivor_id')} FROM parties
  WHERE tenant_id=$1 AND party_id=$2 AND status='merged'`,[tenantId,partyId]);
 if(row)persistenceFail(PERSISTENCE_CODES.CONFLICT,MERGED_MESSAGE,reveal?{survivorPartyId:row.survivor_id}:undefined);
}
export const MERGED_MESSAGE='This record was merged into another one. Use the current record.';

// SQL for reads by person after a merge. Money stays on the record it was recorded on, so a read covers the whole group
// and counts it as one person. $1 is always the tenant.
export const inGroup=(column,parameter)=>`${column}=ANY((SELECT public.wimblo_crm_party_group($${parameter}::uuid))::uuid[])`;
// The extra columns a list or detail query needs to say which earlier record a row was recorded on.
export const recordedColumns=(table,column='party_id')=>{
 const earlier=`FROM parties earlier WHERE earlier.tenant_id=${table}.tenant_id AND earlier.party_id=${table}.${column} AND earlier.status='merged'`;
 return `(SELECT earlier.display_name ${earlier}) AS recorded_name,(SELECT (public.wimblo_crm_party_group(earlier.party_id))[1] ${earlier}) AS person_party_id`;
};
// A record and every record merged into it, never the record it was merged into. `root` is SQL for the starting ID.
export const mergedInto=root=>`ARRAY(WITH RECURSIVE tree(id) AS (SELECT ${root}::uuid UNION SELECT m.source_party_id FROM tree,crm_party_merges m WHERE m.tenant_id=$1 AND m.target_party_id=tree.id) SELECT id FROM tree)`;
export const recordedFields=row=>row.recorded_name?{recordedName:row.recorded_name,personPartyId:row.person_party_id}:{};
// Who a column's record is now: itself, or the record it was merged into.
export const personColumn=(column,as)=>`(public.wimblo_crm_party_group(${column}))[1] AS ${as}`;
// The name of the record a column's record is now.
export const currentName=(column,as)=>`(SELECT person.display_name FROM parties person WHERE person.tenant_id=$1 AND person.party_id=(public.wimblo_crm_party_group(${column}))[1]) AS ${as}`;
