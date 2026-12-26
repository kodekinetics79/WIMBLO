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
