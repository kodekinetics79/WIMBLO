import {driftCheck,repin} from './partyMergeMigrations.js';

// People imports grow to 10,000 rows and 4 MiB a file. The application keeps the smaller limit for the other record types.
const widen=(table,column,min,max)=>`ALTER TABLE ${table} DROP CONSTRAINT ${table}_${column}_check, ADD CONSTRAINT ${table}_${column}_check CHECK (${column} BETWEEN ${min} AND ${max})`;

export const importLimitMigrations=migration=>[
 migration(99,'crm-larger-imports',[
 driftCheck('larger imports'),
 widen('crm_import_batches','byte_count',1,4194304),
 widen('crm_import_batches','row_count',0,10000),
 widen('crm_import_reversals','reversed_count',1,10000),
 // The reversal guard counts each party's source keys; without this every check reads the whole mapping table.
 'CREATE INDEX crm_import_source_party ON crm_import_source_mappings(tenant_id,party_subject_id)',
 repin(99)
 ])
];
