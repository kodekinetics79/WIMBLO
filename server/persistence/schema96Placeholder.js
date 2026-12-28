// NOT FOR RELEASE. Schema 96 belongs to the accounting export branch (feat/accounting-export-20261228), which was not
// committed when households (97) were built. This step changes nothing except the recorded version, so this branch can run and be tested.
// Merge accounting export first, then remove this file and its line in migrations.js. A database that has applied this
// placeholder refuses the real 96 (its checksum differs), so never point this branch at a database that must be kept.
import {repin} from './partyMergeMigrations.js';

export const schema96Placeholder=migration=>[migration(96,'placeholder-accounting-export',[repin(96)])];
