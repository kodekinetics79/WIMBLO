import {assertTenantId} from '../persistence/contract.js';

// Operator inventory only. An absent revision link is never authorization to
// delete: commits can be in flight and holds/retention still apply.
export async function listUnpublishedDocumentObjects({tenantPool,tenantId,namespace,limit=100,offset=0}={}){
 const tenant=assertTenantId(tenantId);
 if(typeof namespace!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(namespace||''))throw new TypeError('An explicit document namespace is required.');
 if(!Number.isSafeInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0||offset>1000000)throw new TypeError('Document inventory pagination is invalid.');
 return tenantPool.withTenantSession(tenant,async session=>{
  const {rows}=await session.query(`SELECT o.object_id,o.revision,o.object_key,o.provider,o.bucket,o.namespace,o.provider_version,o.state,
    o.sha256,o.ciphertext_sha256,o.size_bytes,o.legal_hold,o.retain_until::text,o.created_at,
    EXISTS(SELECT 1 FROM crm_attachment_links a WHERE a.tenant_id=o.tenant_id AND a.object_id=o.object_id AND a.object_revision=o.revision) AS legacy_linked,
    (SELECT s.status FROM crm_document_scans s WHERE s.tenant_id=o.tenant_id AND s.object_id=o.object_id AND s.object_revision=o.revision ORDER BY s.created_at DESC,CASE WHEN s.status='pending' THEN 0 ELSE 1 END DESC LIMIT 1) AS scan_status
   FROM object_metadata o WHERE o.tenant_id=$1 AND o.namespace=$2 AND o.state<>'deleted'
    AND NOT EXISTS (SELECT 1 FROM crm_document_revisions r WHERE r.tenant_id=o.tenant_id AND r.object_id=o.object_id AND r.object_revision=o.revision)
    AND NOT EXISTS (SELECT 1 FROM grant_documents g WHERE g.tenant_id=o.tenant_id AND g.object_id=o.object_id AND g.object_revision=o.revision)
   ORDER BY o.object_id COLLATE "C",o.revision LIMIT $3 OFFSET $4`,[tenant,namespace,limit+1,offset]);
  return {tenantId:tenant,namespace,objects:rows.slice(0,limit),hasMore:rows.length>limit,nextOffset:rows.length>limit?offset+limit:null,notice:'Read-only inventory. Recheck exact provider custody, publication, retention and legal hold before separately authorized reconciliation. No objects were deleted.'};
 });
}
